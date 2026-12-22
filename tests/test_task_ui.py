"""Click real task controls in both UI surfaces with an offline extension stub."""

import html
import json
import subprocess
from pathlib import Path

import pytest

from dock_scripts import DOCK_TAGS
from test_drop_targets import _chromium


def test_task_controls_in_panel_and_dock(tmp_path):
    chrome = _chromium()
    if not chrome:
        pytest.skip("Chromium not installed")
    ext = Path(__file__).resolve().parents[1] / "extension"
    mock = r"""
    <script>
    const events = [];
    let receive, dock;
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(opts) {
      const root = attach.call(this, opts);
      if (this.localName === "uni-dl-dock") dock = root;
      return root;
    };
    const state = {ok:true, engineMode:"boost", settings:{}, tasks:[
      {id:"run", source:"boost", status:"running", message:"4 MB/s · 剩 6 秒", progress:42, can_pause:true},
      {id:"hold", source:"standalone", status:"paused", progress:33, can_resume:true},
      {id:"bad", source:"boost", status:"failed", can_retry:true, can_refresh:true},
      {id:"done", source:"boost", status:"done", media_hint:"file", url:"https://cdn.test/data.zip?x=1", files:["data.zip"]},
      {id:"old", source:"boost", status:"running"},
      {id:"wait", source:"boost", status:"pausing"},
      {id:"queued", source:"boost", status:"queued", can_pause:true, can_promote:true},
      {id:"paused", source:"boost", status:"paused", can_resume:true}
    ]};
    window.chrome ??= {};
    chrome.storage = {local:{get:async defaults=>defaults}};
    chrome.runtime = {
      onMessage:{addListener(fn){receive=fn}},
      sendMessage(msg, reply){
        if (msg.type === "UNIDL_GET_STATE") return reply(structuredClone(state));
        events.push(msg);
        if (msg.action === "refresh") state.tasks[2].refresh_pending = !state.tasks[2].refresh_pending;
        reply({ok:true, detail:msg.action === "refresh" ? "30 秒" : ""});
      }
    };
    </script>"""
    check = DOCK_TAGS + r"""
    <script>
    window.addEventListener("load", async () => {
      const verify = (ok, detail) => { if (!ok) throw Error(detail); };
      const tick = () => new Promise(done => setTimeout(done, 0));
      const output = document.createElement("pre");
      try {
        receive({type:"UNIDL_TOGGLE_DOCK", theme:"dark"}, {}, () => {});
        dock.getElementById("btn-drawer").click();
        await tick();
        const box = id => dock.getElementById(id).getBoundingClientRect();
        const bar = box("bar"), drawer = box("drawer");
        verify(bar.height >= 45 && bar.height <= 48 && drawer.bottom <= innerHeight,
          "scaled toolbar and drawer must fit");
        verify(Math.abs(drawer.width - bar.width) < 1 && Math.abs(drawer.left - bar.left) < 1,
          "drawer not aligned with toolbar");
        const panelWidth = Math.min(748, document.documentElement.clientWidth);
        verify(Math.abs(document.querySelector(".page").getBoundingClientRect().width - panelWidth) < 1,
          "management page scale");
        const noticeSize = () => ["toast", "toast-dot", "toast-title"].map(id => box(id).height);
        dock.getElementById("batch-text").value = "https://media.test/sample.mp4";
        dock.getElementById("btn-batch-video").click();
        verify(dock.querySelector(".toast.show .toast-dot.busy"), "missing busy indicator");
        const busy = noticeSize();
        await tick();
        verify(events.pop()?.type === "UNIDL_BATCH" && !dock.querySelector(".toast.clickable"), "queue feedback");
        const queued = noticeSize();
        receive({type:"UNIDL_TASK_FINISHED", task:{status:"done", title:"sample.mp4"}}, {}, () => {});
        const complete = noticeSize();
        verify(box("toast").width >= 286 && complete[0] >= 72 && complete[1] === 34 &&
          complete.every((v,i) => Math.abs(v - busy[i]) < 1 && Math.abs(v - queued[i]) < 1),
          "mismatched notice sizing");
        const capture = document.getElementById("input-capture-files");
        verify(!capture.checked && capture.closest("details"), "default file capture");
        capture.click();
        await document.getElementById("btn-save-settings").onclick();
        verify(events.pop().settings.captureFiles, "capture toggle not saved");
        const editor = document.getElementById("filename-editor");
        editor.open = true;
        editor.style.width = "254px";
        const template = document.getElementById("input-filename-template");
        const save = document.getElementById("btn-save-template");
        const preview = document.getElementById("filename-preview");
        verify(template.value === "{title}_{timestamp}" && /_\d{8}_\d{6}_\d{3}\.mp4$/.test(preview.textContent),
          "default timestamp preview");
        template.setSelectionRange(0, template.value.length);
        editor.querySelector('[data-part="site"]').click();
        editor.querySelector('[data-part="index"]').click();
        await refresh();
        verify(template.value === "{site}{index}" && preview.textContent.includes("example.com01.mp4"),
          "template insertion and unsaved edit during queue refresh");
        save.click();
        await tick();
        verify(events.pop()?.settings.filenameTemplate === template.value && save.disabled, "template save");
        template.value = "../{title}";
        template.dispatchEvent(new Event("input"));
        verify(save.disabled && template.getAttribute("aria-invalid") === "true", "invalid template");
        document.getElementById("btn-reset-template").click();
        verify(!save.disabled && template.value === "{title}_{timestamp}" && !events.length, "template reset before save");
        verify(editor.offsetWidth && editor.scrollWidth <= editor.clientWidth, "narrow template controls overflow");
        editor.open = false;
        for (const ui of [document, dock]) {
          const row = i => ui.getElementById("task-list").children[i];
          const press = async (container, label) => {
            const button = [...container.querySelectorAll("button")].find(b=>b.textContent===label);
            verify(button && button.offsetWidth, "missing button " + label);
            button.click();
            await tick();
            return events.pop();
          };
          verify(row(0).textContent.includes("4 MB/s · 剩 6 秒"), "missing speed/ETA");
          verify(row(1).textContent.includes("已暂停 33%"), "paused progress");
          verify(row(3).textContent.includes("data.zip"), "file label");
          verify(!row(4).querySelector("button") && !row(5).querySelector("button"), "unsupported actions");
          verify(row(5).textContent.includes("暂停中"), "pausing");
          for (const [i,label,action] of [[0,"暂停","pause"],[1,"继续","resume"],[2,"重试","retry"],
            [2,"换链接","refresh"],[2,"取消换链","refresh"]]) {
            const m = await press(row(i), label);
            verify(m.type==="UNIDL_TASK_ACTION" && m.id===state.tasks[i].id &&
              m.source===state.tasks[i].source && m.action===action, "action " + label);
            verify(!row(i).classList.contains("armed"), "action armed cancellation");
            if (label==="换链接") verify(row(i).textContent.includes("30 秒"), "missing refresh instructions");
          }
          for (const [label,action] of [["全部暂停","pause-all"],["全部继续","resume-all"]])
            verify((await press(ui.getElementById("task-bulk"),label)).action===action, "batch " + label);
          if (ui === document) {
            const m = await press(row(6), "置顶");
            verify(m.action==="promote" && m.id==="queued" && !row(6).classList.contains("armed"), "promote");
          }
          row(3).click();
          const reveal=events.pop();
          verify(reveal.type==="UNIDL_REVEAL_TASK" && reveal.category==="file" && reveal.filePath==="data.zip","reveal");
          row(1).click();
          verify(row(1).classList.contains("armed") && !events.length, "click once to arm");
          verify(getComputedStyle(row(1)).backgroundColor==="rgb(187, 35, 62)", "whole task turns red");
          row(1).click();
          verify(events.pop().type==="UNIDL_CANCEL_TASK","second click to cancel");
        }
        state.tasks = [{...state.tasks[2], media_hint:"file", refresh_pending:true}];
        await refresh();
        dock.getElementById("btn-drawer").click();
        dock.getElementById("btn-drawer").click();
        await tick();
        for (const ui of [document, dock]) {
          verify(!ui.getElementById("task-bulk").childElementCount, "stale bulk controls");
          const pending = ui.getElementById("task-list").textContent;
          verify(pending.includes("点击同一文件") && !pending.includes("重试"), "refresh file instructions");
        }
        state.tasks = [{id:"g", source:"gallery", title:"图集 · 38 项", status:"failed", can_retry:true,
          message:"已完成 37/38 · 失败 1", children:[
            {id:"part", title:"cover.jpg", source:"standalone", status:"failed", error:"网络错误"}
          ]}];
        await refresh();
        dock.getElementById("btn-drawer").click();
        dock.getElementById("btn-drawer").click();
        await tick();
        for (const ui of [document, dock]) {
          const list = ui.getElementById("task-list");
          verify(list.childElementCount === 1 && list.textContent.includes("已完成 37/38 · 失败 1"), "gallery summary");
          list.firstChild.click();
          verify(list.childElementCount === 2 && list.textContent.includes("网络错误"), "gallery details");
          const retry = [...list.querySelectorAll("button")].find(b => b.textContent === "重试失败项");
          retry.click();
          await tick();
          const e = events.pop();
          verify(e.action === "retry" && e.id === "g" && e.source === "gallery", "only retry failed members");
        }
        output.textContent=JSON.stringify({ok:true});
      } catch(e) { output.textContent=JSON.stringify({error:e.stack}); }
      document.body.append(output);
    });
    </script>"""
    panel = (ext / "panel.html").read_text(encoding="utf-8")
    page = panel.replace("<head>", f'<head><base href="{ext.as_uri()}/">' + mock).replace("</body>", check + "</body>")
    path = tmp_path / "controls.html"
    path.write_text(page, encoding="utf-8")
    proc = subprocess.run(
        [chrome, "--headless", "--dump-dom", f"--user-data-dir={tmp_path / 'isolated'}",
         "--no-first-run", "--disable-extensions", "--disable-background-networking",
         "--host-resolver-rules=MAP * ~NOTFOUND", "--window-size=1100,720", "--virtual-time-budget=1000", path.as_uri()],
        capture_output=True, text=True, encoding="utf-8", errors="replace", check=True, timeout=30,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    assert "<pre>" in proc.stdout, (proc.stderr[-500:], proc.stdout[-500:])
    result = json.loads(html.unescape(proc.stdout.rsplit("<pre>", 1)[1].split("</pre>", 1)[0]))
    assert result == {"ok": True}, result
