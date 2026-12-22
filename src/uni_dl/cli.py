"""Command-line interface (`udl`) for uni-dl."""

from __future__ import annotations

import argparse
import importlib.metadata
import os
import secrets
import shutil
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from . import APP_NAME, __version__, autostart, router, updater
from .config import CONFIG_FILE, LOG_FILE, Config, load_config, set_config_value, update_config
from .engines.base import DownloadRequest, DownloadResult, find_ffmpeg, find_js_runtime
from .queue_mgr import QueueManager
from .server import create_server
from .urls import extract_urls, load_urls_from_file, read_clipboard

SUBCOMMANDS = {"clip", "serve", "autostart", "ext", "doctor", "config", "token", "probe", "update"}
console = Console()


def _make_download_parser(prog: str = "udl") -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog=prog,
        description=(
            "uni-dl (udl) — 万能无头命令行媒体下载路由器\n"
            "支持直接粘贴任意链接、整段分享文案、B站 BV 号、批量文件、剪贴板以及浏览器插件联动。"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "常用示例:\n"
            "  udl \"https://www.youtube.com/watch?v=...\"                 下载视频\n"
            "  udl \"https://x.com/user/status/123\" -g                    下载推文并把动图/短视频转 GIF\n"
            "  udl \"复制打开抖音... https://v.douyin.com/xxx/\"           自动从分享文案提取并无水印下载\n"
            "  udl BV1xx411c7mD -q 1080                                  直接用 BV 号下载 1080p\n"
            "  udl -f urls.txt -j 4                                      4 并发批量下载\n"
            "  udl clip                                                  一键解析下载剪贴板里的所有链接\n"
            "  udl probe \"https://x.com/...\" \"https://v.douyin.com/...\"  只查看路由方案，不下载\n"
            "  udl serve                                                 前台启动本地服务（加 --bg 无窗口后台常驻）\n"
            "  udl autostart enable / disable / status                   配置开机静默自启动并查看服务内存占用\n"
            "  udl ext --open                                            定位并打开配套 Chrome/Edge 插件目录\n"
            "  udl ext --guide                                           打开本机安装指引，检查扩展连接\n"
            "  udl doctor                                                检查依赖与环境健康度\n"
            "  udl update [--check|--deps|--self|--system]               一键检查或升级 uni-dl 与依赖开源引擎\n"
            "  udl token                                                 查看插件连接所需的 API 地址与 Token\n"
            "  udl config show / set download_dir D:\\Downloads           查看或修改默认配置\n"
        ),
    )
    p.add_argument("inputs", nargs="*", help="URL、分享文案或 B站 BV 号（支持多个）")
    p.add_argument("-f", "--file", action="append", default=[], metavar="FILE", help="从文本文件批量读取链接（可多次指定）")
    p.add_argument("-o", "--out", default="", metavar="DIR", help="指定下载保存目录")
    p.add_argument("-q", "--quality", default="", metavar="RES", help="画质上限：best / 4k / 1080 / 720 / 480")
    p.add_argument("-a", "--audio", action="store_true", help="仅提取音频（MP3）")
    p.add_argument("-g", "--gif", action="store_true", help="将下载的视频/动图转为高清 GIF（需 FFmpeg）")
    p.add_argument(
        "-e",
        "--engine",
        default="auto",
        choices=router.VALID_ENGINES,
        help="强制指定引擎（默认 auto 自动路由+兜底）",
    )
    p.add_argument(
        "-c",
        "--cookies",
        default="",
        metavar="BROWSER_OR_FILE",
        help="传入浏览器名（edge / chrome / firefox）或 Netscape cookies.txt 路径",
    )
    p.add_argument("-p", "--proxy", default="", metavar="URL", help="代理地址，如 http://127.0.0.1:7890")
    p.add_argument("-j", "--jobs", type=int, default=0, metavar="N", help="批量下载并发数（默认使用配置值）")
    p.add_argument("--referer", default="", help="自定义 Referer 请求头")
    p.add_argument("--user-agent", default="", help="自定义 User-Agent 请求头")
    p.add_argument("--no-mp4", action="store_true", help="不强制封装为 MP4（保留原始容器）")
    p.add_argument("--dry-run", action="store_true", help="只展示路由方案，不实际下载")
    p.add_argument("-v", "--version", action="version", version=f"{APP_NAME} {__version__}")
    return p


def _split_cookie_arg(raw: str, cfg: Config) -> tuple[str, str]:
    """Return (cookies_file, cookies_browser) from CLI arg or saved config."""
    val = raw.strip()
    if not val:
        return cfg.cookies_file, cfg.cookies_browser
    if Path(val).is_file() or val.lower().endswith(".txt") or os.sep in val or "/" in val:
        return val, ""
    return "", val


