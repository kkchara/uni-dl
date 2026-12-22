"""Measure visible dock and panel colors in Chromium while extension reads are stalled."""

import json
import os
import subprocess
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from dock_scripts import DOCK_TAGS
from test_drop_targets import _chromium


EXT = Path(__file__).resolve().parents[1] / "extension"

MOCK = """
<script>
const fixture = {theme: "dark", systemDark: false, reads: [], replies: []};
const shadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (settings) {
  const root = shadow.call(this, settings);
  if (this.localName === "uni-dl-dock") fixture.dock = root;
  return root;
};
window.matchMedia = () => ({matches: fixture.systemDark, addEventListener(){}, removeEventListener(){}});
window.chrome ??= {};
chrome.storage = {
  local: { get: defaults => new Promise(done => {
    const theme = fixture.theme;
    fixture.reads.push(() => done({...defaults, theme}));
  }) },
  onChanged: {addListener(){}, removeListener(){}}
};
chrome.runtime = {
  onMessage: {addListener(fn) { fixture.receive = fn; }},
  sendMessage(msg, reply) {
    // The background may still have a snapshot from before the user changed the theme.
    const theme = fixture.theme === "dark" ? "light" : fixture.theme;
    fixture.replies.push(() => reply({ok: true, tasks: [], engineMode: "standalone", settings: {theme}}));
  }
};
</script>
"""

MEASURE = DOCK_TAGS + """
<img hidden src="/hold">
<script>
(async () => {
  const results = {};
  const toggle = extra => fixture.receive({type: "UNIDL_TOGGLE_DOCK", ...extra}, {}, () => {});
  function color(el) {
    if (!el?.checkVisibility({checkOpacity: true, checkVisibilityCSS: true})) return null;
    const rgb = getComputedStyle(el).backgroundColor.match(/[0-9]+/g);
    return Number(rgb[0]) < 128 ? "dark" : "light";
  }
  async function sample(name, theme, systemDark, preload) {
    Object.assign(fixture, {theme, systemDark});
    toggle(preload ? {theme} : {});
    const frames = results[name] = [];
    // Hold storage for three paint opportunities and the daemon for three more.
    for (let n = 0; n < 9; n++) {
      if (n === 3) fixture.reads.splice(0).forEach(f => f());
      if (n === 6) fixture.replies.splice(0).forEach(f => f());
      await new Promise(requestAnimationFrame);
      frames.push([color(fixture.dock?.getElementById("bar")), color(document.querySelector(".surface"))]);
    }
    toggle();
  }
  await sample("cold", "dark", false, false);
  await sample("reopen", "dark", false, true);
  await sample("explicit light", "light", true, true);
  await sample("system dark", "auto", true, true);
  await fetch("/done", {method: "POST", body: JSON.stringify(results)});
})().catch(err => fetch("/done", {method: "POST", body: JSON.stringify({error: err.stack})}));
</script>
"""


@pytest.mark.parametrize("hint", ["", "#dark"], ids=["direct-panel", "toolbar-panel"])
def test_first_visible_frame_has_requested_theme(tmp_path, hint):
    chrome = _chromium()
    if not chrome:
        pytest.skip("Chromium not installed")
    panel = (EXT / "panel.html").read_text(encoding="utf-8")
    page = panel.replace("<head>", "<head>" + MOCK).replace("</body>", MEASURE + "</body>")
    done = threading.Event()
    results = {}

    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=EXT, **kwargs)

        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/":
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(page.encode())
            elif self.path == "/hold":
                # Keep --dump-dom alive until real animation frames have run.
                done.wait(timeout=8)
                self.send_response(204)
                self.end_headers()
            else:
                super().do_GET()

        def do_POST(self):
            results.update(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(204)
            self.end_headers()
            done.set()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        try:
            subprocess.run(
                [chrome, "--headless", "--dump-dom", f"--user-data-dir={tmp_path / 'profile'}",
                 "--no-first-run", "--disable-extensions", "--disable-background-networking",
                 "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", f"http://127.0.0.1:{server.server_port}/{hint}"],
                # Allow a slow Windows runner to start and close Chrome. The
                # first-frame assertion and the page's 8s deadline stay unchanged.
                capture_output=True, check=True, timeout=45, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        finally:
            done.set()
            server.shutdown()

    assert results and "error" not in results, results
    for case, expected in (("cold", "dark"), ("reopen", "dark"), ("explicit light", "light"), ("system dark", "dark")):
        dock, panel = zip(*results[case])
        assert dock[5] == dock[-1] == expected and set(dock) <= {None, expected}, (case, dock)
        if case != "cold":
            assert dock[0] == expected, (case, "toggle already supplied the theme", dock)
        if case == "cold":
            assert panel[5] == panel[-1] == expected and set(panel) <= {None, expected}, panel
            if hint:
                assert panel[0] == expected, panel
