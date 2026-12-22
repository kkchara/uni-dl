UniDLDock.styles = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .root {
      color-scheme: light;
      --bg: rgba(255, 255, 255, 0.96);
      --bg-sub: #f5f7fb;
      --fg: #111318;
      --fg-sub: #5c667a;
      --border: #dfe4ee;
      --hover: #eef2f8;
      --accent: #2563eb;
      --accent-soft: rgba(37, 99, 235, 0.12);
      --accent-border: rgba(37, 99, 235, 0.42);
      --accent-btn: #2563eb;
      --ok: #059669;
      --ok-soft: rgba(16, 185, 129, 0.14);
      --ok-border: rgba(5, 150, 105, 0.45);
      --warn: #d97706;
      --warn-soft: rgba(217, 119, 6, 0.13);
      --warn-border: rgba(217, 119, 6, 0.45);
      --err: #dc2626;
      --err-soft: rgba(239, 68, 68, 0.12);
      --err-border: rgba(220, 38, 38, 0.6);
      --shadow: 0 0 0 1px rgba(15, 23, 42, 0.06), 0 3px 9px rgba(15, 23, 42, 0.18), 0 14px 34px -5px rgba(15, 23, 42, 0.30);
      --cancel-bg: rgba(255, 255, 255, 0.68);
      --cancel-ink: #334155;
      --cancel-active: #b42335;
      --cancel-tint: rgba(255, 240, 242, 0.87);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      color: var(--fg);
      user-select: none;
      -webkit-user-select: none;
    }
    .root[data-theme="dark"] {
      color-scheme: dark;
      --bg: rgba(17, 20, 27, 0.96);
      --bg-sub: #1a1f29;
      --fg: #f3f6fb;
      --fg-sub: #9aa5b8;
      --border: #2a3140;
      --hover: #242b38;
      --accent: #60a5fa;
      --accent-soft: rgba(59, 130, 246, 0.2);
      --accent-border: rgba(96, 165, 250, 0.5);
      --accent-btn: #2563eb;
      --ok: #34d399;
      --ok-soft: rgba(16, 185, 129, 0.2);
      --ok-border: rgba(52, 211, 153, 0.48);
      --warn: #fbbf24;
      --warn-soft: rgba(245, 158, 11, 0.18);
      --warn-border: rgba(251, 191, 36, 0.5);
      --err: #f87171;
      --err-soft: rgba(248, 113, 113, 0.2);
      --err-border: rgba(248, 113, 113, 0.62);
      --shadow: 0 0 0 1px rgba(255, 255, 255, 0.16), 0 4px 12px rgba(0, 0, 0, 0.55), 0 18px 42px -4px rgba(0, 0, 0, 0.72);
      --cancel-bg: rgba(17, 20, 27, 0.71);
      --cancel-ink: #f1f5f9;
      --cancel-active: #ffb4be;
      --cancel-tint: rgba(63, 21, 33, 0.89);
    }

    /* Main Floating Pill Bar */
    .dock {
      --dock-scale: 1.1;
      position: fixed;
      z-index: 2147483646;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      max-width: calc(100% - 16px);
      gap: 9px;
      pointer-events: auto;
    }
    /* Scale the surfaces, never the viewport or the hit-testing coordinate space. */
    .dock > * { zoom: var(--dock-scale); max-width: 100%; }
    .dock.above { flex-direction: column-reverse; }
    .dock.dragging-action { pointer-events: none; }
    /* Preserve the full footprint, including an open drawer, for the drop hit test. */
    .dock.dragging-action > :not(.cancel-zone) { visibility: hidden; }
    .cancel-zone {
      position: absolute;
      inset: 0;
      border-radius: 12px;
      display: none;
      align-items: center;
      justify-content: center;
      gap: 7px;
      background: var(--cancel-bg);
      color: var(--cancel-ink);
      backdrop-filter: blur(8px);
      box-shadow: var(--shadow);
      font-size: 13px;
      font-weight: 600;
      line-height: 1.4;
      pointer-events: none;
      transition: background-color 120ms, color 120ms;
    }
    .cancel-zone::before {
      content: "";
      position: absolute;
      inset: 4px;
      border: 1px dashed currentColor;
      border-radius: 8px;
      opacity: 0.52;
    }
    .dock.dragging-action .cancel-zone { display: flex; }
    .dock.over-cancel .cancel-zone {
      color: var(--cancel-active);
      background: var(--cancel-tint);
    }
    .dock.over-cancel .cancel-zone::before { opacity: 1; border-style: solid; }

    .bar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 6px 5px 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      backdrop-filter: blur(12px);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .grip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 5px 4px 2px;
      cursor: grab;
      color: var(--fg-sub);
      border-radius: 7px;
    }
    .grip:active { cursor: grabbing; }
    .mode-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--accent);
      flex-shrink: 0;
    }
    .mode-dot.boost { background: var(--ok); }

    /* Three Draggable Action Pills */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 30px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: var(--bg-sub);
      color: var(--fg);
      font-size: 12.5px;
      font-weight: 600;
      letter-spacing: -0.01em;
      cursor: grab;
      transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease, color 0.14s ease;
      touch-action: none;
    }
    .pill:hover {
      background: var(--hover);
      transform: translateY(-1px);
    }
    .pill:active { cursor: grabbing; transform: scale(0.97); }
    .pill[data-mode="video"]:hover { border-color: var(--accent-border); color: var(--accent); }
    .pill[data-mode="audio"]:hover { border-color: var(--ok-border); color: var(--ok); }
    .pill[data-mode="image"]:hover { border-color: var(--warn-border); color: var(--warn); }
    .pill svg { flex-shrink: 0; }
    @media (max-width: 445px) {
      .bar { gap: 2px; padding-inline: 4px; }
      .bar .pill { gap: 3px; padding-inline: 6px; }
    }
    @media (max-width: 380px) {
      .bar .pill { padding-inline: 3px; }
      .bar .sep { display: none; }
      .bar .icon-btn { padding: 0; width: 25px; }
      .bar .grip { gap: 3px; padding-inline: 2px; }
      .drawer .tasks-head { flex-wrap: wrap; }
    }
    @media (max-width: 330px) {
      .bar .pill svg { display: none; }
    }

    .sep {
      width: 1px;
      height: 18px;
      background: var(--border);
      margin: 0 2px;
    }

    .icon-btn {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border: 1px solid transparent;
      border-radius: 7px;
      background: transparent;
      color: var(--fg-sub);
      cursor: pointer;
      transition: background 0.14s ease, color 0.14s ease;
    }
    .icon-btn:hover, .icon-btn.active {
      background: var(--hover);
      color: var(--fg);
    }
    .badge-num {
      position: absolute;
      top: 1px;
      right: 1px;
      min-width: 14px;
      height: 14px;
      padding: 0 3px;
      border-radius: 99px;
      background: #2563eb;
      color: #fff;
      font-size: 9.5px;
      font-weight: 700;
      display: none;
      align-items: center;
      justify-content: center;
    }
    .badge-num.show { display: inline-flex; }
    .alert-dot {
      position: absolute;
      top: 3px;
      right: 3px;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--warn);
      display: none;
    }
    .alert-dot.show { display: block; }

    /* Version Mismatch / Update Banner inside Drawer */
    .ver-alert {
      display: none;
      align-items: flex-start;
      gap: 7px;
      padding: 7px 9px;
      border-radius: 8px;
      background: var(--warn-soft);
      border: 1px solid var(--warn-border);
      color: var(--warn);
      font-size: 11.5px;
      line-height: 1.4;
    }
    .ver-alert.show { display: flex; }
    .ver-alert-text { flex: 1; min-width: 0; word-break: break-word; }
    .ver-alert-action {
      flex-shrink: 0;
      padding: 0;
      border: 0;
      color: inherit;
      background: transparent;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    .ver-alert-close {
      border: none;
      background: transparent;
      color: inherit;
      cursor: pointer;
      font-size: 13px;
      line-height: 1;
      padding: 0 2px;
      opacity: 0.8;
    }
    .ver-alert-close:hover { opacity: 1; }

    /* Sniffed Streams List inside Drawer */
    .sniff-section {
      display: none;
      flex-direction: column;
      gap: 6px;
    }
    .sniff-section.show { display: flex; }
    .sniff-toggle {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: none;
      background: transparent;
      color: var(--fg-sub);
      font-size: 11px;
      font-weight: 600;
      padding: 0;
      cursor: pointer;
    }
    .sniff-toggle:hover { color: var(--fg); }
    .sniff-pill {
      padding: 0 5px;
      border-radius: 99px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 10px;
      font-weight: 700;
    }
    .sniff-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 148px;
      overflow-y: auto;
      scrollbar-width: thin;
      scrollbar-color: var(--border) transparent;
    }
    .sniff-list.collapsed { display: none; }
    .sniff-item {
      padding: 6px 8px;
      border-radius: 8px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .sniff-kind {
      font-family: ui-monospace, Consolas, monospace;
      font-size: 9.5px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      flex-shrink: 0;
      text-transform: uppercase;
      background: var(--accent-soft);
      color: var(--accent);
    }
    .sniff-kind.audio { background: var(--ok-soft); color: var(--ok); }
    .sniff-kind.gif { background: var(--warn-soft); color: var(--warn); }
    .sniff-kind.hls { background: var(--accent-soft); color: var(--accent); }
    .sniff-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .sniff-name {
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sniff-meta {
      font-size: 10px;
      color: var(--fg-sub);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .sniff-acts { display: flex; gap: 3px; flex-shrink: 0; }
    .mini-btn {
      height: 22px;
      padding: 0 7px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .mini-btn:hover { background: var(--hover); }
    .mini-btn.primary {
      background: var(--accent-btn);
      border-color: var(--accent-btn);
      color: #fff;
    }
    .mini-btn.primary:hover { filter: brightness(1.08); }

    /* Hint strip on first open */
    .tip {
      font-size: 11px;
      color: var(--fg-sub);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 4px 10px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.08);
    }
    .tip.hidden { display: none; }

    /* Expandable Mini Drawer (dynamically synced to exact .bar width) */
    .drawer {
      width: 368px;
      max-height: calc(var(--drawer-room, 90vh) / var(--dock-scale));
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: thin;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      padding: 12px;
      display: none;
      flex-direction: column;
      gap: 10px;
      backdrop-filter: blur(12px);
    }
    .drawer.open { display: flex; }
    .drawer > * { flex-shrink: 0; }

    .drawer-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .status-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 99px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      color: var(--accent);
    }
    .status-chip.boost { color: var(--ok); }
    .status-chip.standalone { color: var(--accent); }
    .mini-actions { display: flex; gap: 4px; }

    .seg-bar {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 3px;
      padding: 3px;
      border-radius: 8px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
    }
    .seg {
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--fg-sub);
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 4px;
      cursor: pointer;
    }
    .seg.active {
      background: var(--bg);
      color: var(--fg);
      box-shadow: 0 1px 2px rgba(0,0,0,0.08);
    }

    .batch-box { display: flex; flex-direction: column; gap: 6px; }
    .batch-box textarea {
      width: 100%;
      resize: vertical;
      min-height: 54px;
      max-height: 120px;
      padding: 7px 9px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg-sub);
      color: var(--fg);
      font: 12px/1.4 inherit;
      outline: none;
    }
    .batch-box textarea:focus { border-color: var(--accent); }
    .batch-row { display: flex; gap: 6px; }
    .btn {
      flex: 1;
      height: 29px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg-sub);
      color: var(--fg);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn.primary {
      background: var(--accent-btn);
      border-color: var(--accent-btn);
      color: #fff;
    }
    .btn:hover { filter: brightness(1.06); }

    .tasks-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      font-weight: 600;
      color: var(--fg-sub);
    }
    .text-btn {
      border: none;
      background: transparent;
      color: var(--fg-sub);
      font-size: 11px;
      cursor: pointer;
      padding: 2px 4px;
    }
    .text-btn:hover { color: var(--fg); }

    .task-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 200px;
      overflow-y: auto;
      scrollbar-width: thin;
      scrollbar-color: var(--border) transparent;
    }
    .task-item {
      padding: 7px 9px;
      border-radius: 8px;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 3px;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .task-item.clickable {
      cursor: pointer;
    }
    .task-item.clickable:not(.armed):hover {
      background: var(--hover);
      border-color: var(--accent-border);
    }
    .task-item.done:hover {
      border-color: var(--ok-border);
    }
    .task-item.armed, .task-item.armed:hover {
      --accent: #fff;
      --accent-soft: #ffffff30;
      --fg-sub: #fff1f2;
      color: white;
      border-color: #a41934;
      background: #bb233e;
      transition: none;
    }
    .task-item.armed .task-action { color: white; }
    .task-item.armed .task-action:hover { background: #841329; }
    .task-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .task-name {
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
      flex: 1;
    }
    .task-st {
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 99px;
      flex-shrink: 0;
    }
    .task-st.done { background: var(--ok-soft); color: var(--ok); }
    .task-st.running, .task-st.queued { background: var(--accent-soft); color: var(--accent); }
    .task-st.pausing, .task-st.paused { background: var(--warn-soft); color: var(--warn); }
    .task-action { color: var(--accent); font-weight: 600; flex-shrink: 0; border-radius: 5px; }
    .task-action:hover { background: var(--accent-soft); }
    .task-action:disabled { opacity: .55; cursor: wait; }
    .task-st.failed { background: var(--err-soft); color: var(--err); }
    .task-st.armed { background: white; color: #a41934; }
    .task-st.canceled { background: rgba(148,163,184,0.2); color: var(--fg-sub); }
    .task-sub {
      font-size: 11px;
      color: var(--fg-sub);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .empty {
      font-size: 11.5px;
      color: var(--fg-sub);
      text-align: center;
      padding: 14px 8px;
    }

    /* A light viewfinder rim with four stronger corner marks. */
    .highlight {
      position: fixed;
      z-index: 2147483645;
      pointer-events: none;
      display: none;
      border-radius: 13px;
      box-shadow: inset 0 0 0 1.5px var(--drag), inset 0 0 0 2.5px #ffffff90,
                  inset 0 0 24px color-mix(in srgb, var(--drag) 20%, transparent),
                  0 0 0 1px #ffffffa6, 0 2px 10px #040b1933;
      background: linear-gradient(135deg, color-mix(in srgb, var(--drag-light) 13%, transparent),
                  transparent 42% 58%, color-mix(in srgb, var(--drag) 11%, transparent));
    }
    .highlight::before {
      content: "";
      position: absolute;
      inset: -1px;
      border: 4px solid var(--drag);
      border-radius: inherit;
      --arm: min(22px, 25%);
      --corner: linear-gradient(#000 0 0);
      mask: var(--corner) top left, var(--corner) top right, var(--corner) bottom left, var(--corner) bottom right;
      mask-size: var(--arm) var(--arm);
      mask-repeat: no-repeat;
    }
    .highlight.show { display: block; }
    .highlight.pulse {
      transform: scale(1.015);
      opacity: 0;
      transition: transform 0.24s ease, opacity 0.24s ease;
    }
    .hl-tag {
      position: absolute;
      top: -34px;
      max-width: min(260px, 100vw - 16px);
      padding: 5px 11px;
      border-radius: 9px;
      background: linear-gradient(110deg, color-mix(in srgb, var(--drag) 42%, #111827), #111827ee);
      border: 1px solid #ffffff40;
      color: #fff;
      font-size: 12px;
      line-height: 16px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    }
    .hl-tag::before {
      content: ""; display: inline-block; margin: 0 7px 1px 0;
      width: 7px; height: 7px; border-radius: 50%; background: var(--drag-light);
    }
    .hl-tag.below { top: auto; bottom: -34px; }
    .hl-tag.inside { top: 8px; }
    .drag-trail {
      position: fixed; left: 0; top: 0;
      overflow: visible; pointer-events: none;
      z-index: 2147483646; color: var(--drag);
    }
    .drag-trail path { pointer-events: none; }

    /* The area picker lives in the same shadow tree as the dock. */
    .root.selecting > :not(.region-layer) { visibility: hidden; }
    .region-layer {
      position: fixed; inset: 0; z-index: 2147483647;
      pointer-events: auto; cursor: crosshair; touch-action: none;
      overflow: hidden; user-select: none; overscroll-behavior: none;
      --shade: rgba(7, 12, 26, .50);
      --edge: color-mix(in srgb, var(--drag) 75%, white);
    }
    .region-layer:not(.drawing) { background: var(--shade); }
    .region-layer > * { position: absolute; pointer-events: none; }
    .region-box {
      display: none; box-shadow: 0 0 0 1.5px white, 0 0 0 3px var(--drag), 0 0 0 200vmax var(--shade);
      background: color-mix(in srgb, var(--drag) 6%, transparent);
      border-radius: 4px;
    }
    .drawing .region-box { display: block; }
    .region-box::before, .region-box::after {
      content: ""; position: absolute; width: 8px; height: 8px;
      border: 2px solid white; background: var(--drag); border-radius: 50%;
    }
    .region-box::before { top: -6px; left: -6px; }
    .region-box::after { bottom: -6px; right: -6px; }
    .region-target {
      border-radius: 9px;
      box-shadow: inset 0 0 0 3px var(--drag), inset 0 0 0 4px #ffffffc9, 0 0 0 1px #ffffffaf;
      background: linear-gradient(135deg, color-mix(in srgb, var(--drag) 26%, transparent), transparent 65%);
    }
    .region-target::before {
      content: attr(data-number); position: absolute; top: 4px; left: 4px;
      display: grid; place-items: center; padding: 0 4px;
      min-width: 13px; height: 21px; border-radius: 12px;
      font: 700 12px/1 system-ui, sans-serif; font-variant-numeric: tabular-nums;
      background: var(--drag); color: white; border: 1.5px solid white;
      box-shadow: 0 1px 6px #0005;
    }
    .region-hud {
      left: 50%; top: 24px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 11px;
      max-width: calc(100vw - 24px); padding: 10px 14px 10px 10px;
      background: linear-gradient(120deg, color-mix(in srgb, var(--drag) 18%, #131a27), #101621f2 80%);
      border: 1px solid #ffffff38; box-shadow: 0 4px 16px #0004, 0 14px 35px -10px #0006;
      border-radius: 17px; color: white; white-space: nowrap;
      font-size: 14px; font-weight: 650; line-height: 1.45;
      backdrop-filter: blur(14px);
    }
    .region-hud.low { top: auto; bottom: 24px; }
    .region-hud strong { color: var(--drag-light); margin-left: 9px; font-variant-numeric: tabular-nums; }
    .region-hud small { display: block; font-size: 12px; font-weight: 450; color: #e0e7f3; }
    .region-hud kbd {
      font: 600 11px/1.7 system-ui; color: #fff; border: 1px solid #ffffff4f;
      border-radius: 5px; background: #ffffff14; padding: 0 6px; margin-left: 5px;
    }
    .region-cross { top: 0; left: 0; }
    .region-cross::before, .region-cross::after {
      content: ""; position: absolute; background: #ffffff5c; box-shadow: 0 0 1px #10162399;
    }
    .region-cross::before { width: 200vw; left: -100vw; height: 1px; }
    .region-cross::after { height: 200vh; top: -100vh; width: 1px; }
    @media (max-width: 350px) {
      .region-hud { gap: 7px; padding: 8px; white-space: normal; }
      .region-hud .ghost-icon { display: none; }
    }
    /* Cursor preview. Only local text and the existing action icon. */
    .ghost {
      position: fixed;
      left: 0;
      top: 0;
      z-index: 2147483647;
      pointer-events: none;
      display: none;
      align-items: center;
      gap: 10px;
      width: max-content;
      max-width: calc(100vw - 16px);
      padding: 9px 14px 9px 10px;
      border-radius: 15px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--fg);
      line-height: 1.4;
      box-shadow: 0 2px 5px #07112324, 0 10px 28px -4px #07112352;
      font-variant-numeric: tabular-nums;
    }
    .ghost.show { display: inline-flex; }
    .ghost-icon {
      display: grid; place-items: center; flex-shrink: 0;
      width: 34px; height: 34px; border-radius: 11px;
      background: linear-gradient(145deg, var(--drag-light) -45%, var(--drag) 72%);
      color: white;
      box-shadow: inset 0 1px #ffffff48, 0 2px 5px #11182721;
    }
    .ghost-icon svg { width: 20px; height: 20px; }
    .ghost-copy { min-width: 0; }
    .ghost-copy > span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #ghost-detail { font-size: 13.5px; font-weight: 650; }
    #ghost-action { font-size: 11.5px; color: var(--fg-sub); margin-top: 1px; }
    .ghost.waiting { padding: 6px 11px 6px 7px; border-radius: 11px; }
    .ghost.waiting .ghost-icon { width: 24px; height: 24px; border-radius: 7px; background: var(--fg-sub); }
    .ghost.waiting svg { width: 15px; height: 15px; }
    .ghost.waiting #ghost-detail { display: none; }
    .ghost.waiting #ghost-action { font-size: 12px; margin: 0; }

    /* Non-intrusive Bottom-Right Toast */
    .toast {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 2147483647;
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: min(286px, 100% - 40px);
      max-width: min(394px, 100% - 40px);
      min-height: 73px;
      padding: 14px 17px;
      line-height: 1.45;
      background: var(--bg);
      color: var(--fg);
      border: 1px solid var(--border);
      border-radius: 15px;
      box-shadow: var(--shadow);
      opacity: 0;
      transform: translateY(10px);
      pointer-events: none;
      transition: opacity 0.18s ease, transform 0.18s ease;
    }
    .toast.show { opacity: 1; transform: translateY(0); pointer-events: auto; }
    .toast.clickable { cursor: pointer; }
    .toast.clickable:hover { border-color: var(--ok-border); }
    .toast-body { min-width: 0; flex: 1; }
    .toast-title { font-size: 14.5px; font-weight: 650; overflow-wrap: anywhere; }
    .toast-sub {
      color: var(--fg-sub);
      font-size: 13px; margin-top: 3px; overflow-wrap: anywhere;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
    }
    .toast-sub:empty { display: none; }
    .toast-dot {
      display: grid; place-items: center; flex-shrink: 0;
      width: 34px; height: 34px; border-radius: 50%;
      background: var(--accent-soft); color: var(--accent);
    }
    .toast-dot::after { content: "i"; font: 700 18px/1 Georgia, serif; }
    .toast-dot.err { background: var(--err-soft); color: var(--err); }
    .toast-dot.err::after { content: "!"; }
    .toast-dot.busy::after {
      content: ""; width: 14px; height: 14px;
      border: solid 2px currentColor; border-right-color: transparent;
      border-radius: 50%;
    }
    @keyframes unidl-busy { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: no-preference) {
      .toast.show .toast-dot.busy::after { animation: unidl-busy 850ms linear infinite; }
    }
    .toast.clickable .toast-dot { background: var(--ok-soft); color: var(--ok); }
    .toast.clickable .toast-dot::after {
      content: ""; width: 13px; height: 7px;
      border: solid currentColor; border-width: 0 0 2.5px 2.5px;
      transform: translateY(-2px) rotate(-45deg);
    }
    @media (prefers-reduced-motion: reduce) {
      .highlight.pulse, .toast { transition: none; transform: none; }
      .drag-trail { display: none; }
    }
      .download-choice {
      pointer-events: auto; color: var(--fg); background: var(--bg); border: 1px solid var(--border);
      font-family: inherit; font-size: 13px; line-height: 1.55;
      border-radius: 16px; box-shadow: var(--shadow); width: min(354px, 92vw);
      padding: 21px; max-height: 92vh; overflow: auto; user-select: text;
    }
    .download-choice { background: #fff; }
    .root[data-theme="dark"] .download-choice { background: #131720; }
    .download-choice :focus-visible { outline: 2px solid var(--accent-border); outline-offset: 2px; }
    .download-choice::backdrop { background: rgb(9 16 26 / .29); }
    .download-choice strong { font-size: 17px; font-weight: 650; }
    .choice-hint { margin-top: 4px; color: var(--fg-sub); font-size: 12px; overflow-wrap: anywhere; }
    .choice-fields { display: grid; gap: 10px; margin: 18px 0; }
    .choice-field, .choice-check, .choice-actions, .group-actions { display: flex; align-items: center; gap: 8px; }
    .choice-field { justify-content: space-between; }
    .choice-check { cursor: pointer; font-size: 12px; overflow-wrap: anywhere; }
    .choice-check input { margin: 0; accent-color: var(--accent-btn); }
    .choice-field select, .choice-btn, .choice-path { font: inherit; padding: 7px 11px; color: var(--fg);
      border-radius: 8px; background: var(--bg-sub); border: 1px solid var(--border); cursor: pointer; }
    .choice-path { width: 100%; min-width: 0; cursor: text; }
    .choice-fields:empty { display: none; }
    .choice-fields:empty + .choice-actions { margin-top: 20px; }
    .choice-field select { width: 73%; }
    .choice-actions { justify-content: flex-end; }
    .choice-btn:hover { background: var(--hover); }
    .choice-btn.primary { color: white; background: var(--accent-btn); border-color: transparent; }
    .choice-btn.primary:hover { filter: brightness(1.08); }
    .choice-btn:disabled { opacity: .55; }
    .error-details { font-size: 11px; color: var(--fg-sub); overflow-wrap: anywhere; user-select: text; margin-top: 4px; }
    .error-details summary, .error-details a { color: var(--accent); cursor: pointer; }
    .group-actions { margin-top: 4px; }
`;
