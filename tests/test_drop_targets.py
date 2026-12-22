"""Exercise real DOM hit testing in a clean headless Chromium profile, entirely offline."""

import html
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from dock_scripts import dock_source


def _chromium():
    # Ubuntu runners also expose a Chromium snap launcher which can abort
    # before the page opens. Prefer their regular Chrome installation.
    for name in ("google-chrome", "chrome", "chromium", "chromium-browser"):
        if binary := shutil.which(name):
            return binary
    for base in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        if base in os.environ:
            binary = Path(os.environ[base]) / "Google/Chrome/Application/chrome.exe"
            if binary.is_file():
                return str(binary)
    return None


def test_dock_hit_testing(tmp_path):
    chrome = _chromium()
    if not chrome:
        pytest.skip("Chromium not installed")
    # Hit testing, Shadow DOM, PNG encoding and pointer handlers all run in the
    # browser. Extension messages and the decoded video source are simulated.
    dock = dock_source()
    page = r"""
    <!doctype html><meta charset="utf-8">
    <style>
      * { margin: 0 }
      article, section, .player { width: 400px }
      img { display: inline-block; width: 160px; height: 160px }
      video, .player { width: 320px; height: 200px }
      .player { position: relative }
      .cover { position: absolute; inset: 0 }
      button { width: 100px; height: 60px }
    </style>
    <body><script>
    window.addEventListener("error", event => {
      const out = document.createElement("pre");
      out.textContent = JSON.stringify({error: event.error?.stack || event.message});
      document.body.append(out);
    });
    const submitted = [], probes = [];
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
      const shadow = attach.call(this, options);
      if (this.localName === "uni-dl-dock") window.panel = shadow;
      return shadow;
    };
    (function(location, chrome) {
      __DOCK__
      window.useSite = url => { location = new URL(url); };
    })(new URL("https://media.test/"), {
      runtime: {
        onMessage: {addListener: fn => { window.receive = fn; }},
        sendMessage(msg, reply) {
          if (msg.type === "UNIDL_DROP_DOWNLOAD") submitted.push(msg.payload);
          if (msg.type === "UNIDL_TWEET_KIND") {
            probes.push([msg.url, msg.twitterMediaIndex]);
            return reply({ok:false, error:"offline"});
          }
          reply({ok: true, engineMode: "standalone", tasks: [], settings: {}});
        }
      },
      storage: {local: {get: async data => data}}
    });
    receive({type: "UNIDL_TOGGLE_DOCK", theme: "auto"}, {}, result => { if (!result.ok) throw Error(result.error); });
    // Let the initial state promise resolve before dragging.
    </script><script>

    const seen = {};
    const center = el => {
      const r = el.getBoundingClientRect();
      return [r.left + r.width/2, r.top + r.height/2];
    };
    function point(el, type, [clientX, clientY]) {
      el.dispatchEvent(new PointerEvent(type, {pointerId: 1, clientX, clientY, bubbles: true}));
    }
    function begin(mode, target) {
      const pill = panel.querySelector(".pill[data-mode=" + mode + "]");
      point(pill, "pointerdown", center(pill));
      point(window, "pointermove", target);
      return pill;
    }
    function drop(id, mode) {
      const target = center(document.getElementById(id));
      begin(mode, target);
      point(window, "pointerup", target);
      return submitted.pop();
    }
    // Advance one frame for hit testing, one for the trail. A preview must not
    // submit, capture pixels, or introduce thumbnail images before mouse-up.
    const previews = seen.previews = {};
    function checkPreview(id, mode = "image", reduce = false) {
      const original = window.requestAnimationFrame;
      const media = window.matchMedia;
      const pending = [];
      // Keep the trail lifetime and the mocked animation frames on one clock.
      let clock = performance.now();
      const tick = () => { clock += 16; pending.splice(0).forEach(fn => fn(clock)); };
      try {
        Object.defineProperty(performance, "now", {value: () => clock, configurable: true});
        window.matchMedia = query => query.includes("prefers-reduced-motion") ? {matches:reduce} : media.call(window, query);
        window.requestAnimationFrame = fn => pending.push(fn);
        begin(mode, center(document.getElementById(id)));
        tick(); tick();
        const ghost = panel.getElementById("ghost");
        previews[id + "-" + mode] = ghost.querySelector("#ghost-detail").textContent;
        if (ghost.querySelector("img, video") || !ghost.textContent.includes("松手下载")) {
          throw Error(id + " " + ghost.textContent + " at " + center(document.getElementById(id)));
        }
        if (reduce ? panel.querySelector(".drag-trail") : !panel.querySelector(".drag-trail path[d]")) throw Error("trail " + id);
        if (id === "clip" && mode === "video") {
          point(window, "pointermove", center(document.getElementById("like")));
          tick();
          seen.invalidPreview = [ghost.textContent.includes("松手下载"), !!panel.querySelector("#highlight.show")];
        }
        window.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"}));
        if (submitted.length || panel.querySelector(".drag-trail, #ghost.show")) throw Error("drag cleanup");
      } finally {
        delete performance.now;
        window.requestAnimationFrame = original;
        window.matchMedia = media;
      }
    }
    function check(id, mode = "audio") {
      const p = drop(id, mode);
      seen[id + "-" + mode] = p ? [p.targetKind, p.url || p.urls || ""] : null;
    }
    function fixture(markup) {
      document.body.innerHTML = markup;
      for (const el of document.querySelectorAll("[data-src]")) {
        Object.defineProperty(el, "currentSrc", {value: new URL(el.dataset.src, "https://media.test/").href});
      }
      for (const el of document.querySelectorAll("[data-poster]")) {
        Object.defineProperty(el, "poster", {value: el.dataset.poster});
      }
    }
    // Supply a known decoded frame without a network or platform video codec.
    // Preserve real canvas drawing/PNG encoding, and record the sampled video.
    const draws = seen.draws = [];
    const drawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      if (source instanceof HTMLVideoElement) {
        draws.push([source.id, this.canvas.width, this.canvas.height]);
        this.fillStyle = "#6020ef";
        this.fillRect(0, 0, this.canvas.width, this.canvas.height);
      } else drawImage.call(this, source, ...args);
    };
    function loaded(id, protectedVideo = false) {
      const video = document.getElementById(id);
      Object.defineProperties(video, {videoWidth:{value:720}, videoHeight:{value:406}, readyState:{value:4},
        mediaKeys:{value:protectedVideo ? {} : null}});
    }
    function frameDrop(id) {
      const p = drop(id, "image");
      seen[id+"-frame"] = p && [p.targetKind, p.videoFrame, !!p.url, p.dataUrl?.startsWith("data:image/png;base64,iVBOR")];
    }
    fixture('<section><video data-src="clip.mp4"></video><p id="unrelated">Other text</p>' +
      '<a id="nav" href="/settings">Settings</a><a id="media" href="/a.mp4">Movie</a>' +
      '<a id="photo" href="/photo.jpg">Photo</a><a id="post" href="https://youtu.be/abc">Watch</a></section>');
    check("unrelated"); check("unrelated", "image"); check("nav", "video"); check("media"); check("photo");
    check("photo", "image"); check("post"); check("media", "image");
    fixture('<video id="clip" data-src="clip.mp4"></video><a id="music" href="/tune.flac">Song</a><button id="like">赞</button>');
    const video = document.getElementById("clip");
    Object.defineProperties(video, {
      videoWidth: {value: 1920}, videoHeight: {value: 1080}, duration: {value: 222.7}
    });
    for (const mode of ["video", "audio", "image"]) checkPreview("clip", mode);
    check("clip", "image");  // Unready. Never fall back to saving the entire video.
    checkPreview("music", "audio", true);
    fixture('<video id="loop" autoplay muted loop data-src="clip.mp4"></video>' +
      '<video id="locked" data-src="film.mp4"></video>' +
      '<video id="tenor" data-src="https://media.tenor.com/id/animation.mp4"></video>');
    loaded("loop"); loaded("locked", true);
    checkPreview("loop"); checkPreview("tenor");
    frameDrop("loop"); check("locked", "image"); check("tenor", "image");
    // Only the player being dropped on can supply cross-origin frame data.
    const encode = HTMLCanvasElement.prototype.toDataURL;
    const loop = document.getElementById("loop");
    Object.defineProperty(loop, "currentTime", {value: 2.625});
    HTMLCanvasElement.prototype.toDataURL = () => { throw new DOMException("tainted", "SecurityError"); };
    const fallback = drop("loop", "image");
    seen.frameFallback = [fallback?.targetKind, fallback?.url, fallback?.frameTime];
    HTMLCanvasElement.prototype.toDataURL = encode;
    fixture('<a href="https://media.test/cat.gif"><img id="still" data-src="still.png"></a>' +
      '<img id="animated" data-src="cat.gif" srcset="small.jpg 2x">' +
      '<div class="gif-player"><video id="marked" data-src="cat.mp4"></video></div>');
    check("still", "image"); check("animated", "image"); check("marked", "image");
    fixture('<img id="full" data-src="original.png"><img id="thumb" data-src="https://pbs.twimg.com/media/foo?name=small">' +
      '<img id="metadataUnknown" data-src="other.jpg">');
    for (const id of ["full", "thumb"]) {
      Object.defineProperties(document.getElementById(id), {naturalWidth:{value:3840}, naturalHeight:{value:2160}});
      checkPreview(id);
    }
    checkPreview("metadataUnknown");
    fixture('<article><p id="high">Originals</p>' +
      '<a href="full.jpg"><img id="linked" data-src="small.jpg"></a>' +
      '<img id="lazy" data-src="preview.png" data-original="/raw.png">' +
      '<picture><source media="(max-width:10px)" srcset="wrong.webp 4x">' +
      '<source srcset="w_400,c_crop/p.webp 400w, w_1200,c_crop/p.webp 1200w">' +
      '<img id="responsive" data-src="w_400,c_crop/p.webp"></picture></article>');
    for (const id of ["linked", "lazy", "responsive", "high"]) check(id, "image");
    fixture('<article><p id="longList">Albums</p>' +
      Array.from({length:36}, (_,i) => '<img data-src="/' + i + '.jpg">').join("") + '</article>');
    checkPreview("longList");
    fixture('<div class="follow-feed"><div class="player"><video id="behind" data-src="clip.mp4" style="pointer-events:none"></video>' +
      '<div class="cover" id="overlay"></div><button class="cover" aria-label="点赞">' +
      '<svg id="icon" width="40" height="40"><rect width="40" height="40"/></svg></button></div></div>');
    loaded("behind");
    check("overlay"); frameDrop("overlay");
    for (const mode of ["image", "audio", "video"]) check("icon", mode);
    fixture('<article><p id="caption">Gallery</p><img data-src="one.jpg" id="first"><img data-src="two.jpg"></article>');
    checkPreview("caption");
    check("caption", "image"); check("caption"); check("first", "image");
    fixture('<article><p id="paragraph">Text near a single photo</p><img data-src="one.jpg"></article>');
    check("paragraph", "image");
    fixture('<div class="follow-feed"><img id="art" title="like" data-src="art.png">' +
      '<video id="film" title="关注我的评论" data-src="film.mp4"></video>' +
      '<nav><a href="/about"><svg id="menu" width="24" height="24"></svg></a></nav></div>');
    check("art", "image"); check("film", "audio"); check("menu", "image");
    // A nested, same-origin frame must use the innermost media, including both borders.
    fixture('<iframe id="outer" style="border:12px solid;width:300px;height:180px"></iframe>');
    const outer = document.getElementById("outer");
    outer.contentDocument.body.style.margin = "0";
    outer.contentDocument.body.innerHTML = '<iframe style="border:8px solid;width:284px;height:164px"></iframe>';
    const inner = outer.contentDocument.querySelector("iframe").contentDocument;
    inner.body.innerHTML = '<video style="width:28px;height:28px;position:absolute;left:128px;top:68px"></video>';
    Object.defineProperty(inner.querySelector("video"), "currentSrc", {value:"https://cdn.test/nested.mp4"});
    check("outer", "video");

    // Neither blocked case may fall through to the surrounding X post.
    useSite("https://x.com/home");
    fixture('<article><a href="/user/status/123">Post</a><video data-src="wrong.mp4"></video>' +
      '<iframe id="frame" style="background-image:url(https://cdn.test/wrong.jpg)"></iframe></article>');
    const frame = document.getElementById("frame");
    let source = "https://www.youtube.com/embed/clip-id";
    Object.defineProperties(frame, {contentDocument: {value: null}, src: {get: () => source}});
    check("frame", "video");
    const frameHint = mode => {
      check("frame", mode);
      return [panel.getElementById("ghost").textContent.includes("松手下载"),
        panel.getElementById("toast-title").textContent, panel.getElementById("toast-sub").textContent];
    };
    seen.frameCapture = frameHint("image");
    source = "https://accounts.test/signup";
    seen.unrecognized = frameHint("audio");
    useSite("https://media.test/");
    fixture('<video data-src="another.mp4"></video><div class="player" data-video-id="clip-124">' +
      '<video data-src="blob:https://media.test/live"></video><div id="blobCover" class="cover"></div></div>');
    const blob = drop("blobCover", "audio");
    seen.blobPlayer = [blob?.targetKind, blob?.mediaContext?.player, blob?.mediaContext?.mediaId,
      blob?.mediaContext?.otherPlayers, blob?.mediaContext?.documentUrl, blob?.mediaContext?.started > 0];
    useSite("https://x.com/home");
    fixture('<article><a href="/test/status/1234">Time</a><p id="mixed">Post</p>' +
      '<img data-src="avatar.jpg"><div data-testid="tweetPhoto"><img data-src="photo.jpg"></div>' +
      '<div data-testid="videoComponent"><div data-testid="videoPlayer"><video></video></div></div>' +
      '<div data-testid="quoteTweet"><div data-testid="tweetPhoto"><img data-src="other.jpg"></div></div></article>');
    checkPreview("mixed");
    fixture('<article><div data-testid="tweetPhoto" style="position:relative">' +
      '<img data-src="thumbnail.jpg" style="pointer-events:none">' +
      '<a id="shield" href="/test/status/1234/photo/1" style="position:absolute;inset:0;width:160px"></a></div></article>');
    check("shield", "image");
    fixture('<div class="follow-feed"><article><a href="/test/status/1234">Time</a>' +
      '<p id="tweet" title="Things I like">关注新动态，欢迎评论</p>' +
      '<a href="/test" id="profile">User</a><video data-src="clip.mp4"></video>' +
      '<div data-testid="like"><span id="count">12</span></div><span id="reply" role="button">+</span>' +
      '<div class="share-button" id="share">Send</div></article></div>');
    check("tweet", "image"); check("tweet"); check("profile"); check("profile", "image");
    check("count"); check("reply"); check("share");
    // Multiple X GIFs in one post: the second player's overlay must never
    // select the first clip, the play icon, the poster JPEG or the whole tweet.
    const thumb = "https://pbs.twimg.com/tweet_video_thumb/";
    const clip = "https://video.twimg.com/tweet_video/";
    const drops = seen.gifDrops = {};
    function gifDrop(id) {
      const p = drop(id, "image");
      drops[id] = p ? [p.mode, p.targetKind, p.isSingleDirect, p.url] : null;
    }
    fixture('<article data-testid="tweet"><a href="/test/status/9876">Time</a><p id="gifText">Clips</p>' +
      '<div class="player" data-testid="videoComponent"><div data-testid="videoPlayer">' +
      '<video data-src="' + clip + 'one_1.mp4?tag=12"></video>' +
      '<div role="button" aria-label="Play GIF" class="cover">' +
      '<svg id="playIcon" width="52" height="52"><rect width="52" height="52"/></svg></div></div></div>' +
      '<div data-testid="gifPlayer" class="player"><video style="pointer-events:none" ' +
      'data-src="blob:https://x.com/two" data-poster="' + thumb + 'two-2.jpg?name=small"></video>' +
      '<a class="cover" href="/test/status/9876/video/2"><div id="gifCover" role="button" class="cover"></div></a>' +
      '<button id="gifLike" data-testid="like" style="position:absolute;bottom:0;right:0">Like</button></div></article>');
    gifDrop("playIcon"); gifDrop("gifCover"); gifDrop("gifLike"); check("gifText", "image");
    useSite("https://twitter.com/home");
    fixture('<article><a href="/test/status/6543">Time</a>' +
      '<a href="/test/status/6543/video/1" data-testid="tweetPhoto">' +
      '<img id="gifPoster" data-src="' + thumb + 'three_3?format=jpg&amp;name=small"></a>' +
      '<div class="player" data-testid="videoComponent"><div id="gifBackground" class="cover" ' +
      'style="background-image:url(' + thumb + 'four-4.jpg)"></div></div></article>');
    gifDrop("gifPoster"); gifDrop("gifBackground");
    // Some cards put the Play GIF button above the player as a sibling.
    fixture('<article><a href="/test/status/9877">Time</a><div data-testid="tweetPhoto" style="position:relative">' +
      '<div data-testid="videoPlayer"><video style="pointer-events:none" data-src="' + clip + 'five.mp4"></video></div>' +
      '<div class="cover" role="button" aria-label="Play GIF"><svg id="siblingPlay" width="40" height="40">' +
      '<rect width="40" height="40"/></svg></div></div></article>');
    gifDrop("siblingPlay");
    useSite("https://x.com/home");
    // Before playback only the GIF thumbnail might have mounted. A blob
    // without a poster instead needs the exact one-based index in its own link.
    fixture('<article><a href="/test/status/9878">Time</a>' +
      '<div data-testid="gifPlayer" class="player"><img style="width:100%;height:100%;pointer-events:none" ' +
      'data-src="' + thumb + 'idle-6.jpg:small"><a id="idleGif" class="cover" role="button" ' +
      'aria-label="Play GIF" href="/test/status/9878/video/1"></a></div>' +
      '<div data-testid="gifPlayer" class="player"><video style="pointer-events:none" data-src="blob:https://x.com/seven"></video>' +
      '<a id="indexedGif" class="cover" role="button" aria-label="Play GIF" href="/test/status/9878/video/2"></a></div></article>');
    gifDrop("idleGif");
    const indexed = drop("indexedGif", "image");
    seen.indexedGif = indexed ? [indexed.mode, indexed.targetKind, indexed.twitterMediaIndex, indexed.url] : null;
    // X uses the same video player for both ordinary videos and GIFs.
    fixture('<article><a href="/test/status/9950">Time</a><div data-testid="videoPlayer">' +
      '<video id="normalTweet" loop muted data-src="https://video.twimg.com/ext_tw_video/9950/vid/normal.mp4"></video>' +
      '<video id="normalBlob" data-src="blob:https://x.com/clip" data-poster="https://pbs.twimg.com/ext_tw_video_thumb/9950/abc.jpg"></video>' +
      '<video id="unknown" data-src="blob:https://x.com/unknown"></video></div></article>');
    loaded("normalTweet"); loaded("normalBlob");
    check("normalTweet", "video"); check("normalTweet", "audio");
    frameDrop("normalTweet"); frameDrop("normalBlob"); checkPreview("unknown");
    seen.beforeRelease = probes.length;
    fixture('<article><a href="/test/status/9950">Time</a>' +
      '<a href="/test/status/9950/video/2" data-testid="videoPlayer">' +
      '<video id="ambiguous" data-src="blob:https://x.com/unknown"></video></a></article>');
    check("ambiguous", "image");
    check("ambiguous", "video");
    seen.probes = probes;
    useSite("https://www.douyin.com/?modal_id=123456789012345678");
    fixture('<article data-e2e="feed-active-video" data-e2e-vid="123456789012345678">' +
      '<p id="douyin">Clip</p></article><p id="other">Other text</p>');
    check("douyin"); check("other"); check("other", "image");
    useSite("https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa");
    fixture('<section id="noteContainer"><p id="note">Note</p></section><span id="footer">Footer</span>');
    check("note", "image"); check("footer", "image");

    // A Pixiv canvas is often the Ugoira player. The background needs its
    // artwork ID even when the displayed frame cannot be exported as a PNG.
    const pixiv = seen.pixiv = {captures: 0};
    function pixivDrop(id) {
      const p = drop(id, "image");
      pixiv[id] = p ? {kind: p.targetKind, id: p.pixivId, animated: !!p.pixivUgoira,
        url: p.url, exported: !!p.dataUrl} : null;
    }
    function trackCapture(canvas) {
      const original = canvas.toDataURL.bind(canvas);
      canvas.toDataURL = (...args) => { pixiv.captures++; return original(...args); };
    }
    for (const [host, tag, path] of [
      ["www.youtube.com", "ytd-video-renderer", "/watch?v=demo"],
      ["www.bilibili.com", "section.bili-video-card", "/video/BV1abcdef123"],
      ["www.xiaohongshu.com", "section.note-item", "/explore/0123456789abcdef01234567"],
      ["www.kuaishou.com", "section.photo-card", "/short-video/abcd"],
      ["www.youtube.com.example.org", "ytd-video-renderer", "/watch?v=unrelated"]
    ]) {
      useSite("https://" + host + "/");
      const [element, cls] = tag.split(".");
      fixture('<' + element + ' class="' + (cls || "") + '"><a href="' + path + '">Link</a>' +
        '<p id="' + host + '">Card title</p></' + element + '>');
      check(host, "image");
    }
    useSite("https://www.pixiv.net/artworks/111111111");
    fixture('<main><figure><canvas id="artwork" width="480" height="320"></canvas></figure></main>' +
      '<aside><canvas id="decoration" width="32" height="32"></canvas></aside>' +
      '<button id="heart" aria-label="Like">Like</button><p id="blank">Other</p>');
    trackCapture(document.getElementById("artwork"));
    pixivDrop("artwork"); pixivDrop("decoration"); pixivDrop("heart"); pixivDrop("blank");
    fixture('<main><figure style="position:relative;width:480px;height:320px">' +
      '<canvas style="pointer-events:none" width="480" height="320"></canvas>' +
      '<div class="cover" role="button" id="shielded"></div>' +
      '<button id="pixivLike" aria-label="Like" style="position:absolute;bottom:0;right:0">Like</button></figure></main>');
    trackCapture(document.querySelector("canvas"));
    pixivDrop("shielded"); pixivDrop("pixivLike");
    useSite("https://www.pixiv.net/en/artworks/222222222?lang=en");
    fixture('<main><figure data-testid="ugoira-player" data-frame-count="86">' +
      '<canvas id="tainted" width="480" height="320"></canvas></figure></main>');
    document.getElementById("tainted").toDataURL = () => {
      pixiv.captures++;
      throw new DOMException("tainted", "SecurityError");
    };
    checkPreview("tainted");
    pixivDrop("tainted");

    const cdn = "https://i.pximg.net/";
    const art = "img/2026/01/02/03/04/05/";
    const preview = cdn + "img-master/" + art + "222222222_ugoira0_master1200.jpg";
    fixture('<main><figure><img id="preview" data-src="' + preview + '"></figure></main>');
    pixivDrop("preview");
    fixture('<main><figure><a href="' + preview + '"><canvas id="linkedCanvas" width="480" height="320"></canvas>' +
      '</a></figure><figure class="ugoira-player"><img id="blobPoster" data-src="blob:https://www.pixiv.net/frame"></figure></main>');
    trackCapture(document.querySelector("canvas"));
    pixivDrop("linkedCanvas"); pixivDrop("blobPoster");
    useSite("https://www.pixiv.net/artworks/555555555");
    const original = cdn + "img-original/" + art + "555555555_p1.png";
    const card = cdn + "c/250x250_80_a2/img-master/" + art + "333333333_p0_square1200.jpg";
    fixture('<main><figure><img data-src="' + original.replace("_p1", "_p0") + '">' +
      '<img id="second" data-src="' + original + '"></figure></main>' +
      '<aside><a href="/artworks/333333333"><img id="recommended" data-src="' + card + '">' +
      '<span id="cardTitle">Recommended</span></a>' +
      '<a href="/users/444444444"><img id="avatar" data-src="' + cdn + 'user-profile/' + art + '444444444.png"></a></aside>');
    for (const id of ["second", "recommended", "cardTitle", "avatar"]) pixivDrop(id);

    useSite("https://media.test/artworks/111111111");
    fixture('<main><figure><canvas id="drawing" style="width:240px;height:160px" width="480" height="320"></canvas></figure></main>');
    checkPreview("drawing");
    const drawing = drop("drawing", "image");
    seen.drawing = [drawing?.targetKind, drawing?.pixivId, drawing?.dataUrl?.startsWith("data:image/png;")];

    useSite("https://media.test/");
    fixture('<video style="width:100vw;height:100vh" data-src="film.mp4"></video>');
    const zone = panel.querySelector(".cancel-zone");
    const drawer = panel.getElementById("drawer");
    const visible = el => getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility === "visible";
    const hover = [40, 100];
    const start = center(panel.querySelector(".pill[data-mode=audio]"));
    begin("audio", hover);
    point(window, "pointerup", start);
    panel.getElementById("btn-drawer").click();
    const insideDrawer = center(drawer);
    begin("audio", hover);
    seen.cancelZone = [visible(zone), zone.textContent.trim(), zone.getBoundingClientRect().bottom >= insideDrawer[1]];
    point(window, "pointerup", insideDrawer);
    seen.drawerRestored = visible(drawer) && !visible(zone);
    begin("audio", hover);
    point(window, "pointerup", start);
    begin("audio", hover);
    window.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"}));
    point(window, "pointerup", hover);
    seen.canceled = [submitted.length, visible(drawer), !visible(zone)];
    const pill = panel.querySelector(".pill[data-mode=audio]");
    point(pill, "pointerdown", start);
    point(window, "pointerup", start);
    seen.quickClick = [submitted.length, !!panel.getElementById("region-layer")];
    window.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}));
    seen.quickClick.push(!panel.getElementById("region-layer"));
    const toast = panel.getElementById("toast");
    const size = () => [toast.offsetWidth, toast.offsetHeight, parseFloat(getComputedStyle(panel.getElementById("toast-title")).fontSize)];
    const waiting = size();
    receive({type: "UNIDL_TASK_FINISHED", task: {status:"done", title:"clip.mp4"}}, {}, () => {});
    seen.completion = [toast.matches(".show.clickable"), size().every((v,i) => v === waiting[i]),
                       toast.textContent.includes("clip.mp4"), !panel.querySelector(".drag-trail")];
    document.body.replaceChildren();
    const result = document.createElement("pre");
    result.textContent = JSON.stringify(seen);
    document.body.append(result);
    </script>"""
    path = tmp_path / "test.html"
    path.write_text(page.replace("__DOCK__", dock), encoding="utf-8")
    proc = subprocess.run(
        [chrome, "--headless", "--dump-dom", f"--user-data-dir={tmp_path / 'isolated'}",
         "--no-first-run", "--disable-extensions", "--disable-background-networking",
         "--host-resolver-rules=MAP * ~NOTFOUND", "--window-size=1100,800", path.as_uri()],
        capture_output=True, text=True, encoding="utf-8", errors="replace", check=True, timeout=30,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    output = re.search(r"<pre>(.*?)</pre>", proc.stdout)
    assert output, (proc.stderr[-800:], proc.stdout[-800:])
    hits = json.loads(html.unescape(output[1]))
    assert "error" not in hits, hits
    assert hits["previews"] == {
        "clip-video": "当前 1920×1080 · 03:42",
        "clip-audio": "提取音轨 · 03:42",
        "clip-image": "截取当前帧 · 1920×1080",
        "loop-image": "截取当前帧 · 720×406",
        "tenor-image": "保存完整 GIF",
        "unknown-image": "识别动图或视频画面",
        "music-audio": "保存音频",
        "full-image": "保存 PNG · 3840×2160",
        "thumb-image": "优先原图 · 当前 3840×2160",
        "metadataUnknown-image": "保存 JPG",
        "longList-image": "整组 · 36 张图",
        "caption-image": "整组 · 2 张图",
        "mixed-image": "整组 · 1 张图 + 1 个 GIF",
        "tainted-image": "生成 GIF · 86 帧",
        "drawing-image": "保存 PNG · 480×320",
    }
    assert hits["invalidPreview"] == [False, False]
    assert hits["completion"] == [True, True, True, True]
    for target in ("unrelated-audio", "unrelated-image", "nav-video", "photo-audio", "caption-audio",
                   "icon-image", "icon-audio", "icon-video", "profile-audio", "profile-image", "count-audio",
                   "reply-audio", "share-audio", "other-audio", "other-image", "footer-image", "paragraph-image",
                   "menu-image", "frame-audio"):
        assert hits[target] is None, (target, hits[target])
    assert hits["overlay-audio"] == ["media-url", "https://media.test/clip.mp4"]
    assert hits["blobPlayer"] == ["page", "video", "clip-124", True, "https://media.test/", True]
    assert hits["normalTweet-video"] == hits["normalTweet-audio"] == [
        "media-url", "https://video.twimg.com/ext_tw_video/9950/vid/normal.mp4",
    ]
    assert hits["ambiguous-video"] == ["permalink", "https://x.com/test/status/9950/video/2"]
    assert hits["media-image"] is hits["clip-image"] is hits["locked-image"] is None
    assert hits["draws"] == [[name, 720, 406] for name in ["loop", "loop", "behind", "normalTweet", "normalBlob"]]
    assert hits["frameFallback"] == ["video-frame", "https://media.test/clip.mp4", 2.625]
    assert hits["beforeRelease"] == 0 and hits["ambiguous-image"] is None
    assert hits["probes"] == [["https://x.com/test/status/9950", 2]]
    for name in ["loop", "overlay", "normalTweet", "normalBlob"]:
        assert hits[name + "-frame"] == ["canvas", True, False, True]
    assert hits["still-image"] == hits["animated-image"] == ["direct-image", "https://media.test/cat.gif"]
    assert hits["tenor-image"] == ["gif-video", "https://media.tenor.com/id/animation.mp4"]
    assert hits["marked-image"] == ["gif-video", "https://media.test/cat.mp4"]
    assert hits["media-audio"] == ["media-url", "https://media.test/a.mp4"]
    assert hits["photo-image"] == ["direct-image", "https://media.test/photo.jpg"]
    assert hits["post-audio"] == ["permalink", "https://youtu.be/abc"]
    assert hits["caption-image"] == ["gallery-urls", ["https://media.test/one.jpg", "https://media.test/two.jpg"]]
    originals = ["https://media.test/" + url for url in ["full.jpg", "raw.png", "w_1200,c_crop/p.webp"]]
    for key, url in zip(["linked", "lazy", "responsive"], originals):
        assert hits[key + "-image"] == ["direct-image", url]
    assert hits["high-image"] == ["gallery-urls", originals]
    assert hits["first-image"] == ["direct-image", "https://media.test/one.jpg"]
    assert hits["art-image"] == ["direct-image", "https://media.test/art.png"]
    assert hits["film-audio"] == ["media-url", "https://media.test/film.mp4"]
    assert hits["outer-video"] == ["media-url", "https://cdn.test/nested.mp4"]
    assert hits["frame-video"] == ["permalink", "https://www.youtube.com/embed/clip-id"]
    assert hits["frame-image"] is None
    assert hits["frameCapture"] == [False, "无法读取嵌入画面", "请打开原视频页，播放后再截帧"]
    assert hits["unrecognized"] == [False, "未识别嵌入媒体", "请打开原播放页，或展开工具条手动选择媒体流"]
    assert hits["shield-image"] == ["direct-image", "https://media.test/thumbnail.jpg"]
    assert hits["tweet-image"] == hits["tweet-audio"] == ["permalink", "https://x.com/test/status/1234"]
    assert hits["gifText-image"] == ["permalink", "https://x.com/test/status/9876"]
    base = "https://video.twimg.com/tweet_video/"
    assert hits["gifDrops"] == {
        "playIcon": ["image", "gif-video", True, base + "one_1.mp4?tag=12"],
        "gifCover": ["image", "gif-video", True, base + "two-2.mp4"],
        "gifLike": None,
        "gifPoster": ["image", "gif-video", True, base + "three_3.mp4"],
        "gifBackground": ["image", "gif-video", True, base + "four-4.mp4"],
        "siblingPlay": ["image", "gif-video", True, base + "five.mp4"],
        "idleGif": ["image", "gif-video", True, base + "idle-6.mp4"],
    }
    assert hits["indexedGif"] == ["image", "gif-video", 2, "https://x.com/test/status/9878"]
    assert hits["douyin-audio"] == ["permalink", "https://www.douyin.com/video/123456789012345678"]
    assert hits["note-image"] == ["permalink", "https://www.xiaohongshu.com/explore/" + "a" * 24]
    for host, path in (
        ("www.youtube.com", "/watch?v=demo"),
        ("www.bilibili.com", "/video/BV1abcdef123"),
        ("www.xiaohongshu.com", "/explore/0123456789abcdef01234567"),
        ("www.kuaishou.com", "/short-video/abcd"),
    ):
        assert hits[host + "-image"] == ["permalink", "https://" + host + path]
    assert hits["www.youtube.com.example.org-image"] is None

    pixiv = hits["pixiv"]
    assert pixiv["captures"] == 0
    assert pixiv["artwork"] == pixiv["shielded"] == {
        "kind": "canvas", "id": "111111111", "animated": False, "exported": False,
    }
    assert pixiv["tainted"] == {"kind": "canvas", "id": "222222222", "animated": True, "exported": False}
    assert pixiv["preview"]["kind"] == "direct-image"
    assert pixiv["preview"]["id"] == "222222222" and pixiv["preview"]["animated"]
    assert pixiv["linkedCanvas"]["id"] == "222222222" and not pixiv["linkedCanvas"]["exported"]
    assert pixiv["blobPoster"] == pixiv["tainted"]
    assert pixiv["second"]["id"] == "555555555"
    assert pixiv["second"]["kind"] == "direct-image" and not pixiv["second"]["animated"]
    assert pixiv["second"]["url"].endswith("/555555555_p1.png")
    assert pixiv["recommended"]["id"] == "333333333" and not pixiv["recommended"]["animated"]
    assert pixiv["cardTitle"]["kind"] == "permalink"
    assert pixiv["cardTitle"]["url"] == "https://www.pixiv.net/artworks/333333333"
    assert not (pixiv["avatar"] or {}).get("id") and not (pixiv["decoration"] or {}).get("id")
    assert pixiv["heart"] is None and pixiv["blank"] is None and pixiv["pixivLike"] is None
    assert hits["drawing"] == ["canvas", None, True]
    assert hits["cancelZone"] == [True, "拖动到此处取消", True]
    assert hits["drawerRestored"]
    assert hits["canceled"] == [0, True, True]
    assert hits["quickClick"] == [0, True, True]
