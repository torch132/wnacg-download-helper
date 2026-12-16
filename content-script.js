(() => {
  const QUICK_DOWNLOAD = "WNACG_QUICK_DOWNLOAD";
  const QUICK_DOWNLOAD_STATUS = "WNACG_QUICK_DOWNLOAD_STATUS";
  const QUICK_DOWNLOAD_STATES = "WNACG_QUICK_DOWNLOAD_STATES";
  const OPEN_SIDE_PANEL = "WNACG_OPEN_SIDE_PANEL";
  const BACKGROUND_SCAN = "WNACG_BACKGROUND_SCAN";
  const FLOATING_BATCH_DOWNLOAD = "WNACG_FLOATING_BATCH_DOWNLOAD";
  const BACKGROUND_ADD_WATCH = "WNACG_BACKGROUND_ADD_WATCH";
  const GET_SESSION_SCAN_STATUS = "WNACG_GET_SESSION_SCAN_STATUS";
  const STORAGE_KEY = "wnacgStateV1";
  const DIR_SUMMARY_KEY = "wnacgDirSummaryV1";
  const FLOATING_UI_KEY = "wnacgFloatingUiV1";
  const STATE_LOCK = "wnacg-state-write";
  const FLOATING_ROOT_ID = "wnacg-helper-floating-root";
  const BUTTON_CLASS = "wnacg-helper-download";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const REFRESH_COVERAGE_HINT = "当前关注超出索引覆盖范围，请先点击「侧栏刷新本地磁盘」。";

  function albumInfo(item) {
    const titleLink = item.querySelector(
      '.info > .title > a[href*="photos-index-aid-"]'
    );
    const link = titleLink ||
      item.querySelector('a[href*="photos-index-aid-"]');
    if (!link) return null;
    try {
      const url = new URL(link.getAttribute("href") || "", location.href);
      const aid = url.pathname.match(/^\/photos-index-aid-(\d+)\.html$/i)?.[1];
      const title = String(link.getAttribute("title") || link.textContent || "").trim();
      const isCollection = [...item.querySelectorAll(".sr_ctag")]
        .some((node) => String(node.textContent || "").trim() === "合集");
      return aid && title ? { aid, title, titleLink, isCollection } : null;
    } catch {
      return null;
    }
  }

  function splitTitleTags(value) {
    return String(value ?? "")
      .split(/(\[中国翻訳\]|\[DL版\]|\[無修正\])/gu)
      .filter(Boolean)
      .map((text) => ({
        text,
        kind:
          text === "[中国翻訳]"
            ? "translation"
            : text === "[DL版]"
              ? "dl"
              : text === "[無修正]"
                ? "uncensored"
                : null
      }));
  }

  function highlightTitle(link) {
    if (!link || link.dataset.wnacgHelperTitleHighlighted === "true") return;
    const title = link.textContent || "";
    const parts = splitTitleTags(title);
    if (!parts.some((part) => part.kind)) {
      link.dataset.wnacgHelperTitleHighlighted = "true";
      return;
    }
    link.replaceChildren();
    for (const part of parts) {
      if (!part.kind) {
        link.append(document.createTextNode(part.text));
        continue;
      }
      const tag = document.createElement("span");
      tag.className = `wnacg-helper-title-token is-${part.kind}`;
      tag.textContent = part.text;
      link.append(tag);
    }
    link.dataset.wnacgHelperTitleHighlighted = "true";
  }

  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      el.setAttribute(key, value);
    }
    return el;
  }

  function iconForState(state = "idle") {
    const svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    if (state === "downloading") {
      svg.append(svgEl("path", { d: "M21 12a9 9 0 1 1-6.2-8.56" }));
    } else if (state === "complete") {
      svg.append(svgEl("polyline", { points: "5 12.5 10 17.5 19 7.5" }));
    } else if (state === "error") {
      svg.append(
        svgEl("path", { d: "M3 12a9 9 0 1 0 3-6.7L3 8" }),
        svgEl("polyline", { points: "3 3 3 8 8 8" })
      );
    } else {
      svg.append(svgEl("path", { d: "M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5M5 20h14" }));
    }
    return svg;
  }

  function setButtonState(button, state, message) {
    const normalized = ["idle", "downloading", "complete", "error"].includes(state) ? state : "idle";
    const changed = button.dataset.state !== normalized || !button.firstElementChild;
    button.dataset.state = normalized;
    button.disabled = normalized === "downloading";
    if (changed) {
      button.replaceChildren(iconForState(normalized));
    }
    const labels = {
      idle: "一键下载",
      downloading: "正在下载",
      complete: "下载完成",
      error: "下载失败，点击重试"
    };
    const label = message || labels[normalized] || labels.idle;
    button.setAttribute("aria-label", label);
    button.title = label;
  }

  function createButton({ aid, title, isCollection }) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = BUTTON_CLASS;
    button.dataset.aid = aid;
    button.dataset.title = title;
    button.dataset.collection = isCollection ? "true" : "false";
    setButtonState(button, "idle");
    return button;
  }

  function mountButtons(root = document) {
    const addedAids = [];
    for (const item of root.querySelectorAll?.(".gallary_item") || []) {
      if (item.dataset.wnacgHelperMounted === "true") continue;
      const info = albumInfo(item);
      const infoColumn = item.querySelector(".info > .info_col");
      if (!info || !infoColumn) continue;
      highlightTitle(info.titleLink);
      infoColumn.append(createButton(info));
      item.dataset.wnacgHelperMounted = "true";
      addedAids.push(info.aid);
    }
    if (addedAids.length > 0) void syncButtonStates(addedAids);
  }

  function buttonsForAid(aid) {
    return document.querySelectorAll(
      `.${BUTTON_CLASS}[data-aid="${CSS.escape(String(aid))}"]`
    );
  }

  async function syncButtonStates(aids) {
    try {
      const response = await chrome.runtime.sendMessage({
        type: QUICK_DOWNLOAD_STATES,
        aids
      });
      if (!response?.ok) return;
      for (const [aid, state] of Object.entries(response.states || {})) {
        for (const button of buttonsForAid(aid)) setButtonState(button, state);
      }
    } catch {
      // 后台脚本重载期间保持默认状态，用户点击时仍会再次校验。
    }
  }

  function showToast(message, state = "info") {
    let region = document.getElementById("wnacg-helper-toast-region");
    if (!region) {
      region = document.createElement("div");
      region.id = "wnacg-helper-toast-region";
      region.setAttribute("aria-live", "polite");
      document.body.append(region);
    }
    const toast = document.createElement("div");
    toast.className = `wnacg-helper-toast is-${state}`;
    toast.textContent = message;
    region.append(toast);
    setTimeout(() => toast.remove(), 5000);
  }

  document.addEventListener("click", async (event) => {
    const button = event.target.closest?.(`.${BUTTON_CLASS}`);
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.isTrusted) return;
    if (button.dataset.state === "downloading") return;

    setButtonState(button, "downloading");
    try {
      const response = await chrome.runtime.sendMessage({
        type: QUICK_DOWNLOAD,
        aid: button.dataset.aid,
        title: button.dataset.title,
        isCollection: button.dataset.collection === "true"
      });
      if (!response?.ok) throw new Error(response?.message || "无法创建下载任务。");
      setButtonState(button, response.state || "downloading", response.message);
      showToast(response.message || "下载已开始。", response.state === "complete" ? "success" : "info");
    } catch (error) {
      setButtonState(button, "error", error?.message || String(error));
      showToast(`下载失败：${error?.message || String(error)}`, "error");
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== QUICK_DOWNLOAD_STATUS) return;
    for (const button of buttonsForAid(message.aid)) {
      setButtonState(button, message.state, message.message);
    }
    showToast(message.message, message.state === "complete" ? "success" : "error");
  });

  mountButtons();
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches?.(".gallary_item")) mountButtons(node.parentElement || document);
        else if (node.querySelector?.(".gallary_item")) mountButtons(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  /* =====================================================================
   * Shadow DOM 悬浮卡片（方案 A）
   * - 与 wnACG 宿主页面 CSS 完全隔离，严禁使用 innerHTML；
   * - 通过 navigator.locks("wnacg-state-write") 与侧栏/后台共享写锁；
   * - 文件系统授权、本地查重与无修正替换统一通过 WNACG_OPEN_SIDE_PANEL 唤起原生侧栏完成。
   * ===================================================================== */

  const DEFAULT_FLOATING_UI = Object.freeze({
    x: null,
    y: 76,
    anchorRight: 18,
    minimized: false,
    openSections: ["updates"],
    themeMode: "auto"
  });

  const FP_DATE_FMT = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });

  const FP_TIME_FMT = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });

  const FP_STATUS_PRIORITY = Object.freeze({
    downloaded: 5,
    downloading: 4,
    ignored: 3,
    failed: 2,
    pending: 1
  });

  const FP_UNCENSORED_RE = /\[\s*[无無]修正(?:版)?\s*\]|(?<=^|\s|話|话)[无無]修正(?:版)?(?=\s|$)/gu;
  const FP_CHAPTER_SUFFIX_RE = /(?:^|\s)((?:全\s*)?(?:第\s*)?\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?\s*(?:話|话|回|章|卷|巻)|(?:ch(?:apter)?|ep(?:isode)?)\.?\s*\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?)(?:\s*[\[(（]?(?:完|完結|完结)[\])）]?)?$/iu;
  const FP_CHAPTER_REMAINDER_RE = /^((?:(?:全\s*)?(?:第\s*)?\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?\s*(?:話|话|回|章|卷|巻)?|(?:ch(?:apter)?|ep(?:isode)?)\.?\s*\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?|(?:番外篇|外傳|外传|特別篇|特别篇|序章|終章|终章|後記|后记)(?:\s*\d+)?))(?:\s*[\[(（]?(?:完|完結|完结)[\])）]?)?$/iu;

  const FLOATING_STYLES = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483640;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei", sans-serif;
      color-scheme: light dark;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    .fp-root {
      --bg-card: #ffffff;
      --bg-well: #f5f5f2;
      --bg-subtle: #eeeee9;
      --bg-hover: #e7e7e0;
      --border-subtle: rgba(24, 24, 27, 0.09);
      --border-default: rgba(24, 24, 27, 0.14);
      --border-strong: rgba(24, 24, 27, 0.22);
      --text-primary: #18181b;
      --text-secondary: #52525b;
      --text-muted: #71717a;
      --text-faint: #a1a1aa;
      --accent: #0f766e;
      --accent-hover: #115e59;
      --accent-text: #ffffff;
      --accent-soft: rgba(15, 118, 110, 0.11);
      --accent-border: rgba(15, 118, 110, 0.28);
      --success: #15803d;
      --success-soft: rgba(21, 128, 61, 0.11);
      --success-border: rgba(21, 128, 61, 0.24);
      --warning: #b45309;
      --warning-soft: rgba(180, 83, 9, 0.11);
      --warning-border: rgba(180, 83, 9, 0.26);
      --danger: #be123c;
      --danger-soft: rgba(190, 18, 60, 0.10);
      --danger-border: rgba(190, 18, 60, 0.26);
      --info: #0369a1;
      --info-soft: rgba(3, 105, 161, 0.10);
      --shadow-float: 0 18px 40px -10px rgba(24, 24, 27, 0.24), 0 2px 8px rgba(24, 24, 27, 0.08);
      --btn-icon-bg: rgba(24, 24, 27, 0.05);
      --btn-icon-hover: rgba(24, 24, 27, 0.11);
      --font-mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      color: var(--text-primary);
      font-size: 12.5px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    @media (prefers-color-scheme: dark) {
      .fp-root {
        --bg-card: #18191c;
        --bg-well: #202226;
        --bg-subtle: #25282e;
        --bg-hover: #2d3038;
        --border-subtle: rgba(255, 255, 255, 0.085);
        --border-default: rgba(255, 255, 255, 0.14);
        --border-strong: rgba(255, 255, 255, 0.22);
        --text-primary: #f4f4f5;
        --text-secondary: #a1a1aa;
        --text-muted: #7e818c;
        --text-faint: #52525b;
        --accent: #2dd4bf;
        --accent-hover: #5eead4;
        --accent-text: #042f2e;
        --accent-soft: rgba(45, 212, 191, 0.13);
        --accent-border: rgba(45, 212, 191, 0.30);
        --success: #4ade80;
        --success-soft: rgba(74, 222, 128, 0.12);
        --success-border: rgba(74, 222, 128, 0.25);
        --warning: #fbbf24;
        --warning-soft: rgba(251, 191, 36, 0.12);
        --warning-border: rgba(251, 191, 36, 0.28);
        --danger: #fb7185;
        --danger-soft: rgba(251, 113, 133, 0.13);
        --danger-border: rgba(251, 113, 133, 0.30);
        --info: #38bdf8;
        --info-soft: rgba(56, 189, 248, 0.13);
        --shadow-float: 0 22px 48px -10px rgba(0, 0, 0, 0.68), 0 0 0 1px rgba(255, 255, 255, 0.06);
        --btn-icon-bg: rgba(255, 255, 255, 0.07);
        --btn-icon-hover: rgba(255, 255, 255, 0.14);
      }
    }

    button, input {
      font: inherit;
      color: inherit;
    }

    button:focus-visible, input:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }

    [hidden] {
      display: none !important;
    }

    /* ===== Floating Card Shell ===== */
    .fp-card {
      position: fixed;
      pointer-events: auto;
      width: min(346px, calc(100vw - 24px));
      max-height: min(82vh, 690px);
      display: flex;
      flex-direction: column;
      background: var(--bg-card);
      border: 1px solid var(--border-default);
      border-radius: 14px;
      box-shadow: var(--shadow-float);
      overflow: hidden;
      user-select: none;
    }

    .fp-card.is-dragging {
      cursor: grabbing;
      opacity: 0.96;
    }

    /* ===== Draggable Header ===== */
    .fp-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 10px 10px 10px 8px;
      background: var(--bg-card);
      border-bottom: 1px solid var(--border-subtle);
      cursor: grab;
      touch-action: none;
      flex: 0 0 auto;
    }

    .fp-header:active {
      cursor: grabbing;
    }

    .fp-brand {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1 1 auto;
    }

    .fp-grip {
      width: 12px;
      height: 18px;
      flex: 0 0 12px;
      color: var(--text-faint);
      display: grid;
      place-items: center;
    }

    .fp-grip svg {
      width: 10px;
      height: 16px;
      fill: currentColor;
    }

    .fp-logo {
      width: 22px;
      height: 22px;
      flex: 0 0 22px;
      border-radius: 6px;
      overflow: hidden;
      display: grid;
      place-items: center;
    }

    .fp-logo svg {
      width: 22px;
      height: 22px;
      display: block;
    }

    .fp-brand-copy {
      min-width: 0;
      flex: 1 1 auto;
    }

    .fp-title {
      font-size: 13px;
      font-weight: 700;
      line-height: 1.2;
      color: var(--text-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-subtitle {
      margin-top: 2px;
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10.5px;
      line-height: 1.2;
      color: var(--text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-subtitle.is-busy {
      color: var(--accent);
      font-weight: 600;
    }

    .fp-sync-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex: 0 0 6px;
      background: var(--success);
    }

    .fp-sync-dot.is-busy {
      background: var(--accent);
      box-shadow: 0 0 0 2.5px var(--accent-soft);
    }

    .fp-sync-dot.is-warn {
      background: var(--warning);
    }

    .fp-header-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 0 0 auto;
    }

    /* 顶栏常驻“检查更新”紧凑药丸按钮：与 28px 图标按钮齐高，折叠手风琴时仍可一键直达 */
    .fp-header-check {
      height: 28px;
      padding: 0 8px;
      border: 1px solid var(--accent-border);
      border-radius: 7px;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      font-size: 11.5px;
      font-weight: 650;
      line-height: 1;
      white-space: nowrap;
      flex: 0 0 auto;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease, opacity 140ms ease;
    }

    .fp-header-check:hover:not(:disabled) {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-text);
    }

    .fp-header-check:disabled {
      opacity: 0.62;
      cursor: not-allowed;
    }

    .fp-header-check svg {
      width: 12.5px;
      height: 12.5px;
      flex: 0 0 auto;
      fill: none;
      stroke: currentColor;
      stroke-width: 2.1;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .fp-header-check.is-busy svg {
      animation: fp-spin 1s linear infinite;
    }

    @keyframes fp-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }

    @media (prefers-reduced-motion: reduce) {
      .fp-header-check.is-busy svg {
        animation: none;
      }
    }

    .fp-icon-btn {
      width: 28px;
      height: 28px;
      padding: 0;
      border: 1px solid var(--border-subtle);
      border-radius: 7px;
      background: var(--btn-icon-bg);
      color: var(--text-secondary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
    }

    .fp-icon-btn:hover {
      background: var(--btn-icon-hover);
      color: var(--text-primary);
      border-color: var(--border-default);
    }

    .fp-icon-btn.is-accent {
      color: var(--accent);
    }

    .fp-icon-btn svg {
      width: 14px;
      height: 14px;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    /* ===== Scrollable Accordion Body ===== */
    .fp-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overflow-x: hidden;
      user-select: text;
    }

    .fp-section {
      border-bottom: 1px solid var(--border-subtle);
    }

    .fp-section:last-child {
      border-bottom: 0;
    }

    .fp-acc-trigger {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8.5px 12px;
      border: 0;
      background: transparent;
      color: var(--text-primary);
      cursor: pointer;
      text-align: left;
      transition: background-color 120ms ease;
    }

    .fp-acc-trigger:hover {
      background: var(--bg-well);
    }

    .fp-acc-left {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      font-size: 12.5px;
      font-weight: 650;
    }

    .fp-acc-caret {
      width: 12px;
      height: 12px;
      flex: 0 0 12px;
      color: var(--text-muted);
      display: grid;
      place-items: center;
      font-size: 10px;
      line-height: 1;
    }

    .fp-acc-icon {
      width: 14px;
      height: 14px;
      flex: 0 0 14px;
      color: var(--text-secondary);
      display: grid;
      place-items: center;
    }

    .fp-section.is-open .fp-acc-icon {
      color: var(--accent);
    }

    .fp-acc-icon svg {
      width: 14px;
      height: 14px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.9;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .fp-acc-right {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 0 0 auto;
    }

    .fp-badge {
      padding: 1.5px 7px;
      border-radius: 99px;
      background: var(--bg-well);
      color: var(--text-secondary);
      font-size: 10.5px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .fp-badge.is-accent {
      background: var(--accent-soft);
      color: var(--accent);
    }

    .fp-badge.is-success {
      background: var(--success-soft);
      color: var(--success);
    }

    .fp-badge.is-warn {
      background: var(--warning-soft);
      color: var(--warning);
    }

    .fp-err-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--danger);
      flex: 0 0 6px;
    }

    .fp-acc-panel {
      padding: 0 10px 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    /* ===== Sticky Top Action Dock inside Updates Accordion ===== */
    .fp-updates-dock {
      position: sticky;
      top: 0;
      z-index: 4;
      background: var(--bg-well);
      border: 1px solid var(--border-default);
      border-radius: 10px;
      overflow: hidden;
    }

    .fp-dock-row1 {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 9px;
    }

    .fp-dock-summary {
      min-width: 0;
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .fp-dock-counts {
      font-size: 12px;
      font-weight: 650;
      color: var(--text-primary);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .fp-dock-counts .is-danger {
      color: var(--danger);
    }

    .fp-dock-dir {
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 10.5px;
      color: var(--text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-dock-dir-dot {
      width: 5.5px;
      height: 5.5px;
      border-radius: 50%;
      flex: 0 0 5.5px;
      background: var(--text-faint);
    }

    .fp-dock-dir-dot.is-online { background: var(--success); }
    .fp-dock-dir-dot.is-warn { background: var(--warning); }
    .fp-dock-dir-dot.is-error { background: var(--danger); }

    .fp-btn {
      height: 30px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid transparent;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 650;
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color 130ms ease, border-color 130ms ease, opacity 130ms ease;
    }

    .fp-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .fp-btn svg {
      width: 13px;
      height: 13px;
      flex: 0 0 auto;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .fp-btn-accent {
      background: var(--accent);
      color: var(--accent-text);
      height: 32px;
      padding: 0 11px;
      flex: 0 0 auto;
    }

    .fp-btn-accent:hover:not(:disabled) {
      background: var(--accent-hover);
    }

    .fp-btn-secondary {
      background: var(--bg-card);
      border-color: var(--border-default);
      color: var(--text-primary);
    }

    .fp-btn-secondary:hover:not(:disabled) {
      background: var(--bg-hover);
    }

    .fp-btn-ghost {
      height: 24px;
      padding: 0 7px;
      background: transparent;
      color: var(--text-secondary);
      font-size: 11px;
    }

    .fp-btn-ghost:hover:not(:disabled) {
      background: var(--bg-hover);
      color: var(--text-primary);
    }

    .fp-btn-danger-soft {
      height: 24px;
      padding: 0 7px;
      background: var(--danger-soft);
      border-color: var(--danger-border);
      color: var(--danger);
      font-size: 11px;
    }

    .fp-dock-row2 {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 6px 9px;
      border-top: 1px solid var(--border-subtle);
      background: var(--bg-card);
    }

    .fp-select-wrap {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .fp-check-label {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }

    .fp-checkbox {
      width: 14px;
      height: 14px;
      margin: 0;
      accent-color: var(--accent);
      cursor: pointer;
    }

    .fp-sel-count {
      font-size: 10.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .fp-batch-btns {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 0 0 auto;
    }

    /* ===== Update Groups & Rows ===== */
    .fp-groups {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .fp-group {
      background: var(--bg-well);
      border: 1px solid var(--border-subtle);
      border-radius: 9px;
      overflow: hidden;
    }

    .fp-group-toggle {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 8px 9px;
      border: 0;
      background: transparent;
      color: var(--text-primary);
      text-align: left;
      cursor: pointer;
    }

    .fp-group-toggle:hover {
      background: var(--bg-hover);
    }

    .fp-group-caret {
      width: 12px;
      flex: 0 0 12px;
      color: var(--text-muted);
      font-size: 10px;
      text-align: center;
    }

    .fp-group.is-open .fp-group-caret {
      color: var(--accent);
    }

    .fp-group-name {
      flex: 1 1 auto;
      min-width: 0;
      font-size: 12px;
      font-weight: 650;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-group-tag {
      flex: 0 0 auto;
      padding: 1px 6px;
      border-radius: 99px;
      background: var(--success-soft);
      border: 1px solid var(--success-border);
      color: var(--success);
      font-size: 9.5px;
      font-weight: 700;
    }

    .fp-group-count {
      flex: 0 0 auto;
      font-size: 10.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }

    .fp-group-rows {
      border-top: 1px solid var(--border-subtle);
      background: var(--bg-card);
      display: flex;
      flex-direction: column;
    }

    .fp-row {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 7px 9px;
      border-bottom: 1px solid var(--border-subtle);
    }

    .fp-row:last-child {
      border-bottom: 0;
    }

    .fp-row-check {
      padding-top: 2px;
      flex: 0 0 auto;
    }

    .fp-row-body {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .fp-row-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px;
    }

    .fp-row-link {
      color: var(--text-primary);
      font-size: 11.8px;
      font-weight: 550;
      line-height: 1.45;
      text-decoration: none;
      word-break: break-word;
    }

    .fp-row-link:hover {
      color: var(--accent);
      text-decoration: underline;
    }

    .fp-row.is-downloaded .fp-row-link {
      color: var(--text-secondary);
    }

    /* 精确沿用莫兰迪标题标签色并禁止折行 */
    .fp-token {
      display: inline-block;
      margin: 1px 3px 1px 0;
      padding: 0 4.5px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 700;
      line-height: 1.5;
      white-space: nowrap;
      vertical-align: 0.5px;
    }

    .fp-token.is-translation { background: #ff677d; color: #4a1822; }
    .fp-token.is-dl { background: #a8e6cf; color: #24483d; }
    .fp-token.is-uncensored { background: #6a9cbb; color: #142b38; }

    .fp-status-pill {
      flex: 0 0 auto;
      padding: 1.5px 6px;
      border-radius: 99px;
      background: var(--bg-well);
      color: var(--text-secondary);
      font-size: 10px;
      font-weight: 650;
      white-space: nowrap;
    }

    .fp-status-pill.is-pending { background: var(--warning-soft); color: var(--warning); }
    .fp-status-pill.is-downloading { background: var(--info-soft); color: var(--info); }
    .fp-status-pill.is-downloaded { background: var(--success-soft); color: var(--success); }
    .fp-status-pill.is-failed { background: var(--danger-soft); color: var(--danger); }

    .fp-row-meta {
      font-size: 10.5px;
      color: var(--text-muted);
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
    }

    .fp-note {
      padding: 4px 6px;
      border-radius: 5px;
      font-size: 10px;
      line-height: 1.4;
      overflow-wrap: anywhere;
      word-break: normal;
    }

    .fp-note.is-replace {
      background: var(--warning-soft);
      border: 1px solid var(--warning-border);
      color: var(--warning);
    }

    .fp-note.is-error {
      background: var(--danger-soft);
      border: 1px solid var(--danger-border);
      color: var(--danger);
    }

    .fp-note.is-file {
      padding: 0;
      color: var(--text-muted);
    }

    /* ===== Watchlist Accordion ===== */
    .fp-watch-form {
      display: flex;
      gap: 6px;
    }

    .fp-input {
      flex: 1 1 auto;
      min-width: 0;
      height: 30px;
      padding: 0 9px;
      border-radius: 7px;
      border: 1px solid var(--border-default);
      background: var(--bg-well);
      color: var(--text-primary);
      font-size: 11.5px;
    }

    .fp-input::placeholder {
      color: var(--text-faint);
    }

    .fp-watch-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .fp-watch-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 9px;
      border-radius: 8px;
      background: var(--bg-well);
      border: 1px solid var(--border-subtle);
    }

    .fp-watch-item.is-paused {
      opacity: 0.62;
    }

    .fp-watch-main {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1 1 auto;
    }

    .fp-switch {
      position: relative;
      width: 28px;
      height: 16px;
      flex: 0 0 28px;
      cursor: pointer;
    }

    .fp-switch input {
      position: absolute;
      inset: 0;
      opacity: 0;
      margin: 0;
      cursor: pointer;
    }

    .fp-switch-track {
      position: absolute;
      inset: 0;
      border-radius: 99px;
      background: var(--border-strong);
      transition: background-color 140ms ease;
    }

    .fp-switch-track::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: #ffffff;
      transition: transform 140ms ease;
    }

    .fp-switch input:checked + .fp-switch-track {
      background: var(--accent);
    }

    .fp-switch input:checked + .fp-switch-track::after {
      transform: translateX(12px);
    }

    .fp-watch-copy {
      min-width: 0;
      flex: 1 1 auto;
    }

    .fp-watch-name {
      display: block;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-watch-meta {
      margin-top: 2px;
      display: flex;
      align-items: center;
      gap: 5px;
      font-size: 10.5px;
      color: var(--text-muted);
    }

    .fp-chip {
      padding: 0.5px 5px;
      border-radius: 4px;
      background: var(--bg-card);
      color: var(--text-secondary);
      font-size: 10px;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* ===== Directory & Local Verification Well ===== */
    .fp-dir-well {
      padding: 9px 10px;
      border-radius: 9px;
      background: var(--bg-well);
      border: 1px solid var(--border-subtle);
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .fp-dir-line {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
    }

    .fp-dir-key {
      color: var(--text-secondary);
      white-space: nowrap;
    }

    .fp-dir-val {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      font-weight: 600;
      color: var(--text-primary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .fp-dir-progress {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding-top: 4px;
      border-top: 1px solid var(--border-subtle);
    }

    .fp-dir-progress-text {
      font-size: 11px;
      font-weight: 600;
      color: var(--accent);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-progress-track {
      height: 4px;
      border-radius: 99px;
      background: var(--bg-subtle);
      overflow: hidden;
    }

    .fp-progress-bar {
      display: block;
      height: 100%;
      border-radius: inherit;
      background: var(--accent);
      transition: width 180ms ease;
    }

    .fp-dir-actions {
      display: grid;
      grid-template-columns: 1.25fr 1fr;
      gap: 6px;
      padding-top: 2px;
    }

    .fp-dir-hint {
      font-size: 10.5px;
      color: var(--text-muted);
      line-height: 1.4;
    }

    /* ===== Activity List ===== */
    .fp-activity-list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 5px;
      max-height: 220px;
      overflow-y: auto;
    }

    .fp-activity-item {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      padding: 6px 8px;
      border-radius: 7px;
      background: var(--bg-well);
      font-size: 11px;
    }

    .fp-act-dot {
      width: 6px;
      height: 6px;
      margin-top: 5px;
      border-radius: 50%;
      flex: 0 0 6px;
      background: var(--info);
    }

    .fp-act-dot.is-success { background: var(--success); }
    .fp-act-dot.is-warning { background: var(--warning); }
    .fp-act-dot.is-error { background: var(--danger); }

    .fp-act-copy {
      flex: 1 1 auto;
      min-width: 0;
    }

    .fp-act-time {
      color: var(--text-muted);
      font-size: 10px;
      font-variant-numeric: tabular-nums;
      margin-right: 5px;
    }

    .fp-act-msg {
      color: var(--text-primary);
      word-break: break-word;
    }

    .fp-empty {
      padding: 14px 10px;
      text-align: center;
      color: var(--text-muted);
      font-size: 11.5px;
      border-radius: 8px;
      border: 1px dashed var(--border-default);
      background: var(--bg-well);
    }

    /* ===== Minimized Corner Pill ===== */
    .fp-pill {
      position: fixed;
      pointer-events: auto;
      height: 36px;
      padding: 0 8px 0 9px;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      border-radius: 999px;
      background: var(--bg-card);
      border: 1px solid var(--border-default);
      box-shadow: var(--shadow-float);
      cursor: grab;
      user-select: none;
      touch-action: none;
      max-width: calc(100vw - 24px);
    }

    .fp-pill:active {
      cursor: grabbing;
    }

    .fp-pill-name {
      font-size: 12px;
      font-weight: 700;
      color: var(--text-primary);
      white-space: nowrap;
    }

    .fp-pill-busy {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      font-weight: 650;
      color: var(--accent);
      white-space: nowrap;
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .fp-pill-expand {
      width: 24px;
      height: 24px;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: var(--btn-icon-bg);
      color: var(--text-secondary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }

    .fp-pill-expand:hover {
      background: var(--btn-icon-hover);
      color: var(--text-primary);
    }

    .fp-pill-expand svg {
      width: 13px;
      height: 13px;
      fill: none;
      stroke: currentColor;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
  `;

  function fpNormalizeTitle(value) {
    return String(value ?? "")
      .normalize("NFKC")
      .replace(/\s+/gu, " ")
      .trim()
      .toLocaleLowerCase("zh-Hans-CN");
  }

  function fpParseUncensored(title, comicName = "") {
    const normalized = fpNormalizeTitle(title);
    const prefix = fpNormalizeTitle(comicName);
    const chapterText = prefix && normalized.startsWith(prefix)
      ? normalized.slice(prefix.length).trim()
      : normalized;
    return Boolean(chapterText.match(FP_UNCENSORED_RE));
  }

  function fpRecordKey(record) {
    return String(record?.recordKey || `album:${record?.aid || ""}`);
  }

  function fpChapterKind(record) {
    const aid = String(record?.downloadAid || record?.aid || "");
    if (!/^\d+$/u.test(aid)) return null;
    const key = fpRecordKey(record);
    if (key === `album:${aid}`) return "album";
    return /^bundle:\d+:\d+$/u.test(key) && key.endsWith(`:${aid}`) ? "bundle" : null;
  }

  function fpSameAcrossCollections(first, second) {
    const kinds = [fpChapterKind(first), fpChapterKind(second)];
    if (!kinds.includes("album") || !kinds.includes("bundle")) return false;
    if (String(first?.downloadAid || first?.aid) !== String(second?.downloadAid || second?.aid)) {
      return false;
    }
    const c1 = fpNormalizeTitle(first?.comicName);
    const c2 = fpNormalizeTitle(second?.comicName);
    if (c1 && c2) return c1 === c2;
    return Boolean(first?.watchId && first.watchId === second?.watchId);
  }

  function fpSameVersionEquivalent(first, second) {
    if (!first || !second) return false;
    if (fpRecordKey(first) === fpRecordKey(second)) return true;
    if (!fpSameAcrossCollections(first, second)) {
      if (fpChapterKind(first) !== "bundle" || fpChapterKind(second) !== "bundle") return false;
      if (String(first.downloadAid || first.aid) !== String(second.downloadAid || second.aid)) {
        return false;
      }
      const c1 = fpNormalizeTitle(first.comicName);
      const c2 = fpNormalizeTitle(second.comicName);
      const sameComic = c1 && c2 ? c1 === c2 : Boolean(first.watchId && first.watchId === second.watchId);
      if (!sameComic) return false;
    }
    return fpParseUncensored(first.title, first.comicName) === fpParseUncensored(second.title, second.comicName);
  }

  function fpMergeEquivalent(first, second) {
    const bundle = fpChapterKind(first) === "bundle" ? first : second;
    const p1 = FP_STATUS_PRIORITY[first.status] || 0;
    const p2 = FP_STATUS_PRIORITY[second.status] || 0;
    const checked = [first, second].filter((item) => item.localCheckedAt);
    const found = checked.find((item) => item.localFilePresent);
    const u1 = fpParseUncensored(first.title, first.comicName);
    const u2 = fpParseUncensored(second.title, second.comicName);
    const upgraded = u1 === u2 ? null : u1 ? first : second;
    const preferred = upgraded || found || (checked.length === 2 ? bundle : checked[0]) ||
      (p1 > p2 ? first : p2 > p1 ? second : bundle);
    const identity = upgraded || bundle;
    return {
      ...first,
      ...second,
      ...identity,
      status: preferred.status,
      selected: ["downloaded", "ignored"].includes(preferred.status) ? false : Boolean(preferred.selected),
      detectedAt: preferred.detectedAt || bundle.detectedAt || first.detectedAt,
      error: preferred.status === "downloaded" ? null : preferred.error || null,
      filePath: preferred.filePath || null,
      replacement: preferred.replacement || null
    };
  }

  function fpReconcileUpdates(records = []) {
    const result = [];
    const bucketsByAid = new Map();
    for (const record of records) {
      const aid = String(record?.downloadAid || record?.aid || "");
      const bucket = aid ? bucketsByAid.get(aid) : null;
      let matchIndex = -1;
      if (bucket) {
        for (const idx of bucket) {
          if (fpSameAcrossCollections(result[idx], record)) {
            matchIndex = idx;
            break;
          }
        }
      }
      if (matchIndex === -1) {
        const nextIdx = result.length;
        result.push({ ...record });
        if (aid) {
          if (!bucket) bucketsByAid.set(aid, [nextIdx]);
          else bucket.push(nextIdx);
        }
      } else {
        result[matchIndex] = fpMergeEquivalent(result[matchIndex], record);
      }
    }
    return result;
  }

  function fpCompactChapter(value) {
    return value
      .replace(/\s*([-–—~至])\s*/gu, "$1")
      .replace(/^(全|第)\s+/u, "$1")
      .replace(/\s+(?=[話话回章卷巻]$)/u, "")
      .trim();
  }

  function fpFormatBaseline(watch = {}) {
    const aid = String(watch.baselineAid ?? "").trim() || "未知";
    if (watch.baselineKind === "global") return `aid ${aid}`;
    if (watch.isCollection && Array.isArray(watch.collectionBaselineChapterIds)) {
      return `已记录 ${watch.collectionBaselineChapterIds.length} 話`;
    }
    const title = String(watch.baselineTitle ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
    const prefix = String(watch.prefix || watch.titlePrefix || "").normalize("NFKC").replace(/\s+/gu, " ").trim();
    if (prefix && title.startsWith(prefix)) {
      let rem = title.slice(prefix.length).replace(/^[\s\-/_:：#]+/u, "").trim();
      const wrapped = rem.match(/^[\[(（](.*)[\])）]$/u);
      if (wrapped) rem = wrapped[1].trim();
      const remMatch = rem.match(FP_CHAPTER_REMAINDER_RE);
      if (remMatch) return fpCompactChapter(remMatch[1]);
    }
    const suffixMatch = title.match(FP_CHAPTER_SUFFIX_RE);
    return suffixMatch ? fpCompactChapter(suffixMatch[1]) : `aid ${aid}`;
  }

  function fpNormalizeState(raw = {}) {
    return {
      version: 1,
      watches: Array.isArray(raw?.watches) ? raw.watches : [],
      updates: Array.isArray(raw?.updates) ? raw.updates : [],
      quickDownloads: Array.isArray(raw?.quickDownloads) ? raw.quickDownloads : [],
      activity: Array.isArray(raw?.activity) ? raw.activity : [],
      lastScanAt: raw?.lastScanAt || null
    };
  }

  function fpNormalizeUi(raw = {}) {
    const sections = Array.isArray(raw?.openSections)
      ? raw.openSections.filter((name) => ["updates", "watches", "dirs", "activity"].includes(name))
      : DEFAULT_FLOATING_UI.openSections;
    return {
      x: Number.isFinite(raw?.x) ? raw.x : null,
      y: Number.isFinite(raw?.y) ? raw.y : DEFAULT_FLOATING_UI.y,
      anchorRight: Number.isFinite(raw?.anchorRight) ? raw.anchorRight : DEFAULT_FLOATING_UI.anchorRight,
      minimized: Boolean(raw?.minimized),
      openSections: sections,
      themeMode: ["auto", "dark", "light"].includes(raw?.themeMode) ? raw.themeMode : "auto"
    };
  }

  function fpFormatDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : FP_DATE_FMT.format(date);
  }

  function fpFormatTime(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : FP_TIME_FMT.format(date);
  }

  function fpStatusLabel(status) {
    return {
      pending: "待处理",
      downloading: "下载中",
      downloaded: "已下载",
      ignored: "已忽略",
      failed: "失败"
    }[status] || status;
  }

  function fpEl(tag, className = "", text = null) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== null) node.textContent = String(text);
    return node;
  }

  function fpIcon(kind) {
    if (kind === "logo") {
      // 使用内联 SVG 矢量微标，无需在 manifest.json 暴露 web_accessible_resources。
      const svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
      svg.append(
        svgEl("rect", { x: "1", y: "1", width: "22", height: "22", rx: "6", fill: "#0ea5e9" }),
        svgEl("rect", { x: "5", y: "7.5", width: "14", height: "10", rx: "2.2", fill: "#ffffff" }),
        svgEl("path", { d: "M9 7.5 10.2 5.8h3.6L15 7.5", fill: "#ffffff" }),
        svgEl("circle", { cx: "12", cy: "12.5", r: "2.7", fill: "#0ea5e9" }),
        svgEl("circle", { cx: "16.4", cy: "9.8", r: "0.9", fill: "#0ea5e9" })
      );
      return svg;
    }
    if (kind === "grip") {
      const svg = svgEl("svg", { viewBox: "0 0 10 16", "aria-hidden": "true" });
      for (const cy of [3, 8, 13]) {
        svg.append(
          svgEl("circle", { cx: "3", cy: String(cy), r: "1.1" }),
          svgEl("circle", { cx: "7.2", cy: String(cy), r: "1.1" })
        );
      }
      return svg;
    }
    const svg = svgEl("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
    if (kind === "sidepanel") {
      svg.append(
        svgEl("rect", { x: "3", y: "4", width: "18", height: "16", rx: "2" }),
        svgEl("line", { x1: "15", y1: "4", x2: "15", y2: "20" })
      );
    } else if (kind === "minimize") {
      svg.append(svgEl("line", { x1: "5", y1: "12", x2: "19", y2: "12" }));
    } else if (kind === "expand") {
      svg.append(
        svgEl("polyline", { points: "15 3 21 3 21 9" }),
        svgEl("polyline", { points: "9 21 3 21 3 15" }),
        svgEl("line", { x1: "21", y1: "3", x2: "14", y2: "10" }),
        svgEl("line", { x1: "3", y1: "21", x2: "10", y2: "14" })
      );
    } else if (kind === "download") {
      svg.append(
        svgEl("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }),
        svgEl("polyline", { points: "7 10 12 15 17 10" }),
        svgEl("line", { x1: "12", y1: "15", x2: "12", y2: "3" })
      );
    } else if (kind === "retry") {
      svg.append(
        svgEl("path", { d: "M3 12a9 9 0 1 0 3-6.7L3 8" }),
        svgEl("polyline", { points: "3 3 3 8 8 8" })
      );
    } else if (kind === "queue") {
      svg.append(
        svgEl("path", { d: "M4 6h16v12H4z" }),
        svgEl("path", { d: "M4 10h5l2 2h2l2-2h5" })
      );
    } else if (kind === "watch") {
      svg.append(
        svgEl("path", { d: "M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z" })
      );
    } else if (kind === "folder") {
      svg.append(
        svgEl("path", { d: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" })
      );
    } else if (kind === "activity") {
      svg.append(svgEl("polyline", { points: "3 12 7 12 10 5 14 19 17 12 21 12" }));
    } else if (kind === "trash") {
      svg.append(
        svgEl("polyline", { points: "3 6 5 6 21 6" }),
        svgEl("path", { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" }),
        svgEl("path", { d: "M10 11v6M14 11v6" })
      );
    }
    return svg;
  }

  function fpAppendHighlightedTitle(target, title) {
    for (const part of splitTitleTags(title)) {
      if (!part.kind) {
        target.append(document.createTextNode(part.text));
        continue;
      }
      const token = fpEl("span", `fp-token is-${part.kind}`, part.text);
      target.append(token);
    }
  }

  function fpWithStateLock(operation) {
    if (globalThis.navigator?.locks?.request) {
      return navigator.locks.request(STATE_LOCK, operation);
    }
    return operation();
  }

  function fpAddActivity(state, level, message) {
    state.activity.unshift({
      id: typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `fp-${Date.now()}-${Math.random()}`,
      level,
      message,
      createdAt: new Date().toISOString()
    });
    state.activity = state.activity.slice(0, 100);
  }

  /**
   * 复用与 storage.js 一致的 wnacg-state-write 锁对 wnacgStateV1 做局部原子更新，
   * 防止浮窗与后台/侧栏并发写入时互相覆盖终态进度。
   */
  async function fpMutateAppState(mutator) {
    return fpWithStateLock(async () => {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const latest = fpNormalizeState(stored?.[STORAGE_KEY]);
      await mutator(latest);
      latest.version = 1;
      latest.activity = latest.activity.slice(0, 100);
      await chrome.storage.local.set({ [STORAGE_KEY]: latest });
      return latest;
    });
  }

  /**
   * 借助真实用户点击手势通知后台同步调用 chrome.sidePanel.open() 展开原生侧栏；
   * 若展开失败，给出非阻塞指引而不静默失败。
   */
  async function fpOpenSidePanel(intent = "manage") {
    try {
      const response = await chrome.runtime.sendMessage({
        type: OPEN_SIDE_PANEL,
        intent,
        prefix: ""
      });
      if (!response?.ok) {
        throw new Error(response?.error || response?.message || "无法自动展开侧栏。");
      }
    } catch {
      showToast("无法自动展开侧栏，请点击浏览器右上角扩展图标打开", "error");
    }
  }

  function mountFloatingPanel() {
    if (!document.body || document.getElementById(FLOATING_ROOT_ID)) return;
    if (!globalThis.chrome?.storage?.local) return;

    const host = document.createElement("div");
    host.id = FLOATING_ROOT_ID;
    document.body.append(host);

    const shadow = host.attachShadow({ mode: "open" });
    const styleEl = document.createElement("style");
    styleEl.textContent = FLOATING_STYLES;
    const root = fpEl("div", "fp-root");
    shadow.append(styleEl, root);

    let appState = fpNormalizeState();
    let dirSummary = null;
    let sessionStatus = null;
    let sessionSummaryRevision = 0;
    let pendingTask = "";
    let uiState = fpNormalizeUi();
    const expandedGroups = new Set();
    let currentGroups = new Map();
    let confirmIgnorePending = false;
    let confirmIgnoreTimer = null;
    let pendingDeleteWatchId = null;
    let pendingDeleteTimer = null;
    let watchPrefixDraft = "";
    let activeCardEl = null;
    let activePillEl = null;

    function getNativeState() {
      return dirSummary?.native || sessionStatus?.native || null;
    }

    function isNativeReady() {
      const native = getNativeState();
      return Boolean(native?.connected && native?.mounted);
    }

    function isNativeUnmounted() {
      const native = getNativeState();
      return Boolean(native?.connected && !native?.mounted);
    }

    function nativeLeafName(native) {
      const raw = String(native?.saveDir || native?.libraryDir || "").replace(/\/+$/u, "");
      return raw ? raw.split("/").at(-1) : "本地目录";
    }

    function canScanInBackground() {
      if (isNativeReady()) return true;
      return Boolean(sessionStatus?.sessionIndexReady && appState.watches.every((watch) =>
        !watch.enabled || sessionStatus.sessionCoveredPrefixes?.includes(String(watch.prefix).trim())
      ));
    }

    function isTaskBusy() {
      return Boolean(dirSummary?.busy || pendingTask);
    }

    async function submitBackgroundTask(message, label, onSuccess) {
      if (isTaskBusy()) return;
      pendingTask = label;
      render();
      try {
        const result = await chrome.runtime.sendMessage(message);
        if (result?.state === "scan_busy") showToast("已有任务进行中，请稍后重试。", "info");
        else if (!result?.ok) showToast(result?.message || "操作失败，请重试。", "error");
        else onSuccess(result);
      } catch {
        showToast("后台操作已中断，请核对进度后重试。", "error");
        void syncSessionStatus();
      } finally {
        pendingTask = "";
        render();
      }
    }

    function downloadBatch(records, mode) {
      // 投影键可能指向仍为待处理的合集条目，重试时只提交确实失败的同版本原记录键。
      const recordKeys = records.map((record) => {
        if (mode === "selected") return fpRecordKey(record);
        const failed = appState.updates.find((item) => item.status === "failed" && fpSameVersionEquivalent(item, record));
        return failed ? fpRecordKey(failed) : null;
      }).filter(Boolean);
      if (!recordKeys.length) return;
      void submitBackgroundTask({ type: FLOATING_BATCH_DOWNLOAD, recordKeys, mode }, "正在准备下载…", (result) => {
        let message = `下载完成：成功 ${result.succeeded} 项，失败 ${result.failed} 项`;
        if (result.skipped) message += `，跳过 ${result.skipped} 项`;
        message += "。";
        if (result.hasReplacementNotice) {
          message += result.backend === "native"
            ? "部分旧版 ZIP 因核验未通过已保守保留，请查看活动记录。"
            : "已保存至 Chrome 默认下载目录，未自动删除旧版 ZIP。";
        }
        showToast(message, result.failed ? "error" : "success");
      });
    }

    async function checkInBackground() {
      pendingTask = "正在检查更新…";
      render();
      try {
        const result = await chrome.runtime.sendMessage({ type: BACKGROUND_SCAN });
        if (result?.state === "native_unmounted") {
          showToast(result?.message || "外置盘未挂载，请先连接目标磁盘。", "error");
          void syncSessionStatus();
        } else if (result?.state === "session_index_uncovered") {
          showToast(REFRESH_COVERAGE_HINT, "info");
          void syncSessionStatus();
        } else if (result?.state === "session_index_missing") {
          sessionSummaryRevision += 1;
          sessionStatus = { sessionIndexReady: false, sessionIndexError: "本地 ZIP 索引已失效，点 Check 在侧栏刷新。" };
          showToast("本地 ZIP 索引已失效。再次点击 Check，在侧栏读取漫画库后继续。", "info");
        } else if (result?.state === "scan_busy") {
          showToast("检查正在进行中。", "info");
        } else if (!result?.ok) {
          showToast(result?.message || "后台检查失败，请重试。", "error");
        } else {
          const message = result.totalAdded ? `检查完成：发现 ${result.totalAdded} 条更新` : "已是最新";
          const warning = result.incomplete || result.collectionErrors;
          showToast(warning ? `检查完成，发现 ${result.totalAdded} 条更新，部分关注未查完。` : message, warning ? "info" : "success");
        }
      } catch {
        showToast("后台检查已中断，请重试。", "error");
        // Worker 中断不会运行 finally。重新查询可清理已无持锁者的忙碌状态。
        void syncSessionStatus();
      } finally {
        pendingTask = "";
        render();
      }
    }

    async function syncSessionStatus() {
      const revision = sessionSummaryRevision;
      try {
        const status = await chrome.runtime.sendMessage({ type: GET_SESSION_SCAN_STATUS });
        if (revision === sessionSummaryRevision) {
          sessionStatus = status?.ok ? status : { sessionIndexReady: false };
        }
      } catch {
        if (revision === sessionSummaryRevision) sessionStatus = { sessionIndexReady: false };
      }
      render();
    }

    function saveUiState() {
      void chrome.storage.local.set({ [FLOATING_UI_KEY]: { ...uiState } }).catch(() => {});
    }

    function applyThemeAttr() {
      if (uiState.themeMode === "dark" || uiState.themeMode === "light") {
        root.dataset.theme = uiState.themeMode;
      } else {
        delete root.dataset.theme;
      }
    }

    function applyPosition(boxEl) {
      if (!boxEl) return;
      const vw = Math.max(320, window.innerWidth || 1280);
      const vh = Math.max(320, window.innerHeight || 800);
      const rect = boxEl.getBoundingClientRect();
      const width = rect.width || (uiState.minimized ? 178 : Math.min(346, vw - 24));
      const height = rect.height || (uiState.minimized ? 36 : 320);

      let left;
      if (Number.isFinite(uiState.x)) {
        left = uiState.x;
      } else {
        left = vw - width - (uiState.anchorRight || 18);
      }
      let top = Number.isFinite(uiState.y) ? uiState.y : 76;

      // 始终钳制在视口安全区内（四边留 12px），避免拖拽或缩窗导致浮窗丢失。
      left = Math.max(12, Math.min(Math.round(left), Math.max(12, Math.round(vw - width - 12))));
      top = Math.max(12, Math.min(Math.round(top), Math.max(12, Math.round(vh - height - 12))));

      boxEl.style.left = `${left}px`;
      boxEl.style.top = `${top}px`;
      boxEl.style.right = "auto";
      boxEl.style.bottom = "auto";
    }

    function bindDrag(handleEl, targetEl, { onClickWithoutDrag = null } = {}) {
      let dragging = false;
      let moved = false;
      let pointerId = null;
      let startX = 0;
      let startY = 0;
      let originLeft = 0;
      let originTop = 0;

      handleEl.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        if (event.target.closest?.("button, input, a, label")) return;
        const rect = targetEl.getBoundingClientRect();
        dragging = true;
        moved = false;
        pointerId = event.pointerId;
        startX = event.clientX;
        startY = event.clientY;
        originLeft = rect.left;
        originTop = rect.top;
        targetEl.classList.add("is-dragging");
        handleEl.setPointerCapture?.(pointerId);
      });

      handleEl.addEventListener("pointermove", (event) => {
        if (!dragging || event.pointerId !== pointerId) return;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
        if (!moved) return;
        uiState.x = originLeft + dx;
        uiState.y = originTop + dy;
        applyPosition(targetEl);
      });

      const endDrag = (event) => {
        if (!dragging || event.pointerId !== pointerId) return;
        dragging = false;
        targetEl.classList.remove("is-dragging");
        handleEl.releasePointerCapture?.(pointerId);
        if (moved) {
          const rect = targetEl.getBoundingClientRect();
          uiState.x = Math.round(rect.left);
          uiState.y = Math.round(rect.top);
          uiState.anchorRight = Math.max(12, Math.round((window.innerWidth || 1280) - rect.right));
          saveUiState();
        } else if (typeof onClickWithoutDrag === "function") {
          onClickWithoutDrag();
        }
      };

      handleEl.addEventListener("pointerup", endDrag);
      handleEl.addEventListener("pointercancel", endDrag);
    }

    function toggleSection(name) {
      const openSet = new Set(uiState.openSections);
      if (openSet.has(name)) openSet.delete(name);
      else openSet.add(name);
      uiState.openSections = [...openSet];
      saveUiState();
      render();
    }

    function getVisibleUpdates() {
      return fpReconcileUpdates(appState.updates);
    }

    function getActionableUpdates(visible) {
      return visible.filter((item) => item.status === "pending" || item.status === "failed");
    }

    function buildGroups(visible) {
      const sorted = [...visible].sort((a, b) =>
        String(b.detectedAt || "").localeCompare(String(a.detectedAt || ""))
      );
      const map = new Map();
      for (const item of sorted) {
        const key = item.comicName || "未分类";
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
      }
      return map;
    }

    function renderUpdateRow(record) {
      const row = fpEl("article", `fp-row is-${record.status}`);
      const selectable = record.status === "pending" || record.status === "failed";
      const checkWrap = fpEl("label", "fp-row-check");
      const checkbox = fpEl("input", "fp-checkbox");
      checkbox.type = "checkbox";
      checkbox.checked = Boolean(record.selected);
      checkbox.disabled = !selectable || isTaskBusy();
      checkbox.setAttribute("aria-label", `选择${record.title}`);
      checkbox.addEventListener("change", () => {
        const nextChecked = checkbox.checked;
        const targetKey = fpRecordKey(record);
        void fpMutateAppState((latest) => {
          const anchor = latest.updates.find((item) => fpRecordKey(item) === targetKey);
          if (!anchor) return;
          for (const item of latest.updates) {
            if (!fpSameVersionEquivalent(item, anchor)) continue;
            if (item.status === "pending" || item.status === "failed") {
              item.selected = nextChecked;
            }
          }
        }).then((nextState) => {
          appState = nextState;
          render();
        });
      });
      checkWrap.append(checkbox);

      const body = fpEl("div", "fp-row-body");
      const top = fpEl("div", "fp-row-top");
      const link = fpEl("a", "fp-row-link");
      link.href = record.sourceUrl || `https://www.wnacg.com/photos-index-aid-${record.aid}.html`;
      link.target = "_blank";
      link.rel = "noreferrer";
      fpAppendHighlightedTitle(link, record.title);
      top.append(link, fpEl("span", `fp-status-pill is-${record.status}`, fpStatusLabel(record.status)));

      const meta = fpEl("div", "fp-row-meta", `#${record.aid} · ${fpFormatDate(record.detectedAt)}`);
      body.append(top, meta);

      if (record.replacement && record.status !== "downloaded") {
        const replaceText = isNativeReady()
          ? `↻ 本地助手写入新版后将安全替换旧版：${record.replacement.relativePath}`
          : `↻ 已有旧版，浮窗下载保留旧 ZIP：${record.replacement.relativePath}`;
        body.append(fpEl("div", "fp-note is-replace", replaceText));
      }
      if (record.error) {
        body.append(fpEl("div", "fp-note is-error", `! ${record.error}`));
      }
      if (record.replacementCleanupError) {
        body.append(fpEl("div", "fp-note is-error", `! ${record.replacementCleanupError}`));
      }
      if (record.filePath) {
        body.append(fpEl("div", "fp-note is-file", record.filePath));
      }

      row.append(checkWrap, body);
      return row;
    }

    function buildUpdatesPanel(visible, actionable, selected, failed) {
      const panel = fpEl("div", "fp-acc-panel");
      const isBusy = isTaskBusy();

      // 顶部双行粘性操作栏（与 app.html 统一：主按钮置顶）
      const dock = fpEl("div", "fp-updates-dock");
      const row1 = fpEl("div", "fp-dock-row1");
      const summary = fpEl("div", "fp-dock-summary");
      const counts = fpEl("div", "fp-dock-counts");
      counts.append(document.createTextNode(`${actionable.length} 待处理`));
      if (failed.length > 0) {
        counts.append(document.createTextNode(" · "), fpEl("span", "is-danger", `${failed.length} 失败`));
      } else {
        counts.append(document.createTextNode(" · 0 失败"));
      }
      const native = getNativeState();
      const targetDirEl = fpEl("div", "fp-dock-dir");
      if (isNativeReady()) {
        const label = `本地助手 · ${nativeLeafName(native)}`;
        targetDirEl.title = native.saveDir || native.libraryDir || label;
        targetDirEl.append(fpEl("span", "fp-dock-dir-dot is-online"), document.createTextNode(label));
      } else if (isNativeUnmounted()) {
        targetDirEl.title = native.error || "外置盘未挂载，请先连接目标磁盘。";
        targetDirEl.append(fpEl("span", "fp-dock-dir-dot is-error"), document.createTextNode("外置盘未挂载"));
      } else {
        targetDirEl.textContent = "Chrome 默认下载目录";
      }
      summary.append(counts, targetDirEl);

      const dlBtn = fpEl("button", "fp-btn fp-btn-accent");
      dlBtn.type = "button";
      dlBtn.disabled = selected.length === 0 || isBusy;
      dlBtn.append(
        fpIcon("download"),
        fpEl("span", "", selected.length > 0 ? `下载选中项 (${selected.length})` : "下载选中项")
      );
      dlBtn.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        downloadBatch(selected, "selected");
      });
      row1.append(summary, dlBtn);

      const row2 = fpEl("div", "fp-dock-row2");
      const selWrap = fpEl("div", "fp-select-wrap");
      const allLabel = fpEl("label", "fp-check-label");
      const allBox = fpEl("input", "fp-checkbox");
      allBox.type = "checkbox";
      allBox.disabled = actionable.length === 0 || isBusy;
      allBox.checked = actionable.length > 0 && selected.length === actionable.length;
      allBox.indeterminate = selected.length > 0 && selected.length < actionable.length;
      allBox.addEventListener("change", () => {
        const checked = allBox.checked;
        void fpMutateAppState((latest) => {
          const latestActionable = fpReconcileUpdates(latest.updates).filter(
            (item) => item.status === "pending" || item.status === "failed"
          );
          for (const item of latest.updates) {
            if (item.status !== "pending" && item.status !== "failed") continue;
            if (latestActionable.some((target) => fpSameVersionEquivalent(item, target))) {
              item.selected = checked;
            }
          }
        }).then((nextState) => {
          appState = nextState;
          render();
        });
      });
      allLabel.append(allBox, fpEl("span", "", "全选"));
      selWrap.append(
        allLabel,
        fpEl("span", "fp-sel-count", actionable.length > 0 ? `已选 ${selected.length} / ${actionable.length}` : "已选 0 项")
      );

      const batchBtns = fpEl("div", "fp-batch-btns");
      const retryBtn = fpEl("button", `fp-btn ${failed.length > 0 ? "fp-btn-danger-soft" : "fp-btn-ghost"}`);
      retryBtn.type = "button";
      retryBtn.disabled = failed.length === 0 || isBusy;
      retryBtn.append(fpIcon("retry"), fpEl("span", "", failed.length > 0 ? `重试 ${failed.length}` : "重试"));
      retryBtn.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        downloadBatch(failed, "retry");
      });

      const ignoreBtn = fpEl("button", `fp-btn ${confirmIgnorePending ? "fp-btn-danger-soft" : "fp-btn-ghost"}`);
      ignoreBtn.type = "button";
      ignoreBtn.disabled = selected.length === 0 || isBusy;
      ignoreBtn.textContent = confirmIgnorePending ? `确认忽略 (${selected.length})` : "忽略";
      ignoreBtn.addEventListener("click", () => {
        if (!confirmIgnorePending) {
          confirmIgnorePending = true;
          clearTimeout(confirmIgnoreTimer);
          confirmIgnoreTimer = setTimeout(() => {
            confirmIgnorePending = false;
            render();
          }, 4000);
          render();
          return;
        }
        confirmIgnorePending = false;
        clearTimeout(confirmIgnoreTimer);
        const targets = selected;
        const ignoredAt = new Date().toISOString();
        void fpMutateAppState((latest) => {
          const ignoredKeys = new Set();
          let groupsIgnored = 0;
          for (const target of targets) {
            let matched = false;
            for (const item of latest.updates) {
              if (!fpSameVersionEquivalent(item, target)) continue;
              if (item.status !== "pending" && item.status !== "failed") continue;
              ignoredKeys.add(fpRecordKey(item));
              matched = true;
            }
            if (matched) groupsIgnored += 1;
          }
          if (ignoredKeys.size === 0) return;
          latest.updates = latest.updates.map((item) =>
            ignoredKeys.has(fpRecordKey(item)) && (item.status === "pending" || item.status === "failed")
              ? { ...item, status: "ignored", selected: false, ignoredAt, error: null }
              : item
          );
          fpAddActivity(latest, "info", `已在浮窗忽略 ${groupsIgnored} 个章节。`);
        }).then((nextState) => {
          appState = nextState;
          render();
        });
      });

      batchBtns.append(retryBtn, ignoreBtn);
      row2.append(selWrap, batchBtns);
      dock.append(row1, row2);
      if (dirSummary?.busy && dirSummary.backgroundScan?.kind === "download") {
        dock.append(buildTaskProgress());
      }
      panel.append(dock);

      const groups = buildGroups(visible);
      currentGroups = groups;
      if (groups.size === 0) {
        panel.append(
          fpEl(
            "div",
            "fp-empty",
            appState.watches.length > 0
              ? "全部关注漫画均为最新，可在下方「目录与本地核验」发起检查更新。"
              : "尚未添加关注漫画，展开下方「关注漫画」输入标题前缀即可开始。"
          )
        );
        return panel;
      }

      for (const name of [...expandedGroups]) {
        if (!groups.has(name)) expandedGroups.delete(name);
      }

      const groupList = fpEl("div", "fp-groups");
      for (const [comicName, records] of groups) {
        const isOpen = expandedGroups.has(comicName);
        const groupEl = fpEl("section", `fp-group${isOpen ? " is-open" : ""}`);
        const toggle = fpEl("button", "fp-group-toggle");
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", String(isOpen));
        const caret = fpEl("span", "fp-group-caret", isOpen ? "▾" : "▸");
        const nameEl = fpEl("span", "fp-group-name", comicName);
        nameEl.title = comicName;
        toggle.append(caret, nameEl);
        if (records.some((r) => ["pending", "failed", "downloading"].includes(r.status))) {
          toggle.append(fpEl("span", "fp-group-tag", "有更新"));
        }
        toggle.append(fpEl("span", "fp-group-count", `${records.length} 项`));

        const rowsWrap = fpEl("div", "fp-group-rows");
        rowsWrap.hidden = !isOpen;
        rowsWrap.dataset.rendered = String(isOpen);
        if (isOpen) {
          for (const rec of records) rowsWrap.append(renderUpdateRow(rec));
        }

        toggle.addEventListener("click", () => {
          const nextOpen = !expandedGroups.has(comicName);
          if (nextOpen) {
            expandedGroups.add(comicName);
            if (rowsWrap.dataset.rendered !== "true") {
              const list = currentGroups.get(comicName) || [];
              rowsWrap.replaceChildren(...list.map(renderUpdateRow));
              rowsWrap.dataset.rendered = "true";
            }
          } else {
            expandedGroups.delete(comicName);
          }
          groupEl.classList.toggle("is-open", nextOpen);
          toggle.setAttribute("aria-expanded", String(nextOpen));
          caret.textContent = nextOpen ? "▾" : "▸";
          rowsWrap.hidden = !nextOpen;
        });

        groupEl.append(toggle, rowsWrap);
        groupList.append(groupEl);
      }
      panel.append(groupList);
      return panel;
    }

    function buildWatchesPanel() {
      const panel = fpEl("div", "fp-acc-panel");
      const form = fpEl("form", "fp-watch-form");
      const input = fpEl("input", "fp-input");
      input.type = "text";
      input.maxLength = 180;
      input.placeholder = "输入完整漫画名前缀…";
      input.value = watchPrefixDraft;
      input.disabled = isTaskBusy();
      input.addEventListener("input", () => {
        watchPrefixDraft = input.value;
      });
      const submit = fpEl("button", "fp-btn fp-btn-accent", "+ 添加关注");
      submit.type = "submit";
      submit.disabled = input.disabled;
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!event.isTrusted || isTaskBusy()) return;
        const prefix = input.value.trim();
        if (!prefix) {
          input.focus();
          return;
        }
        watchPrefixDraft = input.value;
        void submitBackgroundTask({ type: BACKGROUND_ADD_WATCH, prefix }, "正在建立关注基线…", (result) => {
          watchPrefixDraft = "";
          const coverage = !result.sessionIndexNeedsRefresh ? "" : sessionStatus?.sessionIndexReady
            ? "新关注尚未核盘，请先点击「侧栏刷新本地磁盘」。"
            : "新关注尚未核盘，点 Check 可在侧栏授权并建立索引。";
          showToast(`已添加关注“${prefix}”，加入 ${result.totalAdded} 个待下载章节。${coverage}`, "success");
        });
      });
      form.append(input, submit);
      panel.append(form);

      if (appState.watches.length === 0) {
        panel.append(fpEl("div", "fp-empty", "暂无关注漫画。输入完整漫画名前缀即可添加。"));
        return panel;
      }

      const list = fpEl("div", "fp-watch-list");
      for (const watch of appState.watches) {
        const item = fpEl("article", `fp-watch-item${watch.enabled ? "" : " is-paused"}`);
        const main = fpEl("div", "fp-watch-main");
        const sw = fpEl("label", "fp-switch");
        const box = fpEl("input");
        box.type = "checkbox";
        box.disabled = isTaskBusy();
        box.checked = Boolean(watch.enabled);
        box.setAttribute("aria-label", `${watch.enabled ? "停用" : "启用"}${watch.prefix}`);
        box.addEventListener("change", () => {
          const enabled = box.checked;
          void fpMutateAppState((latest) => {
            const target = latest.watches.find((w) => w.id === watch.id);
            if (!target) return;
            target.enabled = enabled;
            target.updatedAt = new Date().toISOString();
            fpAddActivity(latest, "info", `${enabled ? "已启用" : "已停用"}关注“${target.prefix}”。`);
          }).then((nextState) => {
            appState = nextState;
            render();
          });
        });
        sw.append(box, fpEl("span", "fp-switch-track"));

        const copy = fpEl("div", "fp-watch-copy");
        const title = fpEl("strong", "fp-watch-name", watch.prefix);
        title.title = watch.prefix;
        const meta = fpEl("div", "fp-watch-meta");
        const baselineText = fpFormatBaseline(watch);
        meta.append(
          fpEl("span", "fp-chip", baselineText.startsWith("已记录") ? baselineText : `基线 ${baselineText}`),
          fpEl("span", "", !watch.enabled ? "已停用" : watch.isCollection ? "合集复查" : "单话追踪")
        );
        copy.append(title, meta);
        main.append(sw, copy);

        const isConfirming = pendingDeleteWatchId === watch.id;
        const delBtn = fpEl("button", isConfirming ? "fp-btn fp-btn-danger-soft" : "fp-icon-btn");
        delBtn.type = "button";
        delBtn.disabled = isTaskBusy();
        delBtn.title = isConfirming ? "再次点击确认删除" : "删除关注项";
        delBtn.setAttribute("aria-label", delBtn.title);
        if (isConfirming) {
          delBtn.textContent = "确认删";
        } else {
          delBtn.append(fpIcon("trash"));
        }
        delBtn.addEventListener("click", () => {
          if (pendingDeleteWatchId !== watch.id) {
            pendingDeleteWatchId = watch.id;
            clearTimeout(pendingDeleteTimer);
            pendingDeleteTimer = setTimeout(() => {
              pendingDeleteWatchId = null;
              render();
            }, 4000);
            render();
            return;
          }
          pendingDeleteWatchId = null;
          clearTimeout(pendingDeleteTimer);
          void fpMutateAppState((latest) => {
            latest.watches = latest.watches.filter((w) => w.id !== watch.id);
            latest.updates = latest.updates.filter(
              (u) => u.watchId !== watch.id || !["pending", "failed"].includes(u.status)
            );
            fpAddActivity(latest, "info", `已在浮窗删除关注“${watch.prefix}”。`);
          }).then((nextState) => {
            appState = nextState;
            render();
          });
        });

        item.append(main, delBtn);
        list.append(item);
      }
      panel.append(list);
      return panel;
    }

    function buildTaskProgress() {
      const prog = fpEl("div", "fp-dir-progress");
      const cur = Number(dirSummary.progress?.current || 0);
      const tot = Number(dirSummary.progress?.total || 0);
      const pct = tot > 0 ? Math.max(0, Math.min(100, Math.round((cur / tot) * 100))) : 25;
      const label = dirSummary.progress?.label || dirSummary.busyText || "正在处理任务…";
      const track = fpEl("div", "fp-progress-track");
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", label);
      if (tot > 0) track.setAttribute("aria-valuenow", String(pct));
      const bar = fpEl("span", "fp-progress-bar");
      bar.style.width = `${pct}%`;
      track.append(bar);
      prog.append(fpEl("div", "fp-dir-progress-text", label), track);
      return prog;
    }

    function buildDirsPanel() {
      const panel = fpEl("div", "fp-acc-panel");
      const well = fpEl("div", "fp-dir-well");

      const native = getNativeState();
      const nativeReady = isNativeReady();
      const nativeUnmounted = isNativeUnmounted();
      const nativeLine = fpEl("div", "fp-dir-line");
      nativeLine.append(fpEl("span", "fp-dir-key", "本机写入助手"));
      const nativeVal = fpEl("span", "fp-dir-val");
      const nativePath = native?.saveDir || native?.libraryDir || "";
      nativeVal.title = native?.error || nativePath || "在侧栏点击「启用本地助手」开启";
      nativeVal.append(
        fpEl("span", `fp-dock-dir-dot ${nativeReady ? "is-online" : nativeUnmounted ? "is-warn" : native?.permitted ? "is-error" : ""}`),
        document.createTextNode(
          nativeReady
            ? `${nativeLeafName(native)} · 已挂载`
            : nativeUnmounted
              ? "外置盘未挂载"
              : native?.permitted
                ? "未连接（请安装）"
                : "未启用"
        )
      );
      nativeLine.append(nativeVal);

      const libPerm = dirSummary?.library?.permission || "missing";
      const libName = dirSummary?.library?.name || "未选择目录";
      const libZip = Number(dirSummary?.library?.archiveCount || 0);
      const libLine = fpEl("div", "fp-dir-line");
      libLine.append(fpEl("span", "fp-dir-key", "本地漫画库"));
      const libVal = fpEl("span", "fp-dir-val");
      libVal.append(
        fpEl("span", `fp-dock-dir-dot ${libPerm === "granted" ? "is-online" : libPerm === "prompt" ? "is-warn" : libPerm === "missing" ? "" : "is-error"}`),
        document.createTextNode(
          libPerm === "granted"
            ? `${libName} · ${libZip} ZIP`
            : libPerm === "prompt"
              ? `${libName} · 需授权`
              : "未授权"
        )
      );
      libLine.append(libVal);

      const savePerm = dirSummary?.save?.permission || "missing";
      const saveName = dirSummary?.save?.name || "未选择目录";
      const saveLine = fpEl("div", "fp-dir-line");
      saveLine.append(fpEl("span", "fp-dir-key", "侧栏保存目录"));
      const saveVal = fpEl("span", "fp-dir-val");
      saveVal.append(
        fpEl("span", `fp-dock-dir-dot ${savePerm === "granted" ? "is-online" : savePerm === "prompt" ? "is-warn" : savePerm === "missing" ? "" : "is-error"}`),
        document.createTextNode(
          savePerm === "granted"
            ? `${saveName} · 可写`
            : savePerm === "prompt"
              ? `${saveName} · 需授权`
              : "未授权"
        )
      );
      saveLine.append(saveVal);
      well.append(nativeLine, libLine, saveLine);

      if (dirSummary?.busy) well.append(buildTaskProgress());

      const actions = fpEl("div", "fp-dir-actions");
      const verifyBtn = fpEl("button", "fp-btn fp-btn-accent", "侧栏查重 / 授权目录");
      verifyBtn.type = "button";
      verifyBtn.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        void fpOpenSidePanel("verify-dirs");
      });
      const refreshBtn = fpEl("button", "fp-btn fp-btn-secondary", "侧栏刷新本地磁盘");
      refreshBtn.type = "button";
      refreshBtn.addEventListener("click", (event) => {
        if (event.isTrusted) void fpOpenSidePanel("refresh-index");
      });
      actions.append(verifyBtn, refreshBtn);

      well.append(
        actions,
        fpEl("div", "fp-dir-hint", nativeReady
          ? `本机写入助手已就绪（${nativePath}），Check 与批量下载直接落盘，无需打开侧栏。`
          : nativeUnmounted
            ? (native?.error || "外置盘未挂载，请先连接目标磁盘后再检查或下载。")
            : canScanInBackground()
              ? `本会话已就绪 · ${sessionStatus.sessionArchiveCount || 0} 个 ZIP，点 Check 直接后台查更。`
              : sessionStatus?.sessionIndexError || (sessionStatus?.sessionIndexReady
                ? REFRESH_COVERAGE_HINT
                : "本会话尚未建立 ZIP 索引，点 Check 在侧栏授权读取后自动检查。"))
      );
      panel.append(well);
      return panel;
    }

    function buildActivityPanel() {
      const panel = fpEl("div", "fp-acc-panel");
      const recent = appState.activity.slice(0, 20);
      if (recent.length === 0) {
        panel.append(fpEl("div", "fp-empty", "尚无活动记录。"));
        return panel;
      }
      const list = fpEl("ol", "fp-activity-list");
      for (const entry of recent) {
        const li = fpEl("li", "fp-activity-item");
        li.append(fpEl("span", `fp-act-dot is-${entry.level || "info"}`));
        const copy = fpEl("div", "fp-act-copy");
        copy.append(
          fpEl("span", "fp-act-time", fpFormatDate(entry.createdAt)),
          fpEl("span", "fp-act-msg", entry.message)
        );
        li.append(copy);
        list.append(li);
      }
      panel.append(list);
      return panel;
    }

    function buildAccordionSection(id, title, iconKind, badgeNode, extraRightNode, buildBody) {
      const isOpen = uiState.openSections.includes(id);
      const section = fpEl("section", `fp-section${isOpen ? " is-open" : ""}`);
      section.dataset.section = id;
      const trigger = fpEl("button", "fp-acc-trigger");
      trigger.type = "button";
      trigger.setAttribute("aria-expanded", String(isOpen));
      const left = fpEl("span", "fp-acc-left");
      left.append(
        fpEl("span", "fp-acc-caret", isOpen ? "▼" : "▸"),
        fpEl("span", "fp-acc-icon"),
        fpEl("span", "", title)
      );
      left.children[1].append(fpIcon(iconKind));
      const right = fpEl("span", "fp-acc-right");
      if (badgeNode) right.append(badgeNode);
      if (extraRightNode) right.append(extraRightNode);
      trigger.append(left, right);
      trigger.addEventListener("click", () => toggleSection(id));
      section.append(trigger);
      if (isOpen) {
        section.append(buildBody());
      }
      return section;
    }

    function render() {
      const isBusy = isTaskBusy();
      const progressLabel = dirSummary?.progress?.label || dirSummary?.busyText || pendingTask || "正在处理任务…";
      applyThemeAttr();
      const visible = getVisibleUpdates();
      const actionable = getActionableUpdates(visible);
      const selected = actionable.filter((item) => item.selected);
      const failed = visible.filter((item) => item.status === "failed");

      root.replaceChildren();
      activeCardEl = null;
      activePillEl = null;

      if (uiState.minimized) {
        const pill = fpEl("div", "fp-pill");
        pill.setAttribute("role", "region");
        pill.setAttribute("aria-label", "wnACG 更新助手最小化浮窗");
        const logo = fpEl("span", "fp-logo");
        logo.append(fpIcon("logo"));
        pill.append(logo);
        if (isBusy) {
          const busyText = fpEl("span", "fp-pill-busy");
          busyText.append(
            fpEl("span", "fp-sync-dot is-busy"),
            document.createTextNode(progressLabel)
          );
          pill.append(busyText);
        } else {
          pill.append(
            fpEl("span", "fp-pill-name", "wnACG"),
            fpEl("span", `fp-badge ${actionable.length > 0 ? "is-accent" : ""}`, `${actionable.length} 待处理`)
          );
          if (failed.length > 0) pill.append(fpEl("span", "fp-err-dot"));
        }
        const expandBtn = fpEl("button", "fp-pill-expand");
        expandBtn.type = "button";
        expandBtn.title = "展开 wnACG 浮窗";
        expandBtn.setAttribute("aria-label", "展开 wnACG 浮窗");
        expandBtn.append(fpIcon("expand"));
        expandBtn.addEventListener("click", () => {
          uiState.minimized = false;
          saveUiState();
          render();
        });
        pill.append(expandBtn);
        bindDrag(pill, pill, {
          onClickWithoutDrag: () => {
            uiState.minimized = false;
            saveUiState();
            render();
          }
        });
        root.append(pill);
        activePillEl = pill;
        applyPosition(pill);
        return;
      }

      const card = fpEl("aside", "fp-card");
      card.setAttribute("aria-label", "wnACG 更新助手浮窗");

      // Header（整条可拖拽 + 右上角 [Check]、[打开侧栏] 与 [最小化]）
      const header = fpEl("header", "fp-header");
      const brand = fpEl("div", "fp-brand");
      const grip = fpEl("span", "fp-grip");
      grip.append(fpIcon("grip"));
      const logo = fpEl("span", "fp-logo");
      logo.append(fpIcon("logo"));
      const copy = fpEl("div", "fp-brand-copy");
      copy.append(fpEl("div", "fp-title", "wnACG 更新助手"));
      const sub = fpEl("div", `fp-subtitle${isBusy ? " is-busy" : ""}`);
      const syncDot = fpEl(
        "span",
        `fp-sync-dot${isBusy ? " is-busy" : (isNativeReady() || (dirSummary?.save?.permission === "granted" && dirSummary?.library?.permission === "granted")) ? "" : " is-warn"}`
      );
      const syncTime = fpFormatTime(dirSummary?.updatedAt || appState.lastScanAt);
      const subText = isBusy
        ? progressLabel
        : syncTime
          ? `${syncTime} 已同步 · 拖拽移动`
          : "实时同步 · 拖拽移动";
      sub.append(syncDot, document.createTextNode(subText));
      copy.append(sub);
      brand.append(grip, logo, copy);

      const headerActions = fpEl("div", "fp-header-actions");
      // 顶部常驻 Check 按钮：仅响应真实用户点击（event.isTrusted）以保留 Chrome Side Panel 手势上下文，并阻断冒泡以免误触发拖拽。
      const checkBtn = fpEl("button", `fp-header-check${isBusy ? " is-busy" : ""}`);
      checkBtn.type = "button";
      checkBtn.disabled = isBusy || sessionStatus === null;
      checkBtn.title = isBusy ? "Checking..." : "检查更新";
      checkBtn.setAttribute("aria-label", "检查更新");
      checkBtn.setAttribute("aria-busy", String(isBusy));
      checkBtn.append(fpIcon("retry"), fpEl("span", "", "Check"));
      checkBtn.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
      });
      checkBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!event.isTrusted || isTaskBusy() || sessionStatus === null) return;
        if (isNativeUnmounted()) {
          showToast(getNativeState()?.error || "外置盘未挂载，请先连接目标磁盘。", "error");
          return;
        }
        if (canScanInBackground()) void checkInBackground();
        else if (sessionStatus.sessionIndexReady) showToast(REFRESH_COVERAGE_HINT, "info");
        // 只在缺少会话快照且未启用本机助手时，使用当前点击手势打开侧栏。
        else void fpOpenSidePanel("scan");
      });

      const sidePanelBtn = fpEl("button", "fp-icon-btn is-accent");
      sidePanelBtn.type = "button";
      sidePanelBtn.title = "打开侧栏";
      sidePanelBtn.setAttribute("aria-label", "打开侧栏");
      sidePanelBtn.append(fpIcon("sidepanel"));
      sidePanelBtn.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
      });
      sidePanelBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!event.isTrusted) return;
        void fpOpenSidePanel("manage");
      });

      const minBtn = fpEl("button", "fp-icon-btn");
      minBtn.type = "button";
      minBtn.title = "最小化为角落胶囊";
      minBtn.setAttribute("aria-label", "最小化为角落胶囊");
      minBtn.append(fpIcon("minimize"));
      minBtn.addEventListener("click", () => {
        uiState.minimized = true;
        saveUiState();
        render();
      });

      headerActions.append(checkBtn, sidePanelBtn, minBtn);
      header.append(brand, headerActions);
      bindDrag(header, card);

      const body = fpEl("div", "fp-body");
      const native = getNativeState();
      const nativeReady = isNativeReady();
      const nativeUnmounted = isNativeUnmounted();
      const dirsReady = nativeReady || (dirSummary?.library?.permission === "granted" && dirSummary?.save?.permission === "granted");
      const dirsBadgeText = nativeReady
        ? `本地助手 · ${nativeLeafName(native)}`
        : nativeUnmounted
          ? "外置盘未挂载"
          : dirsReady
            ? `${Number(dirSummary.library.archiveCount || 0)} ZIP`
            : "需授权";

      body.append(
        buildAccordionSection(
          "updates",
          "更新队列",
          "queue",
          fpEl("span", `fp-badge ${actionable.length > 0 ? "is-accent" : ""}`, `${actionable.length} 待处理`),
          failed.length > 0 ? fpEl("span", "fp-err-dot") : null,
          () => buildUpdatesPanel(visible, actionable, selected, failed)
        ),
        buildAccordionSection(
          "watches",
          "关注漫画",
          "watch",
          fpEl("span", "fp-badge", String(appState.watches.length)),
          null,
          buildWatchesPanel
        ),
        buildAccordionSection(
          "dirs",
          "目录与本地核验",
          "folder",
          fpEl("span", `fp-badge ${dirsReady ? "is-success" : "is-warn"}`, dirsBadgeText),
          null,
          buildDirsPanel
        ),
        buildAccordionSection(
          "activity",
          "活动记录",
          "activity",
          fpEl("span", "fp-badge", String(Math.min(appState.activity.length, 20))),
          null,
          buildActivityPanel
        )
      );

      card.append(header, body);
      root.append(card);
      activeCardEl = card;
      applyPosition(card);
    }

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void syncSessionStatus();
    });

    window.addEventListener("resize", () => {
      applyPosition(activeCardEl || activePillEl);
    });

    chrome.storage.onChanged?.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      let shouldRender = false;
      if (changes?.[STORAGE_KEY]?.newValue) {
        appState = fpNormalizeState(changes[STORAGE_KEY].newValue);
        shouldRender = true;
      }
      if (changes?.[DIR_SUMMARY_KEY]?.newValue !== undefined) {
        const { oldValue, newValue } = changes[DIR_SUMMARY_KEY];
        dirSummary = newValue || null;
        if (oldValue?.sessionIndexReady !== newValue?.sessionIndexReady ||
            oldValue?.sessionIndexBuiltAt !== newValue?.sessionIndexBuiltAt ||
            oldValue?.sessionArchiveCount !== newValue?.sessionArchiveCount ||
            JSON.stringify(oldValue?.sessionCoveredPrefixes) !== JSON.stringify(newValue?.sessionCoveredPrefixes) ||
            oldValue?.sessionIndexError !== newValue?.sessionIndexError ||
            JSON.stringify(oldValue?.native) !== JSON.stringify(newValue?.native)) {
          sessionSummaryRevision += 1;
          sessionStatus = newValue || { sessionIndexReady: false };
        }
        shouldRender = true;
      }
      if (changes?.[FLOATING_UI_KEY]?.newValue) {
        uiState = fpNormalizeUi(changes[FLOATING_UI_KEY].newValue);
        shouldRender = true;
      }
      if (shouldRender) render();
    });

    void chrome.storage.local
      .get([STORAGE_KEY, DIR_SUMMARY_KEY, FLOATING_UI_KEY])
      .then((stored) => {
        appState = fpNormalizeState(stored?.[STORAGE_KEY]);
        dirSummary = stored?.[DIR_SUMMARY_KEY] || null;
        uiState = fpNormalizeUi(stored?.[FLOATING_UI_KEY]);
        render();
      })
      .catch(() => {
        render();
      });
    void syncSessionStatus();
  }

  mountFloatingPanel();
})();
