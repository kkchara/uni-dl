"""One out-of-environment coordinator for manual, scheduled and Setup updates."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path

from . import __version__, releases
from .config import PID_FILE, load_config, update_config, write_json_atomic
from .extension_files import (
    extract_extension_zip_safely, is_firefox_extension_dir, read_extension_version, sync_extension_files,
)
from .versions import is_newer_version
from .win_tool import Tool, install, replacement


def managed() -> bool:
    return (sys.platform == "win32" and (Path(sys.prefix) / "uv-receipt.toml").is_file()
            and Path(__file__).resolve().is_relative_to(Path(sys.prefix).resolve()))


def status_file() -> Path:
    return releases.app_dir() / "updates/last-update.json"


@contextmanager
def _exclusive():
    import msvcrt

    root = status_file().parent
    root.mkdir(parents=True, exist_ok=True)
    with (root / "update.lock").open("a+b") as lock:
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise RuntimeError("已有另一项更新正在运行") from exc
        try:
            yield
        finally:
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def _wait_exit(pid: int) -> None:
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    process = kernel.OpenProcess(0x00100000, False, pid)
    if not process:
        if ctypes.get_last_error() == 87:  # already gone
            return
        raise ctypes.WinError(ctypes.get_last_error())
    handle = wintypes.HANDLE(process)
    try:
        if kernel.WaitForSingleObject(handle, 20000) != 0:
            raise TimeoutError("旧进程未退出，已停止切换版本")
    finally:
        kernel.CloseHandle(handle)


def _api(plan, path, *, pid=0):
    host = plan["host"]
    if host not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("升级时只能管理回环地址上的本机服务")
    address = "[::1]" if host == "::1" else "127.0.0.1"
    url = f"http://{address}:{int(plan['port'])}/api/{path}"
    headers = {}
    if path != "health":
        headers["Authorization"] = "Bearer " + load_config().token
    if pid:
        headers["X-UniDL-Update-Pid"] = str(pid)
    request = urllib.request.Request(url, headers=headers, method="POST" if pid else "GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=2) as response:
        return json.load(response)


def _health(plan):
    try:
        health = _api(plan, "health")
    except OSError:
        return {}
    if not health.get("ok") or health.get("app") != "uni-dl":
        raise RuntimeError("本机端口已被其他程序占用")
    return health


def _stop(plan, pid):
    if _health(plan).get("pid") != pid or json.loads(PID_FILE.read_text(encoding="utf-8"))["pid"] != pid:
        raise RuntimeError("服务身份发生变化，已取消本次更新")
    tasks = _api(plan, "tasks")
    if tasks.get("active_count") or any(t["status"] in {"queued", "running", "paused", "pausing"}
                                        for t in tasks["tasks"]):
        raise RuntimeError("下载队列未空闲，已保留当前版本")
    if not _api(plan, "shutdown", pid=pid).get("ok"):
        raise RuntimeError("旧服务拒绝退出")
    _wait_exit(pid)


def _start(tool, plan, version, *, failed=False, guard=""):
    if _health(plan):
        raise RuntimeError("端口已有服务，无法确认新版本")
    status = dict(plan.get("status", {}), restart_pending=False, error="upgrade_failed" if failed else "",
                  extension_updated=not failed and plan["before"] != version)
    env = dict(os.environ, UNIDL_SKIP_STARTUP_UPDATE="1", UNIDL_UPDATE_STATUS=json.dumps(status),
               UNIDL_INSTALL_GUARD=guard)
    child = subprocess.Popen(
        [tool.python, "-I", "-m", "uni_dl.daemon", *plan.get("args", [])],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env=env, close_fds=True, creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    try:
        end = time.monotonic() + 12
        while time.monotonic() < end and child.poll() is None:
            live = _health(plan)
            if live and live.get("pid") and live.get("version") == version:
                ext = live.get("update_status", {}).get("extension_version")
                if (failed or ext == version) and json.loads(PID_FILE.read_bytes())["pid"] == live["pid"]:
                    return live["pid"]
            time.sleep(.2)
        raise RuntimeError(f"服务启动或版本自检失败，期望 {version}")
    except BaseException:
        # Only the newly created, unverified candidate is ours to terminate.
        # On Windows the venv redirector and the real python.exe are separate.
        if not failed and child.poll() is None:
            subprocess.run([Path(os.environ["SystemRoot"]) / "System32/taskkill.exe", "/PID", str(child.pid),
                            "/T", "/F"], stdin=subprocess.DEVNULL, capture_output=True, timeout=8,
                           creationflags=subprocess.CREATE_NO_WINDOW)
            child.wait(timeout=5)
        tool.wait_free()
        raise


def _status(plan, state, detail):
    entry = dict(state=state, detail=detail, before=plan["before"], version=plan["version"],
                 source=plan["source"], time=time.time())
    write_json_atomic(status_file(), entry)
    return entry


def _publish(tool, plan, wheel, extension, config, restart):
    version = plan["version"]
    dest = Path(config.extension_dir).expanduser().resolve() if config.extension_dir else releases.app_dir() / "extension"
    if (dest / ".git").exists() or (dest.parent / ".git").exists():
        raise ValueError("扩展目录属于源码仓库，已保留当前版本")
    if dest.is_relative_to(tool.root):
        dest = releases.app_dir() / "extension"
    changes = {}
    if str(dest) != config.extension_dir:
        changes["extension_dir"] = str(dest)
    if plan.get("rollback"):
        changes["auto_update_on_start"] = False
    if changes:
        update_config(changes)

    def validate():
        pid = None
        try:
            if read_extension_version(dest) != version:
                raise RuntimeError("同步后的扩展版本不一致")
            # Windows deletes the guard on handle close, including process exit.
            with tempfile.NamedTemporaryFile(dir=status_file().parent, prefix="validating-") as guard:
                if restart:
                    pid = _start(tool, plan, version, guard=guard.name)
                # Advance rollback metadata only after every consumer has verified.
                releases.record_install(wheel, version)
        except BaseException:
            if pid:
                _stop(plan, pid)
                tool.wait_free()
            raise

    try:
        sync_extension_files(extension or tool.extension, dest, rollback=plan.get("rollback", False), validate=validate)
    except BaseException:
        if changes:
            update_config({key: getattr(config, key) for key in changes})
        raise


def _execute(plan, folder, ready):
    uv, version = plan["uv"], plan["version"]
    wheel = Path(plan["wheel"])
    if wheel.name != releases.wheel_name(version):
        raise ValueError("安装包版本不匹配")
    tool = Tool.locate(uv, Path(plan["root"]))
    tool.check_receipt()
    if plan["source"] != "setup" and read_extension_version(tool.extension) != plan["before"]:
        raise RuntimeError("已安装版本发生变化，请重新检查更新")
    cfg = load_config()
    if cfg.extension_dir != plan["extension_dir"]:
        raise RuntimeError("扩展绑定已改变")
    extension = None
    if plan.get("firefox"):
        extension = folder / "firefox"
        extract_extension_zip_safely(Path(plan["firefox"]), extension)
        if read_extension_version(extension) != version or not is_firefox_extension_dir(extension):
            raise ValueError("Firefox 扩展版本不匹配")
    elif cfg.extension_dir and is_firefox_extension_dir(Path(cfg.extension_dir)):
        raise ValueError("需要同版本的 Firefox 扩展包")

    stage = Tool(folder / "tools/uni-dl", folder / "bin")
    install(uv, stage, wheel, staged=True, digest=plan["sha256"])
    stage.verify(version)
    if plan["source"] != "setup" and plan["before"] == version and tool.fingerprint() == stage.fingerprint():
        return "无需更新，已保留当前版本"
    if plan.get("no_restart") and plan["service"]:
        raise ValueError("运行中的服务需要重启，请去掉 --no-restart 或先停止服务")
    latest = load_config()
    if ((latest.extension_dir, latest.host, latest.port) != (cfg.extension_dir, cfg.host, cfg.port)
            or read_extension_version(tool.extension) != plan["before"]):
        raise RuntimeError("设置已改变，暂缓更新")
    automatic = plan["source"] == "automatic"
    if automatic and not latest.auto_update_on_start:
        raise RuntimeError("已关闭自动更新")
    ready()
    restart = False
    try:
        if plan["parent"]:
            _wait_exit(plan["parent"])
        if plan["service"]:
            if not automatic:
                _stop(plan, plan["service"])
            restart = True
        elif _health(plan):
            raise RuntimeError("服务在更新准备期间启动，本次暂缓")
        _status(plan, "switching", "正在切换版本，原环境保留至验证完成")
        with replacement(tool):
            install(uv, tool, wheel, staged=False, digest=plan["sha256"])
            tool.verify(version)
            if tool.fingerprint() != stage.fingerprint():
                raise RuntimeError("离线安装的依赖与预检不一致")
            _publish(tool, plan, wheel, extension, cfg, restart or plan["source"] == "setup")
    except BaseException as exc:
        if restart and not _health(plan):
            try:
                _start(tool, plan, plan["before"], failed=True)
            except Exception as restart_error:
                raise RuntimeError(f"{exc}。恢复服务失败 {restart_error}") from exc
            raise RuntimeError(f"{exc}。已重新启动原服务 v{plan['before']}") from exc
        raise
    return f"已验证 uni-dl 和扩展 v{version}" + ("，后台服务已重启" if restart else "")


def worker(plan, job=None):
    """Only declare readiness after verifying the staged install outside the tool."""
    handed_off = False

    def ready():
        nonlocal handed_off
        if job:
            write_json_atomic(job / "reply.json", {"state": "ready"})
            end = time.monotonic() + 15
            while not (job / "go").exists():
                if time.monotonic() >= end:
                    raise TimeoutError("更新请求已取消")
                time.sleep(.05)
            (job / "confirmed").touch()
        handed_off = True

    try:
        with _exclusive():
            _status(plan, "preparing", "正在临时目录验证候选版本")
            try:
                with tempfile.TemporaryDirectory(prefix="uni-dl-stage-", ignore_cleanup_errors=True) as stage:
                    # Windows TEMP may use a DOS short name such as RUNNER~1.
                    # Expand our private directory before uv writes its paths.
                    detail = _execute(plan, Path(stage).resolve(strict=True), ready)
            except Exception as exc:
                log = status_file().with_name("update-error.log")
                log.write_text(f"{type(exc).__name__}: {exc}\n", encoding="utf-8")
                result = _status(plan, "failed", str(exc))
            else:
                result = _status(plan, "success", detail)
    except Exception as exc:
        result = {"state": "failed", "detail": str(exc)}
    if job and not handed_off:
        write_json_atomic(job / "reply.json", result)
    if not job:
        # Setup reads this message through a redirected pipe, which defaults
        # to the ANSI code page on some Windows installations.
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        print(result["detail"])
    return 0 if result["state"] == "success" else 1


def launch(plan):
    """Run a private copy with the base Python, never import code from a moving installation."""
    parent = status_file().parent
    parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=parent, prefix="handoff-", ignore_cleanup_errors=True) as tmp:
        job = Path(tmp)
        package = job / "uni_dl"
        package.mkdir()
        for name in ("__init__", "config", "versions", "extension_files", "releases", "win_tool", "win_update"):
            shutil.copyfile(Path(__file__).with_name(name + ".py"), package / (name + ".py"))
        write_json_atomic(job / "plan.json", plan)
        code = ("import sys,json,pathlib; job=pathlib.Path(sys.argv[1]);sys.path.insert(0,str(job));"
                "from uni_dl.win_update import worker;"
                "sys.exit(worker(json.loads((job/'plan.json').read_text(encoding='utf8')),job))")
        python = Path(sys._base_executable).with_name("python.exe")
        if python.resolve().is_relative_to(Path(plan["root"])):
            raise RuntimeError("未找到工具环境外的 Python")
        proc = subprocess.Popen(
            [python, "-I", "-B", "-c", code, str(job)], cwd=parent, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True,
            creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP,
        )
        deadline = time.monotonic() + 370
        reply = job / "reply.json"
        while not reply.exists():
            if proc.poll() is not None or time.monotonic() >= deadline:
                if reply.exists():
                    break
                raise RuntimeError("独立更新程序没有就绪，已保留原版本")
            time.sleep(.1)
        result = json.loads(reply.read_text(encoding="utf-8"))
        if result["state"] == "failed":
            raise RuntimeError(result["detail"])
        if result["state"] == "ready":
            (job / "go").touch()
            deadline = time.monotonic() + 10
            while not (job / "confirmed").exists():
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("更新程序未确认接管，已保留当前版本")
                time.sleep(.05)
            return True
        return False


def request(cfg, *, tag="", automatic=False, service=0, args=(), status=None, no_restart=False, browser="auto"):
    """Resolve and authenticate release files while the current CLI/daemon is intact."""
    from . import updater

    uv = updater._find_uv()
    if not uv:
        raise RuntimeError("未检测到 uv")
    if tag:
        version = tag.lstrip("vV")
        if not releases.has_wheel(tag):
            raise RuntimeError("发布包不完整，已保留当前版本")
        wheel = releases.fetch_asset(tag, releases.wheel_name(version))
    else:
        version = __version__
        try:
            wheel = releases.saved_wheel("current")
        except ValueError:
            # A plain uv tool install has no Setup cache yet.
            wheel = releases.fetch_asset("v" + version, releases.wheel_name(version))
    firefox = browser == "firefox" or (cfg.extension_dir and is_firefox_extension_dir(Path(cfg.extension_dir)))
    archive = ""
    if firefox:
        if not cfg.extension_dir:
            raise ValueError("请先绑定 Firefox 扩展目录")
        archive = str(releases.fetch_asset(tag or "v" + version, f"uni-dl-extension-firefox-v{version}.zip"))
    plan = dict(uv=uv, source="automatic" if automatic else "manual", root=str(Path(sys.prefix).resolve()),
                wheel=str(wheel), sha256=hashlib.sha256(wheel.read_bytes()).hexdigest(),
                before=__version__, version=version, parent=os.getpid(), service=service,
                host=cfg.host, port=cfg.port, extension_dir=cfg.extension_dir, firefox=archive,
                args=list(args), status=status or {}, no_restart=no_restart)
    return launch(plan)


def setup(wheel_path: str, uv: str, root: str, operation: str) -> int:
    """Setup already runs outside uv. Use its bundled coordinator even for older targets."""
    cfg = load_config()
    wheel = Path(wheel_path).resolve()
    version = wheel.name.split("-")[1]
    before = read_extension_version(Path(root) / "Lib/site-packages/uni_dl/_extension")
    rollback = operation == "Rollback"
    if before and not rollback and is_newer_version(version, before):
        raise ValueError("当前版本较新，请使用显式回退")
    plan = dict(uv=uv, root=root, source="setup", wheel=str(wheel), parent=0,
                host=cfg.host, port=cfg.port, extension_dir=cfg.extension_dir,
                before=before, version=version, rollback=rollback,
                sha256=hashlib.sha256(wheel.read_bytes()).hexdigest())
    plan["service"] = _health(plan).get("pid", 0)
    return worker(plan)