def _infer_cli_category(url: str, audio_only: bool, as_gif: bool) -> str:
    if audio_only:
        return "audio"
    if as_gif:
        return "image"
    low = url.lower().split("?", 1)[0].split("#", 1)[0]
    if low.endswith((".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".heic", ".bmp", ".svg")):
        return "image"
    if low.endswith((".mp3", ".m4a", ".flac", ".wav", ".ogg", ".opus", ".aac")):
        return "audio"
    return "video"


def _build_requests(urls: list[str], args: argparse.Namespace, cfg: Config) -> list[DownloadRequest]:
    override_dir = args.out.strip()
    quality = args.quality.strip() or cfg.quality
    proxy = cfg.effective_proxy(args.proxy)
    cookies_file, cookies_browser = _split_cookie_arg(args.cookies, cfg)
    return [
        DownloadRequest(
            url=u,
            output_dir=cfg.resolve_output_dir(_infer_cli_category(u, bool(args.audio), bool(args.gif)), override_dir),
            engine=args.engine,
            quality=quality,
            audio_only=bool(args.audio),
            as_gif=bool(args.gif),
            prefer_mp4=cfg.prefer_mp4 and not bool(args.no_mp4),
            embed_metadata=cfg.embed_metadata,
            embed_thumbnail=cfg.embed_thumbnail,
            gif_fps=cfg.gif_fps,
            gif_width=cfg.gif_width,
            proxy=proxy,
            cookies_file=cookies_file,
            cookies_browser=cookies_browser,
            referer=args.referer.strip(),
            user_agent=args.user_agent.strip(),
            extra_ytdlp_args=list(cfg.extra_ytdlp_args),
            extra_gallery_args=list(cfg.extra_gallery_args),
        )
        for u in urls
    ]


def _print_probe_table(reqs: list[DownloadRequest]) -> None:
    table = Table(title="uni-dl 路由预览 (Dry Run)", show_lines=False)
    table.add_column("#", justify="right", style="dim")
    table.add_column("链接", overflow="fold")
    table.add_column("路由链（主引擎 → 兜底）", style="cyan")
    table.add_column("选项", style="magenta")
    for idx, req in enumerate(reqs, 1):
        plan = " → ".join(router.plan_route(req))
        opts = []
        if req.audio_only:
            opts.append("audio")
        if req.as_gif:
            opts.append("gif")
        if req.quality and req.quality != "best":
            opts.append(f"q={req.quality}")
        table.add_row(str(idx), req.url, plan, ", ".join(opts) or "default")
    console.print(table)


def _run_downloads(reqs: list[DownloadRequest], jobs: int) -> int:
    total = len(reqs)
    workers = max(1, min(jobs, total))
    results: list[DownloadResult] = []
    cancel_ev = threading.Event()
    print_lock = threading.Lock()

    if total == 1:
        req = reqs[0]
        plan = " → ".join(router.plan_route(req))
        console.print(f"[bold cyan]▶ 解析下载[/bold cyan] {req.url}")
        console.print(f"  [dim]路由链: {plan} | 保存至: {req.output_dir}[/dim]")
        last_print = [0.0]

        def _prog(pct: float | None, msg: str) -> None:
            now = time.monotonic()
            if now - last_print[0] < 0.35 and (pct is None or pct < 100):
                return
            last_print[0] = now
            pct_s = f"{pct:5.1f}% " if pct is not None else ""
            console.print(f"  [dim]{pct_s}{msg}[/dim]")

        try:
            res = router.execute(req, on_progress=_prog, cancel=cancel_ev)
        except KeyboardInterrupt:
            cancel_ev.set()
            console.print("\n[yellow]已取消下载。[/yellow]")
            return 130
        results.append(res)
    else:
        console.print(f"[bold cyan]▶ 批量下载开始[/bold cyan] 共 {total} 条链接（并发 {workers}）")
        with ThreadPoolExecutor(max_workers=workers) as pool:
            try:
                future_map = {}
                for idx, req in enumerate(reqs, 1):
                    def _task(i: int, r: DownloadRequest) -> tuple[int, DownloadResult]:
                        with print_lock:
                            console.print(f"[dim][{i}/{total}][/dim] 开始: {r.url}")
                        out = router.execute(r, cancel=cancel_ev)
                        with print_lock:
                            if out.ok:
                                console.print(
                                    f"[green][{i}/{total}] ✓[/green] [{out.engine}] {r.url} ({len(out.files)} 个文件)"
                                )
                            else:
                                console.print(f"[red][{i}/{total}] ✗[/red] [{out.engine}] {r.url}\n  [red]{out.error}[/red]")
                        return i, out

                    future_map[pool.submit(_task, idx, req)] = idx

                indexed: dict[int, DownloadResult] = {}
                for fut in as_completed(future_map):
                    i, res = fut.result()
                    indexed[i] = res
                results = [indexed[i] for i in sorted(indexed)]
            except KeyboardInterrupt:
                # Signal running downloads before the executor waits for them in __exit__.
                cancel_ev.set()
                for future in future_map:
                    future.cancel()
                console.print("\n[yellow]收到中断信号，正在停止剩余任务...[/yellow]")
                return 130

    # Summary table
    table = Table(title="下载结果汇总", show_lines=False)
    table.add_column("#", justify="right", style="dim")
    table.add_column("状态", justify="center")
    table.add_column("引擎", style="cyan")
    table.add_column("结果 / 错误", overflow="fold")

    ok_count = 0
    for idx, res in enumerate(results, 1):
        if res.ok:
            ok_count += 1
            shown = "\n".join(res.files[:3])
            if len(res.files) > 3:
                shown += f"\n... 共 {len(res.files)} 个文件"
            table.add_row(str(idx), "[green]成功[/green]", res.engine, shown)
        else:
            table.add_row(str(idx), "[red]失败[/red]", res.engine, f"[red]{res.error}[/red]")

    console.print(table)
    fail_count = len(results) - ok_count
    console.print(f"完成：[green]{ok_count} 成功[/green] / [red]{fail_count} 失败[/red]")
    return 0 if fail_count == 0 else 1


def _collect_urls_from_args(args: argparse.Namespace, allow_stdin: bool = True) -> list[str]:
    urls: list[str] = []
    explicit_stdin = False
    for item in args.inputs:
        if item == "-":
            explicit_stdin = True
            continue
        urls.extend(extract_urls(item))
    for fpath in args.file:
        urls.extend(load_urls_from_file(fpath))
    # Only read piped stdin when explicitly requested ("-") or when no args/files were given
    if allow_stdin and (explicit_stdin or (not urls and not args.inputs and not args.file)) and not sys.stdin.isatty():
        piped = sys.stdin.read()
        if piped:
            urls.extend(extract_urls(piped))
    return list(dict.fromkeys(urls))


def _cmd_download(argv: list[str]) -> int:
    parser = _make_download_parser("udl")
    args = parser.parse_args(argv)
    cfg = load_config()
    urls = _collect_urls_from_args(args, allow_stdin=True)
    if not urls:
        # Helpful hint if user passed an existing text file without -f
        if args.inputs and len(args.inputs) == 1 and Path(args.inputs[0]).is_file():
            console.print(f"[yellow]提示：检测到本地文件，批量下载请使用：udl -f \"{args.inputs[0]}\"[/yellow]")
            return 2
        parser.print_help()
        return 0
    reqs = _build_requests(urls, args, cfg)
    if args.dry_run:
        _print_probe_table(reqs)
        return 0
    jobs = args.jobs if args.jobs > 0 else cfg.jobs
    return _run_downloads(reqs, jobs)


def _cmd_clip(argv: list[str]) -> int:
    parser = _make_download_parser("udl clip")
    args = parser.parse_args(argv)
    cfg = load_config()
    text = read_clipboard()
    urls = extract_urls(text)
    if not urls:
        console.print("[yellow]剪贴板里没有识别到有效链接或 BV 号。[/yellow]")
        return 1
    console.print(f"[cyan]从剪贴板识别到 {len(urls)} 条链接[/cyan]")
    reqs = _build_requests(urls, args, cfg)
    if args.dry_run:
        _print_probe_table(reqs)
        return 0
    jobs = args.jobs if args.jobs > 0 else cfg.jobs
    return _run_downloads(reqs, jobs)


def _cmd_probe(argv: list[str]) -> int:
    parser = _make_download_parser("udl probe")
    args = parser.parse_args(argv)
    cfg = load_config()
    urls = _collect_urls_from_args(args, allow_stdin=True)
    if not urls:
        console.print("[yellow]请提供至少一条链接，例如：udl probe https://x.com/user/status/123[/yellow]")
        return 1
    reqs = _build_requests(urls, args, cfg)
    _print_probe_table(reqs)
    return 0


def _extension_dir_hint(cfg: Config | None = None) -> Path:
    return updater.extension_dir_hint(cfg.extension_dir if cfg else "")


def _cmd_ext(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="udl ext", description="查看或打开配套 Chrome/Edge 浏览器插件目录")
    p.add_argument("--open", action="store_true", help="在文件管理器中直接打开扩展目录")
    p.add_argument("--path", action="store_true", help="仅输出扩展目录路径")
    p.add_argument("--sync", action="store_true", help="同步到固定扩展目录，保留已绑定的自定义目录")
    p.add_argument("--wheel", default="", help=argparse.SUPPRESS)
    p.add_argument("--rollback", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--saved-wheel", choices=("current", "previous"), help=argparse.SUPPRESS)
    p.add_argument("--guide", action="store_true", help="在浏览器中打开本机安装指引")
    p.add_argument("--guide-url", action="store_true", help="仅输出本机安装指引网址")
    args = p.parse_args(argv)

    cfg = load_config()
    if args.saved_wheel or args.sync:
        from . import __version__, releases
        try:
            if args.saved_wheel:
                print(releases.saved_wheel(args.saved_wheel))
                return 0
            source = updater.find_bundled_extension_dir()
            if not source:
                raise ValueError("未找到随附的浏览器扩展")
            if source.name == "_extension" and updater.find_editable_repo_root() is None:
                stable = releases.app_dir() / "extension"
                target = Path(cfg.extension_dir).expanduser().resolve() if cfg.extension_dir else stable
                if target == source:
                    target = stable
                if not (target / ".git").exists() and not (target.parent / ".git").exists():
                    if not updater.is_firefox_extension_dir(target) and (not args.rollback or target == stable):
                        updater.sync_extension_files(source, target, rollback=args.rollback)
                    cfg = update_config({"extension_dir": str(target)})
                if args.wheel:
                    releases.record_install(Path(args.wheel), __version__)
                if args.rollback:
                    cfg = update_config({"auto_update_on_start": False})
        except (ValueError, OSError) as exc:
            console.print(f"[red]{exc}[/red]")
            return 1
    if args.guide or args.guide_url:
        if cfg.host not in {"127.0.0.1", "localhost"} or not autostart.daemon_status(cfg)["running"]:
            console.print("[red]请先用 udl serve --bg 在本机回环地址启动服务。[/red]")
            return 1
        url = f"http://127.0.0.1:{cfg.port}/setup/"
        print(url)
        if args.guide:
            import webbrowser

            webbrowser.open(url)
        return 0
    ext_dir = _extension_dir_hint(cfg)
    if args.path:
        print(ext_dir)
        return 0
    if not (ext_dir / "manifest.json").is_file():
        console.print(f"[red]未找到浏览器插件目录：{ext_dir}[/red]")
        return 1
    console.print(f"浏览器插件目录: [cyan]{ext_dir}[/cyan]")
    console.print("安装方式：Chrome (`chrome://extensions`) / Edge (`edge://extensions`) → 开启开发者模式 → 加载已解压的扩展程序 → 选择上方目录。")
    if args.open:
        if sys.platform == "win32":
            os.startfile(str(ext_dir))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            import subprocess

            subprocess.Popen(["open", str(ext_dir)])
        else:
            import subprocess

            subprocess.Popen(["xdg-open", str(ext_dir)])
    return 0


def _print_daemon_status(st: dict) -> None:
    table = Table(title="uni-dl 后台服务与自启动状态")
    table.add_column("项目", style="cyan")
    table.add_column("状态 / 数值", overflow="fold")
    table.add_row(
        "运行状态",
        f"[green]运行中[/green] (PID {st['pid']}, 运行 {int(st['uptime_sec'])} 秒)"
        if st["running"]
        else "[yellow]未运行[/yellow]",
    )
    table.add_row("服务地址", st["url"])
    mem = st.get("memory")
    if mem:
        table.add_row(
            "内存占用",
            f"工作集 [bold]{mem['working_set_mb']} MB[/bold] · 专用内存 [bold]{mem['private_mb']} MB[/bold]（峰值 {mem['peak_ws_mb']} MB）",
        )
    else:
        table.add_row("内存占用", "[dim]-[/dim]")
    table.add_row("当前活动任务", str(st.get("active_tasks", 0)))
    if st.get("version"):
        table.add_row("服务版本", f"v{st['version']}")
    if "auto_update_on_start" in st:
        status = st.get("update_status") or {}
        policy = "每 30 分钟检查 GitHub" if st["auto_update_on_start"] else "已禁用"
        table.add_row("自动更新", policy)
        if status.get("checked_at"):
            when = time.strftime("%m-%d %H:%M:%S", time.localtime(status["checked_at"]))
            detail = {
                "check_failed": "检查失败，将自动重试",
                "dirty_checkout": "源码有未提交改动或处于开发分支，已跳过自动更新",
                "dependency_failed": "依赖更新失败，下次启动时重试",
                "upgrade_failed": "更新失败，请查看日志",
                "extension_failed": "插件同步失败，请查看日志",
            }.get(status.get("error"), status.get("error", ""))
            if not detail and status.get("restart_pending"):
                detail = "等待空闲更新并重启"
            elif not detail and status.get("latest_version"):
                detail = f"最新发布 v{status['latest_version']}"
            table.add_row("上次检查", f"{when}  {detail}")
    table.add_row(
        f"{autostart.platform_label()} 开机自启动",
        f"[green]已开启[/green]\n[dim]{st['autostart_command']}[/dim]"
        if st["autostart_enabled"]
        else "[dim]未开启（运行 udl autostart enable 开启）[/dim]",
    )
    table.add_row("后台日志", str(LOG_FILE))
    console.print(table)


def _cmd_serve(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="udl serve", description="管理或启动本机 HTTP 下载队列服务（供 Chrome/Edge 插件调用）")
    p.add_argument("--host", default="", help="监听地址（默认 127.0.0.1，不建议暴露公网）")
    p.add_argument("--port", type=int, default=0, help="监听端口（默认 17890）")
    p.add_argument("-j", "--jobs", type=int, default=0, help="后台并发下载数")
    p.add_argument("-o", "--out", default="", help="覆盖默认下载目录")
    p.add_argument("--bg", "--background", dest="bg", action="store_true", help="无窗口后台启动服务")
    p.add_argument("--stop", action="store_true", help="停止正在运行的后台服务")
    p.add_argument("--status", action="store_true", help="查看服务运行状态与内存占用")
    args = p.parse_args(argv)

    cfg = load_config()
    if args.host:
        cfg.host = args.host
    if args.port:
        cfg.port = args.port
    if args.jobs > 0:
        cfg.jobs = args.jobs
    if args.out:
        cfg.download_dir = args.out

    if args.status:
        _print_daemon_status(autostart.daemon_status(cfg))
        return 0
    if args.stop:
        if autostart.stop_background_daemon(cfg):
            console.print("[green]已停止后台 uni-dl 服务。[/green]")
            return 0
        console.print("[yellow]当前没有正在运行的 uni-dl 服务。[/yellow]")
        return 0
    if args.bg:
        overrides = []
        for flag in ("host", "port", "jobs", "out"):
            value = getattr(args, flag)
            if value and (flag != "jobs" or value > 0):
                overrides.append(f"--{flag}={value}")
        st = autostart.start_background_daemon(cfg, overrides=overrides)
        if st["running"]:
            console.print("[green]已在后台无窗口启动 uni-dl 服务。[/green]")
            _print_daemon_status(st)
            return 0
        console.print("[red]后台启动失败，请查看日志：[/red]" + str(LOG_FILE))
        return 1

    from .daemon import start_update_monitor

    qm = QueueManager(max_workers=cfg.jobs)
    srv = create_server(cfg, qm)
    ext_dir = _extension_dir_hint()
    api_url = f"http://{cfg.host}:{cfg.port}"

    info = (
        f"[bold green]服务已启动（前台模式）[/bold green]\n"
        f"监听地址: [cyan]{api_url}[/cyan]\n"
        f"扩展免密自动连接: [green]{'已开启（无需手动填 Token）' if srv.extension_auto_auth else '已关闭（强制 Token）'}[/green]\n"
        f"脚本/API Token: [bold yellow]{cfg.token}[/bold yellow]\n"
        f"下载目录: {cfg.download_dir}\n"
        f"并发数: {cfg.jobs} | 代理: {cfg.effective_proxy() or '未设置'}\n"
        f"配套浏览器扩展目录: [dim]{ext_dir}[/dim]\n"
        f"[dim]提示：使用 `udl serve --bg` 可无窗口后台常驻，`udl autostart enable` 可开机自启动[/dim]"
    )
    console.print(Panel(info, title=f"{APP_NAME} {__version__} · Local Bridge Server", expand=False))

    stop_event = threading.Event()
    start_update_monitor(srv, stop_event)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        console.print("\n[yellow]正在停止本地服务与下载队列...[/yellow]")
    finally:
        stop_event.set()
        srv.shutdown()
        # Finish writing checkpoints before another server can bind and resume.
        qm.shutdown(wait=True)
        srv.server_close()
    return 0


def _cmd_autostart(argv: list[str]) -> int:
    os_name = autostart.platform_label()
    p = argparse.ArgumentParser(prog="udl autostart", description=f"管理 {os_name} 开机静默自启动（udl-daemon）")
    p.add_argument("action", nargs="?", default="status", choices=("enable", "disable", "status"), help="操作：enable / disable / status")
    p.add_argument("--no-start", action="store_true", help="enable 时仅写入启动项，不立即启动服务")
    p.add_argument("--stop", action="store_true", help="disable 时同时停止当前后台服务")
    args = p.parse_args(argv)

    cfg = load_config()
    if args.action == "enable":
        import subprocess

        try:
            cmd = autostart.enable_autostart()
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            console.print(f"[red]配置 {os_name} 开机自启动失败，{exc}[/red]")
            return 1
        console.print(f"[green]已开启 {os_name} 开机自启动[/green]\n  [dim]{cmd}[/dim]")
        if not args.no_start:
            st = autostart.start_background_daemon(cfg)
            if st["running"]:
                console.print("[green]后台服务已同步启动并就绪。[/green]")
            else:
                console.print("[yellow]已写入启动项，但后台服务未能立即拉起，请检查日志。[/yellow]")
                return 1
        _print_daemon_status(autostart.daemon_status(cfg))
        return 0

    if args.action == "disable":
        removed = autostart.disable_autostart()
        console.print(f"[green]已移除 {os_name} 开机自启动项。[/green]" if removed else "[dim]开机自启动项原本未开启。[/dim]")
        if args.stop:
            if autostart.stop_background_daemon(cfg):
                console.print("[green]已同时停止后台服务。[/green]")
        return 0

    _print_daemon_status(autostart.daemon_status(cfg))
    return 0


def _pkg_version(name: str) -> str:
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return ""


def _cmd_doctor(argv: list[str]) -> int:
    _ = argv
    cfg = load_config()
    table = Table(title=f"{APP_NAME} {__version__} 环境体检 (doctor)")
    table.add_column("组件", style="bold")
    table.add_column("状态")
    table.add_column("版本 / 路径", overflow="fold")

    yt_ver = _pkg_version("yt-dlp")
    table.add_row("yt-dlp", "[green]就绪[/green]" if yt_ver else "[red]缺失[/red]", yt_ver or "-")

    gdl_ver = _pkg_version("gallery-dl")
    table.add_row("gallery-dl", "[green]就绪[/green]" if gdl_ver else "[red]缺失[/red]", gdl_ver or "-")

    cffi_ver = _pkg_version("curl-cffi")
    table.add_row(
        "curl_cffi (TLS 伪装)",
        "[green]就绪[/green]" if cffi_ver else "[yellow]可选缺失[/yellow]",
        cffi_ver or "将回退普通 HTTP",
    )

    ffmpeg = find_ffmpeg()
    table.add_row("FFmpeg (混流 / GIF)", "[green]就绪[/green]" if ffmpeg else "[red]缺失[/red]", ffmpeg or "未在 PATH 中找到")

    js_rt = find_js_runtime()
    table.add_row(
        "JS 运行时 (YouTube EJS)",
        "[green]就绪[/green]" if js_rt else "[yellow]缺失[/yellow]",
        f"{js_rt[0]} ({js_rt[1]})" if js_rt else "建议安装 Node.js 或 Deno",
    )

    ext_dir = _extension_dir_hint(cfg)
    table.add_row(
        "浏览器配套插件",
        "[green]就绪[/green]" if (ext_dir / "manifest.json").is_file() else "[yellow]未找到[/yellow]",
        str(ext_dir),
    )
    table.add_row("配置文件", "[green]正常[/green]", str(CONFIG_FILE))
    table.add_row("默认下载目录", "[green]正常[/green]", cfg.download_dir)
    table.add_row("当前生效代理", "[cyan]已配置[/cyan]" if cfg.effective_proxy() else "[dim]直连[/dim]", cfg.effective_proxy() or "无")

    st = autostart.daemon_status(cfg)
    mem = st.get("memory")
    mem_str = f" · 工作集 {mem['working_set_mb']} MB / 专用 {mem['private_mb']} MB" if mem else ""
    table.add_row(
        "本地后台服务",
        "[green]运行中[/green]" if st["running"] else "[dim]未运行[/dim]",
        (f"PID {st['pid']}{mem_str}" if st["running"] else "运行 `udl serve --bg` 或 `udl autostart enable`"),
    )
    table.add_row(
        "开机自启动",
        "[green]已开启[/green]" if st["autostart_enabled"] else "[dim]未开启[/dim]",
        st["autostart_command"] if st["autostart_enabled"] else "运行 `udl autostart enable` 开启",
    )

    console.print(table)
    return 0


def _cmd_token(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="udl token", description="查看或重置本地服务 Token")
    p.add_argument("--reset", action="store_true", help="重新生成一个新的随机 Token")
    args = p.parse_args(argv)
    cfg = load_config()
    if args.reset:
        cfg = update_config({"token": secrets.token_urlsafe(24)})
        console.print("[green]已重置 Token。请同步更新浏览器插件中的 Token 设置。[/green]")
    console.print(f"API 地址: [cyan]http://{cfg.host}:{cfg.port}[/cyan]")
    console.print(f"Token:    [bold yellow]{cfg.token}[/bold yellow]")
    return 0


def _cmd_update(argv: list[str]) -> int:
    import json
    from . import win_update

    p = argparse.ArgumentParser(
        prog="udl update",
        description="一键检查并更新 uni-dl、浏览器插件以及依赖的上游开源引擎（yt-dlp / gallery-dl / curl-cffi / rich）",
    )
    p.add_argument("--check", action="store_true", help="仅检查是否有新版本，不执行安装")
    p.add_argument("--status", action="store_true", help="查看 Windows 独立更新程序的最近一次结果")
    p.add_argument("--deps", action="store_true", help="仅升级依赖开源引擎（yt-dlp / gallery-dl / curl-cffi / rich）")
    p.add_argument("--self", dest="only_self", action="store_true", help="仅更新 uni-dl 本体（含同步浏览器插件）")
    p.add_argument("--ext", action="store_true", help="仅更新浏览器插件文件")
    p.add_argument("--ext-dir", default="", help="指定并记住浏览器插件解压目录，后续 `udl update` 自动同步至此目录")
    p.add_argument("--browser", default="auto", choices=("auto", "chrome", "firefox"), help="指定浏览器插件目标平台（默认自动识别）")
    p.add_argument("--system", action="store_true", help="同时升级系统工具（FFmpeg / Node.js / Deno）")
    p.add_argument("--no-restart", action="store_true", help="更新后不自动重启正在运行的后台守护进程")
    args = p.parse_args(argv)

    if args.status:
        path = win_update.status_file()
        if not path.is_file():
            console.print("暂无独立更新记录")
            return 0
        record = json.loads(path.read_text(encoding="utf-8"))
        label = {"preparing": "准备中", "switching": "切换中", "success": "完成", "failed": "失败"}[record["state"]]
        console.print(f'{label} · {record["before"]} → {record["version"]}  {record["detail"]}', markup=False)
        return int(record["state"] == "failed")

    cfg = load_config()
    if args.ext_dir.strip():
        resolved_ext = str(Path(args.ext_dir).expanduser().resolve())
        cfg = update_config({"extension_dir": resolved_ext})
        console.print(f"[green]已记住浏览器插件同步目录：[/green][cyan]{resolved_ext}[/cyan]")

    if args.check:
        console.print("[cyan]正在检查 PyPI 与 GitHub 最新版本...[/cyan]")
        rows = updater.check_updates(extension_dir=cfg.extension_dir)
        table = Table(title="uni-dl 版本检查")
        table.add_column("组件", style="cyan")
        table.add_column("当前版本")
        table.add_column("最新版本")
        table.add_column("状态")
        outdated = 0
        for r in rows:
            if r["error"]:
                st = f"[yellow]检查失败 ({r['error'][:40]})[/yellow]"
            elif r["outdated"]:
                outdated += 1
                st = "[bold green]有新版本可更新[/bold green]"
            else:
                st = "[dim]已是最新[/dim]"
            table.add_row(r["name"], r["current"] or "-", r["latest"] or "-", st)
        console.print(table)
        if outdated:
            console.print(f"[green]发现 {outdated} 个组件可更新，运行 `udl update` 即可一键升级。[/green]")
        return 0

    explicit_subset = args.deps or args.only_self or args.ext
    do_deps = (not explicit_subset) or args.deps
    do_self = (not explicit_subset) or args.only_self
    do_ext = (not explicit_subset) or args.ext or args.only_self

    live = autostart.daemon_status(cfg)
    was_running = live["running"]
    if was_running and (do_self or do_deps or args.system) and (
            live.get("updating") or live.get("active_tasks") or live.get("pending_tasks")):
        console.print("[yellow]还有运行中或暂停的任务，或服务正在更新。已保留当前版本。[/yellow]")
        return 1
    if win_update.managed() and (do_self or do_deps):
        try:
            tag = ""
            if do_self:
                latest = updater.fetch_latest_github_release_info()
                if updater.is_newer_version(__version__, latest["version"]):
                    tag = latest["tag"]
            if tag or do_deps:
                if args.system:
                    for step in updater.upgrade_system_tools():
                        console.print(step.message, markup=False)
                        if not step.ok:
                            return 1
                console.print("正在独立目录预装并检查更新…")
                pending = win_update.request(
                    cfg, tag=tag, service=live["pid"] if was_running else 0,
                    no_restart=args.no_restart, browser=args.browser,
                )
                if pending:
                    console.print("预检已通过。退出后将自动切换并验证，可用 udl update --status 查看结果。")
                else:
                    console.print("程序和依赖已是最新，未重装。")
                return 0
            console.print("程序已是最新，未重装。")
            do_self = False  # Only synchronize the bound extension below.
        except Exception as exc:
            console.print(f"更新未执行，已保留原安装。{exc}", markup=False)
            return 1

    all_results: list[updater.UpdateStepResult] = []
    ext_updated = False
    ext_dir = cfg.extension_dir
    ext_target = cfg.extension_dir or str(updater.find_bundled_extension_dir() or "")
    ext_before = updater.read_extension_version(ext_target)

    if do_deps:
        console.print("[cyan]正在升级依赖开源引擎 (yt-dlp / gallery-dl / curl-cffi / rich)...[/cyan]")
        all_results.extend(updater.upgrade_python_deps())

    if do_self:
        console.print("[cyan]正在更新 uni-dl 本体...[/cyan]")
        if was_running and not args.no_restart and sys.platform == "win32" and updater.find_editable_repo_root() is None:
            autostart.stop_background_daemon(cfg)
        self_res, self_ext_updated, self_ext_dir = updater.upgrade_self()
        all_results.append(self_res)
        if self_ext_updated:
            ext_updated = True
        if self_ext_dir and not ext_dir:
            ext_dir = self_ext_dir

    if do_ext:
        console.print("[cyan]正在更新 / 同步浏览器插件...[/cyan]")
        repo_root = updater.find_editable_repo_root()
        if args.ext and not do_self and repo_root is not None and not cfg.extension_dir.strip():
            # Editable repo checkout without separate unpacked dir: pull repo cleanly instead of overwriting with zip.
            self_res, self_ext_updated, self_ext_dir = updater.upgrade_self()
            all_results.append(self_res)
            ext_updated = ext_updated or self_ext_updated
            ext_dir = self_ext_dir or str(repo_root / "extension")
            ext_res, ext_changed, ext_dir_out = updater.upgrade_extension(
                target_dir="",
                before_version=ext_before,
                force_remote=False,
            )
        else:
            ext_res, ext_changed, ext_dir_out = updater.upgrade_extension(
                target_dir=cfg.extension_dir,
                before_version=ext_before,
                force_remote=bool(args.ext and not do_self),
                browser=args.browser,
            )
        all_results.append(ext_res)
        ext_updated = ext_updated or ext_changed
        if ext_dir_out:
            ext_dir = ext_dir_out

    if args.system:
        console.print("[cyan]正在尝试升级系统工具 (FFmpeg / Node.js / Deno)...[/cyan]")
        all_results.extend(updater.upgrade_system_tools())

    table = Table(title="uni-dl 更新结果")
    table.add_column("组件", style="cyan")
    table.add_column("变更")
    table.add_column("状态 / 说明", overflow="fold")
    has_err = False
    for r in all_results:
        diff = f"{r.before} → {r.after}" if r.before and r.after and r.before != r.after else (r.after or r.before or "-")
        status_txt = f"[green]{r.message}[/green]" if r.ok else f"[red]失败：{r.message}[/red]"
        if not r.ok:
            has_err = True
        table.add_row(r.name, diff, status_txt)
    console.print(table)

    if was_running and do_self and not args.no_restart:
        console.print("[cyan]正在重启后台守护进程以加载新版本...[/cyan]")
        autostart.stop_background_daemon(cfg)
        st = autostart.start_background_daemon(cfg)
        if st["running"]:
            console.print(f"[green]后台服务已重启就绪 (PID {st['pid']})。[/green]")
        else:
            console.print("[yellow]后台服务未能自动拉起，请手动执行 `udl serve --bg`。[/yellow]")

    if ext_updated and ext_dir:
        console.print(
            f"[green]浏览器插件文件已更新：[/green][cyan]{ext_dir}[/cyan]\n"
            "[dim]提示：受浏览器安全限制，命令行无法静默重载扩展，请在 `chrome://extensions` 或 `edge://extensions` 点击 **uni-dl** 卡片上的「刷新」按钮生效。[/dim]"
        )
    elif do_ext and ext_dir and not cfg.extension_dir.strip():
        console.print(
            f"[dim]浏览器扩展目录：{ext_dir}（若你是用 Release zip 解压到别处加载的，可运行一次 `udl update --ext-dir <你的解压目录>` 绑定自动同步）[/dim]"
        )

    return 1 if has_err else 0


def _cmd_config(argv: list[str]) -> int:
    p = argparse.ArgumentParser(prog="udl config", description="查看或修改 ~/.uni-dl/config.json 配置")
    sub = p.add_subparsers(dest="action")
    sub.add_parser("show", help="显示当前配置")
    sub.add_parser("path", help="打印配置文件路径")
    s = sub.add_parser("set", help="设置单项配置")
    s.add_argument("key", help="配置项名称，如 download_dir / proxy / cookies_browser / quality / jobs")
    s.add_argument("value", help="新值")
    args = p.parse_args(argv)

    if args.action == "path":
        print(CONFIG_FILE)
        return 0
    if args.action == "set":
        try:
            cfg = set_config_value(args.key, args.value)
        except (KeyError, ValueError) as exc:
            console.print(f"[red]设置失败：{exc}[/red]")
            return 1
        console.print(f"[green]已更新[/green] {args.key} = {getattr(cfg, args.key)!r}")
        return 0

    cfg = load_config()
    table = Table(title=f"uni-dl 配置 ({CONFIG_FILE})")
    table.add_column("键", style="cyan")
    table.add_column("值", overflow="fold")
    for k in Config.__dataclass_fields__:
        val = getattr(cfg, k)
        table.add_row(k, str(val))
    console.print(table)
    return 0


def main(argv: list[str] | None = None) -> int:
    if sys.platform == "win32":
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
        except Exception:
            pass

    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] in SUBCOMMANDS:
        sub, rest = args[0], args[1:]
        if sub == "clip":
            return _cmd_clip(rest)
        if sub == "serve":
            return _cmd_serve(rest)
        if sub == "autostart":
            return _cmd_autostart(rest)
        if sub == "ext":
            return _cmd_ext(rest)
        if sub == "doctor":
            return _cmd_doctor(rest)
        if sub == "update":
            return _cmd_update(rest)
        if sub == "config":
            return _cmd_config(rest)
        if sub == "token":
            return _cmd_token(rest)
        if sub == "probe":
            return _cmd_probe(rest)
    return _cmd_download(args)


if __name__ == "__main__":
    raise SystemExit(main())
