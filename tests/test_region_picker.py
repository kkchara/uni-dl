"""Exercise area picking in a real Chromium DOM without accessing external sites."""
import html
import json
import os
import re
import subprocess

import pytest

from dock_scripts import dock_source
from test_drop_targets import _chromium


def test_area_picks_visible_media_and_preserves_drag_semantics(tmp_path):
    chrome = _chromium()
    if not chrome:
        pytest.skip("Chromium not installed")
    dock = dock_source()
    source = r"""
    <!doctype html><meta charset=utf-8>
    <style>
    * {margin:0}
    section {display:grid; grid-template-columns:repeat(4,120px); gap:20px; position:absolute; left:20px; top:100px;}
    section > *, img, video, canvas, audio {display:block; width:120px; height:80px;}
    </style>
    <section>
      <img data-src="one.jpg">
      <a href="https://media.test/two.gif"><img data-src="preview.jpg"></a>
      <button aria-label="点赞"><img data-src="icon.jpg"></button>
      <img data-src="hidden.jpg" style="opacity:0">
      <video data-src="one.mp4"></video>
      <video data-src="two.mp4"></video>
      <audio controls data-src="music.mp3"></audio>
      <a href="https://media.test/track.mp3">Track</a>
      <canvas width="90" height="50"></canvas>
      <div style="background-image:url(https://media.test/bg.jpg)"></div>
      <img data-src="one.jpg">
      <img data-src="bad.jpg">
      <div style="overflow:hidden;width:56px"><img data-src="part.jpg"></div>
      <img data-src="part.jpg">
      <div style="overflow:hidden"><img style="margin-left:130px" data-src="clipped.jpg"></div>
    </section>
    <script>
    const requests=[], picks=[];
    const attach=Element.prototype.attachShadow;
    let root,recv;
    Element.prototype.attachShadow=function(opt) { root=attach.call(this,opt); return root };
    for (const node of document.querySelectorAll("[data-src]")) {
      Object.defineProperty(node,"currentSrc",{value:"https://media.test/"+node.dataset.src});
    }
    ((location,chrome) => {
      __CODE__
    })(new URL("https://media.test/"),{
      runtime:{
        onMessage:{addListener(fn){recv=fn}},
        sendMessage(m,cb){
          if (m.type==="UNIDL_OPTIONS" && m.directory)
            return cb({ok:true,directory:{endpoint:"mock",canBrowse:true,initial:"/photos"}});
          if (m.type==="UNIDL_PICK_LOCAL_DIR") {
            picks.push(m.action);
            return cb(m.action==="start"?{ok:true,id:"test"}:{ok:true,pending:true});
          }
          if (m.type==="UNIDL_DROP_DOWNLOAD") {
            requests.push(m.payload);
            if (m.payload.url?.endsWith("bg.jpg")) return cb({ok:false,error:"temporary error"});
          }
          cb({ok:true,tasks:[],settings:{},engineMode:"standalone"});
        }
      },storage:{local:{get:async d=>d}}
    });
    const toggle=()=>recv({type:"UNIDL_TOGGLE_DOCK",theme:"dark"},{},()=>{});
    const layer=()=>root.getElementById("region-layer");
    const point=(type,x,y,to=window)=>to.dispatchEvent(new PointerEvent(type,{clientX:x,clientY:y,pointerId:1,button:0,bubbles:true}));
    const press=mode=>{
      const pill=root.querySelector("[data-mode="+mode+"]"),r=pill.getBoundingClientRect();
      point("pointerdown",r.x+12,r.y+8,pill); point("pointerup",r.x+12,r.y+8);
      if(!layer()||getComputedStyle(layer()).cursor!=="crosshair") throw Error("area mode missing");
    };
    const tick=()=>new Promise(done=>setTimeout(done,0));
    (async()=>{
      const summaries=[];
      toggle();
      const buttons=[...root.querySelectorAll(".pill")].map(p=>p.textContent);
      for(const [mode,a,b] of [
        ["image",[137,118],[285,171]], // just three pixels of the first picture
        ["video",[566,284],[9,196]],  // backwards
        ["audio",[9,196],[566,284]],
        ["image",[9,292],[565,390]],  // a failing middle item must not stop the rest
        ["image",[4,90],[570,188]],   // nested poster, control and transparent picture
        ["video",[4,90],[570,188]],   // no page-wide or cross-kind fallback
        ["image",[35,119],[35,119]],
        ["image",[82,415],[122,447]],   // only the clipped part
        ["image",[18,405],[536,478]]    // two visible copies of the same resource
      ]) {
        press(mode);
        if(requests.length) throw Error("download on click");
        point("pointerdown", ...a); point("pointermove",...b);
        point("pointerup", ...b);
        await tick();
        if(layer()) throw Error("picker left mounted");
        summaries.push(requests.splice(0).map(p=>[p.mode,p.url?.split("/").pop()||p.targetKind,p.regionIndex]));
      }
      for(const ev of [new KeyboardEvent("keydown",{key:"Escape"}),new Event("contextmenu"),
                       new PointerEvent("pointercancel",{pointerId:1}),new Event("blur")]) {
        press("image");point("pointerdown",1,91);point("pointermove",445,177);window.dispatchEvent(ev);
        point("pointerup",445,177);
        if(layer()||requests.length) throw Error("unexpected capture after "+ev.type);
      }
      const frame = document.createElement("iframe");
      Object.defineProperties(frame, {
        contentDocument: {get() { throw new DOMException("opaque", "SecurityError"); }},
        src: {value: "https://custom.test/widget"}
      });
      frame.style = "position:absolute;top:520px;left:20px;width:120px;height:80px";
      document.body.append(frame);
      press("image");
      point("pointerdown", 10, 511); point("pointerup", 144, 609);
      if (requests.length || !root.getElementById("toast-sub").textContent.includes("原视频页")) throw Error("frame hint");
      press("image");
      point("pointerdown", 10, 422); point("pointerup", 144, 609);
      if (requests.length !== 1 || !requests.pop().url.endsWith("part.jpg")) throw Error("mixed frame selection");
      const ctrlDrop=async()=>{
        const pill=root.querySelector("[data-mode=image]"),r=pill.getBoundingClientRect();
        point("pointerdown",r.x+12,r.y+8,pill);
        point("pointermove",50,127);
        window.dispatchEvent(new PointerEvent("pointerup",{pointerId:1,clientX:50,clientY:127,ctrlKey:true}));
        await tick();
        if(requests.length || root.querySelector(".toast.show .busy") || picks.pop()!=="start")
          throw Error("Ctrl drop submitted before choosing a folder");
        return root.querySelector("dialog[open]");
      };
      (await ctrlDrop()).close();
      await new Promise(done=>setTimeout(done,450));
      if(requests.length || picks.pop()!=="cancel") throw Error("Ctrl cancellation");
      const picker=await ctrlDrop();
      const confirm=picker.querySelector(".primary");
      confirm.click();
      const path=picker.querySelector(".choice-path");
      if(path.value!=="/photos" || picks.pop()!=="cancel") throw Error("manual path fallback");
      path.value="relative";
      confirm.click();
      if(!picker.open || requests.length) throw Error("accepted relative path");
      path.value="/my photos";
      confirm.click();
      await tick();
      const saved=requests.pop();
      if(requests.length || saved?.options?.outputDir!=="/my photos" || saved.options.chooseDir ||
          saved.options.localEndpoint!=="mock" || !saved.url.endsWith("one.jpg")) throw Error("Ctrl submission");
      press("video");toggle();
      if(document.querySelector("uni-dl-dock")) throw Error("picker not unmounted");
      return {buttons,summaries};
    })().catch(e=>({error:e.stack})).then(result=>{
      const out=document.createElement("pre");out.textContent=JSON.stringify(result);document.body.append(out);
    });
    </script>"""
    path = tmp_path / "region.html"
    path.write_text(source.replace("__CODE__", dock), encoding="utf8")
    p = subprocess.run(
        [chrome, "--headless", "--no-first-run", "--disable-background-networking",
         "--disable-extensions", "--host-resolver-rules=MAP * ~NOTFOUND",
         f"--user-data-dir={tmp_path / 'profile'}", "--virtual-time-budget=1800",
         "--window-size=1100,740", "--dump-dom", path.as_uri()],
        capture_output=True, check=True, timeout=25, encoding="utf8", errors="replace",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    found = re.search(r"<pre>(.*?)</pre>", p.stdout)
    assert found, p.stderr[-520:]
    results = json.loads(html.unescape(found[1]))
    assert "error" not in results, results
    assert results["buttons"] == ["视频", "音频", "图片"]
    def picks(mode, *names):
        return [[mode, name, i] for i, name in enumerate(names, 1)]
    assert results["summaries"] == [
        picks("image", "one.jpg", "two.gif"),
        picks("video", "one.mp4", "two.mp4"),
        picks("audio", "one.mp4", "two.mp4", "music.mp3", "track.mp3"),
        picks("image", "canvas", "bg.jpg", "one.jpg", "bad.jpg"),
        picks("image", "one.jpg", "two.gif"),
        [], [], [], [["image", "part.jpg", None]]
    ]
