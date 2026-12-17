import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const CONTENT_SCRIPT_PATH = new URL("../content-script.js", import.meta.url);

/**
 * 构建轻量 DOM / ShadowRoot / Chrome API 沙箱，用于真实执行 content-script.js
 * 并验证悬浮卡片顶栏 Check/侧栏按钮渲染、防拖拽冒泡、isTrusted 校验、忙碌态与 WNACG_OPEN_SIDE_PANEL 派发行为。
 */
function createContentEnv({
  initialState = {},
  initialDirSummary = null,
  initialFloatingUi = {},
  sendMessageImpl = null,
  sessionStatus = { ok: true, sessionIndexReady: false }
} = {}) {
  const store = {
    wnacgStateV1: structuredClone(initialState),
    wnacgDirSummaryV1: structuredClone(initialDirSummary),
    wnacgFloatingUiV1: structuredClone(initialFloatingUi)
  };
  const storageListeners = new Set();
  const runtimeListeners = new Set();
  const sentMessages = [];
  const elementsById = new Map();

  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    syncFromString(value) {
      this.set = new Set(String(value || "").split(/\s+/).filter(Boolean));
    }
    syncToString() {
      this.el._className = [...this.set].join(" ");
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
      this.syncToString();
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
      this.syncToString();
    }
    toggle(name, force) {
      const next = force === undefined ? !this.set.has(name) : Boolean(force);
      if (next) this.set.add(name);
      else this.set.delete(name);
      this.syncToString();
      return next;
    }
    contains(name) {
      return this.set.has(name);
    }
  }

  class FakeNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this._id = "";
      this._className = "";
      this._text = "";
      this.classList = new FakeClassList(this);
      this.disabled = false;
      this.checked = false;
      this.indeterminate = false;
      this.hidden = false;
      this.title = "";
      this.type = "";
      this.value = "";
      this.shadowRoot = null;
    }

    get id() {
      return this._id;
    }
    set id(val) {
      if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
      this._id = String(val || "");
      if (this._id) elementsById.set(this._id, this);
    }

    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val || "");
      this.classList.syncFromString(this._className);
    }

    get textContent() {
      if (this.nodeType === 3) return this._text;
      if (this.childNodes.length === 0) return this._text;
      return this.childNodes.map((child) => child.textContent).join("");
    }
    set textContent(val) {
      this._text = String(val ?? "");
      this.childNodes = [];
      this.children = [];
    }

    get firstElementChild() {
      return this.children[0] || null;
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === "id") this.id = str;
      else if (name === "class") this.className = str;
      else if (name === "title") this.title = str;
    }

    getAttribute(name) {
      if (name === "id") return this.id || null;
      if (name === "class") return this.className || null;
      if (name === "title") return this.title || null;
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    append(...nodes) {
      for (const item of nodes) {
        if (item == null) continue;
        const node = typeof item === "string" ? new FakeNode(3) : item;
        if (typeof item === "string") node._text = item;
        node.parentNode = this;
        node.parentElement = this.nodeType === 1 ? this : null;
        this.childNodes.push(node);
        if (node.nodeType === 1) this.children.push(node);
      }
    }

    replaceChildren(...nodes) {
      this.childNodes = [];
      this.children = [];
      this._text = "";
      this.append(...nodes);
    }

    remove() {
      if (!this.parentNode) return;
      this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
      this.parentNode.children = this.parentNode.children.filter((n) => n !== this);
      this.parentNode = null;
      this.parentElement = null;
    }

    attachShadow({ mode }) {
      const shadow = new FakeNode(11, "#shadow-root");
      shadow.mode = mode;
      shadow.host = this;
      this.shadowRoot = shadow;
      return shadow;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
      event.target = event.target || this;
      event.propagationStopped = false;
      event.defaultPrevented = false;
      event.stopPropagation = () => {
        event.propagationStopped = true;
      };
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
      // 若按钮处于 disabled 状态，浏览器原生不会触发 click 事件
      if (event.type === "click" && this.tagName === "BUTTON" && this.disabled) {
        return false;
      }
      let cur = this;
      while (cur) {
        event.currentTarget = cur;
        for (const fn of cur.listeners.get(event.type) || []) {
          fn(event);
        }
        if (event.propagationStopped) break;
        cur = cur.parentNode;
      }
      return !event.defaultPrevented;
    }

    matches(selector) {
      if (this.nodeType !== 1) return false;
      const matchSimple = (node, s) => {
        if (!node || node.nodeType !== 1 || !s) return false;
        if (s.startsWith(".")) return node.classList.contains(s.slice(1));
        if (s.startsWith("#")) return node.id === s.slice(1);
        const attrMatch = s.match(/^([a-z0-9_-]*)\[([^\]=*]+)(\*)?="([^"]*)"\]$/i);
        if (attrMatch) {
          const [, tag, attr, contains, val] = attrMatch;
          if (tag && node.tagName !== tag.toUpperCase()) return false;
          const actual = node.getAttribute(attr);
          return contains ? String(actual || "").includes(val) : actual === val;
        }
        return node.tagName === s.toUpperCase();
      };
      return selector.split(",").some((part) => {
        const chain = part.trim().split(/\s*>\s*/).filter(Boolean);
        if (chain.length === 0) return false;
        let cur = this;
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          if (!matchSimple(cur, chain[i])) return false;
          if (i > 0) cur = cur.parentElement;
        }
        return true;
      });
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    getBoundingClientRect() {
      return { left: 900, top: 76, right: 1246, bottom: 420, width: 346, height: 344 };
    }

    setPointerCapture() {}
    releasePointerCapture() {}
  }

  const body = new FakeNode(1, "BODY");
  const document = {
    body,
    createElement(tag) {
      return new FakeNode(1, tag);
    },
    createElementNS(_ns, tag) {
      return new FakeNode(1, tag);
    },
    createTextNode(text) {
      const node = new FakeNode(3);
      node._text = String(text ?? "");
      return node;
    },
    getElementById(id) {
      return elementsById.get(id) || null;
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector);
    },
    addEventListener() {}
  };

  function emitStorageChanges(changes) {
    for (const fn of storageListeners) {
      fn(changes, "local");
    }
  }

  const chrome = {
    storage: {
      local: {
        async get(keys) {
          if (!keys) return structuredClone(store);
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) out[k] = structuredClone(store[k]);
          return out;
        },
        async set(patch) {
          const changes = {};
          for (const [k, v] of Object.entries(patch || {})) {
            const oldValue = structuredClone(store[k]);
            store[k] = structuredClone(v);
            changes[k] = { oldValue, newValue: structuredClone(v) };
          }
          emitStorageChanges(changes);
        }
      },
      onChanged: {
        addListener(fn) {
          storageListeners.add(fn);
        }
      }
    },
    runtime: {
      async sendMessage(msg) {
        sentMessages.push({ ...msg });
        if (msg.type === "WNACG_GET_SESSION_SCAN_STATUS") return sessionStatus;
        if (sendMessageImpl) return sendMessageImpl(msg);
        return { ok: true };
      },
      onMessage: {
        addListener(fn) {
          runtimeListeners.add(fn);
        }
      }
    }
  };

  const sandbox = {
    window: null,
    document,
    chrome,
    location: { href: "https://www.wnacg.com/albums-index-cate-20.html" },
    Node: { ELEMENT_NODE: 1 },
    CSS: { escape: (value) => String(value) },
    MutationObserver: class {
      observe() {}
    },
    URL,
    Intl,
    Map,
    Set,
    Promise,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    Error,
    RegExp,
    JSON,
    setTimeout: (fn, delay) => setTimeout(fn, delay).unref(),
    clearTimeout,
    crypto: globalThis.crypto,
    navigator: {}
  };
  sandbox.window = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {}
  };
  sandbox.globalThis = sandbox;

  async function load() {
    const source = await readFile(CONTENT_SCRIPT_PATH, "utf8");
    vm.runInNewContext(source, sandbox, { filename: "content-script.js" });
    await flush();
  }

  async function flush() {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  }

  return {
    document,
    store,
    sentMessages,
    load,
    flush,
    async updateState(next) {
      await chrome.storage.local.set({ wnacgStateV1: next });
      await flush();
    },
    async updateDirSummary(next) {
      await chrome.storage.local.set({ wnacgDirSummaryV1: next });
      await flush();
    }
  };
}

test("浮窗顶栏常驻 Check 与侧栏按钮：手风琴全折仍可见、拒绝伪造点击并派发 WNACG_OPEN_SIDE_PANEL", async () => {
  const env = createContentEnv({
    initialState: { watches: [{ id: "w1", prefix: "样本漫画", enabled: true }], updates: [], activity: [] },
    initialDirSummary: {
      library: { name: "Downloads", permission: "granted", archiveCount: 12 },
      save: { name: "Downloads", permission: "granted" },
      busy: false,
      busyText: "",
      progress: { current: 0, total: 0, label: "" }
    },
    // 全部手风琴折叠，验证 Check 与打开侧栏按钮仍在 Header 可直接触达
    initialFloatingUi: { minimized: false, openSections: [] }
  });
  await env.load();

  const host = env.document.getElementById("wnacg-helper-floating-root");
  assert.ok(host?.shadowRoot, "应挂载开放模式 ShadowRoot");

  const card = host.shadowRoot.querySelector(".fp-card");
  const header = host.shadowRoot.querySelector(".fp-header");
  const actions = host.shadowRoot.querySelector(".fp-header-actions");
  assert.ok(card && header && actions, "应渲染浮窗卡片与顶栏操作区");

  // 确认顺序：[Check] [打开侧栏] [最小化]
  assert.equal(actions.children.length, 3);
  const [checkBtn, sidePanelBtn, minBtn] = actions.children;
  assert.equal(checkBtn.classList.contains("fp-header-check"), true);
  assert.equal(checkBtn.getAttribute("aria-label"), "检查更新");
  assert.equal(checkBtn.title, "检查更新");
  assert.equal(checkBtn.textContent, "Check");
  assert.equal(checkBtn.disabled, false);
  assert.equal(sidePanelBtn.getAttribute("aria-label"), "打开侧栏");
  assert.equal(sidePanelBtn.title, "打开侧栏");
  assert.equal(minBtn.getAttribute("aria-label"), "最小化为角落胶囊");

  // 在 Check 按钮上触发 pointerdown 必须阻断冒泡且绝不启动拖拽
  const btnDown = { type: "pointerdown", button: 0, pointerId: 1, clientX: 1000, clientY: 90 };
  checkBtn.dispatchEvent(btnDown);
  assert.equal(btnDown.propagationStopped, true, "Check 按钮 pointerdown 必须 stopPropagation");
  assert.equal(card.classList.contains("is-dragging"), false, "点击 Check 按钮绝不能启动标题栏拖拽");

  // 对照验证：在 Header 本身按下仍可正常拖拽
  header.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 2, clientX: 920, clientY: 90 });
  assert.equal(card.classList.contains("is-dragging"), true, "Header 空白区仍应支持拖拽");
  header.dispatchEvent({ type: "pointerup", button: 0, pointerId: 2, clientX: 920, clientY: 90 });
  assert.equal(card.classList.contains("is-dragging"), false);

  // 非受信任合成点击必须被拦截，确保 Chrome Side Panel 仅在真实用户手势下唤起
  checkBtn.dispatchEvent({ type: "click", isTrusted: false });
  sidePanelBtn.dispatchEvent({ type: "click", isTrusted: false });
  await env.flush();
  assert.deepEqual(env.sentMessages, [{ type: "WNACG_GET_SESSION_SCAN_STATUS" }]);

  // 真实点击 Check 按钮应通过 WNACG_OPEN_SIDE_PANEL 发送 intent: "scan"
  const clickEvt = { type: "click", isTrusted: true };
  checkBtn.dispatchEvent(clickEvt);
  await env.flush();
  assert.equal(clickEvt.propagationStopped, true, "Check 按钮 click 应阻止冒泡");

  // 真实点击打开侧栏按钮应发送 intent: "manage"
  sidePanelBtn.dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.deepEqual(env.sentMessages, [
    { type: "WNACG_GET_SESSION_SCAN_STATUS" },
    { type: "WNACG_OPEN_SIDE_PANEL", intent: "scan", prefix: "" },
    { type: "WNACG_OPEN_SIDE_PANEL", intent: "manage", prefix: "" }
  ]);
});

test("浮窗顶栏 Check 按钮在 wnacgDirSummaryV1.busy=true 时进入忙碌禁用态并可自动恢复", async () => {
  const env = createContentEnv({
    initialState: { watches: [], updates: [], activity: [] },
    initialDirSummary: {
      library: { name: "Downloads", permission: "granted", archiveCount: 12 },
      save: { name: "Downloads", permission: "granted" },
      busy: true,
      busyText: "正在检查更新…",
      progress: { current: 2, total: 20, label: "正在扫描栏目 · 2 / 20 页" }
    },
    initialFloatingUi: { minimized: false, openSections: ["updates"] }
  });
  await env.load();

  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  const busyBtn = shadow.querySelector(".fp-header-check");
  assert.ok(busyBtn, "忙碌态仍应渲染顶栏 Check 按钮");
  assert.equal(busyBtn.disabled, true);
  assert.equal(busyBtn.classList.contains("is-busy"), true);
  assert.equal(busyBtn.getAttribute("aria-busy"), "true");
  assert.equal(busyBtn.title, "Checking...");

  // 忙碌态点击不应重复拉起侧栏
  busyBtn.dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.deepEqual(env.sentMessages, [{ type: "WNACG_GET_SESSION_SCAN_STATUS" }]);

  // 任务完成后通过 storage.onChanged 同步恢复可点状态
  await env.updateDirSummary({
    library: { name: "Downloads", permission: "granted", archiveCount: 12 },
    save: { name: "Downloads", permission: "granted" },
    busy: false,
    busyText: "",
    progress: { current: 0, total: 0, label: "" }
  });

  const idleBtn = shadow.querySelector(".fp-header-check");
  assert.equal(idleBtn.disabled, false);
  assert.equal(idleBtn.classList.contains("is-busy"), false);
  assert.equal(idleBtn.getAttribute("aria-busy"), "false");
  assert.equal(idleBtn.title, "检查更新");

  idleBtn.dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.deepEqual(env.sentMessages, [
    { type: "WNACG_GET_SESSION_SCAN_STATUS" },
    { type: "WNACG_OPEN_SIDE_PANEL", intent: "scan", prefix: "" }
  ]);
});

test("浮窗目录区使用原生侧栏文案，且自动展开失败时显示非阻塞引导 Toast", async () => {
  const env = createContentEnv({
    initialState: { watches: [], updates: [], activity: [] },
    initialDirSummary: {
      library: { name: "Downloads", permission: "granted", archiveCount: 5 },
      save: { name: "Downloads", permission: "granted" },
      busy: false,
      busyText: "",
      progress: { current: 0, total: 0, label: "" }
    },
    initialFloatingUi: { minimized: false, openSections: ["dirs"] },
    sendMessageImpl: async () => ({
      ok: false,
      error: "sidePanel.open() may only be called in response to a user gesture."
    })
  });
  await env.load();

  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  const dirActions = shadow.querySelector(".fp-dir-actions");
  assert.ok(dirActions, "展开 dirs 手风琴后应渲染目录操作区");
  const dirButtons = dirActions.querySelectorAll("button");
  assert.deepEqual(
    dirButtons.map((btn) => btn.textContent),
    ["侧栏查重 / 授权目录", "侧栏刷新本地磁盘"]
  );
  const hint = shadow.querySelector(".fp-dir-hint");
  assert.equal(
    hint.textContent,
    "本会话尚未建立 ZIP 索引，点 Check 在侧栏授权读取后自动检查。"
  );

  dirButtons[0].dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.deepEqual(env.sentMessages, [
    { type: "WNACG_GET_SESSION_SCAN_STATUS" },
    { type: "WNACG_OPEN_SIDE_PANEL", intent: "verify-dirs", prefix: "" }
  ]);
  const toastRegion = env.document.getElementById("wnacg-helper-toast-region");
  assert.ok(toastRegion, "展开失败时应渲染非阻塞 Toast 容器");
  assert.equal(
    toastRegion.children[0].textContent,
    "无法自动展开侧栏，请点击浏览器右上角扩展图标打开"
  );
});

const statusReady = {
  ok: true, sessionIndexReady: true, sessionCoveredPrefixes: ["样本漫画"],
  sessionIndexBuiltAt: "2026-12-16T12:00:00.000Z", sessionArchiveCount: 128
};
const enabledWatch = { id: "w1", prefix: "样本漫画", enabled: true };

test("浮窗已就绪的 Check 同步提交后台消息并立即旋转，实时显示进度与更新结果", async () => {
  let finish;
  const env = createContentEnv({
    initialState: { watches: [enabledWatch] },
    initialFloatingUi: { openSections: ["dirs", "updates"] },
    sessionStatus: statusReady,
    sendMessageImpl: () => new Promise((resolve) => { finish = resolve; })
  });
  await env.load();
  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  const check = () => shadow.querySelector(".fp-header-check");
  assert.match(shadow.querySelector(".fp-dir-hint").textContent, /本会话已就绪 · 128 个 ZIP/);
  check().dispatchEvent({ type: "click", isTrusted: false });
  assert.equal(env.sentMessages.length, 1);
  check().dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(env.sentMessages.at(-1).type, "WNACG_BACKGROUND_SCAN");
  assert.equal(check().classList.contains("is-busy"), true);
  assert.equal(check().disabled, true);
  await env.updateDirSummary({ busy: true, progress: { current: 2, total: 20, label: "正在读取栏目 2/20" } });
  assert.match(shadow.querySelector(".fp-subtitle").textContent, /栏目 2\/20/);
  await env.updateState({ watches: [enabledWatch], updates: [{ aid: "101", comicName: "样本漫画", title: "样本漫画 2話", status: "pending" }] });
  await env.updateDirSummary({ busy: false });
  finish({ ok: true, totalAdded: 1 });
  await env.flush();
  assert.equal(check().disabled, false);
  assert.match(shadow.querySelector(".fp-card").textContent, /样本漫画/);
  assert.equal(env.document.getElementById("wnacg-helper-toast-region").textContent, "检查完成：发现 1 条更新");
  assert.equal(env.sentMessages.filter(({ type }) => type === "WNACG_OPEN_SIDE_PANEL").length, 0);
});

test("会话索引刚失效时不异步唤起侧栏，下一次可信点击同步回退", async () => {
  const env = createContentEnv({
    initialState: { watches: [enabledWatch] },
    sessionStatus: statusReady,
    sendMessageImpl: async ({ type }) => type === "WNACG_BACKGROUND_SCAN"
      ? { ok: false, state: "session_index_missing" } : { ok: true }
  });
  await env.load();
  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  const click = () => shadow.querySelector(".fp-header-check").dispatchEvent({ type: "click", isTrusted: true });
  click();
  await env.flush();
  assert.equal(env.sentMessages.at(-1).type, "WNACG_BACKGROUND_SCAN");
  assert.equal(env.sentMessages.length, 2);
  assert.match(env.document.getElementById("wnacg-helper-toast-region").textContent, /再次点击 Check/);
  click();
  assert.deepEqual(env.sentMessages.at(-1), { type: "WNACG_OPEN_SIDE_PANEL", intent: "scan", prefix: "" });
});

test("浮窗基于当前已启用关注检查覆盖，显式磁盘刷新使用独立侧栏意图", async () => {
  const env = createContentEnv({
    initialState: { watches: [enabledWatch, { id: "new", prefix: "新关注", enabled: true }] },
    initialFloatingUi: { openSections: ["dirs"] },
    sessionStatus: statusReady
  });
  await env.load();
  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  assert.match(shadow.querySelector(".fp-dir-hint").textContent, /超出索引覆盖范围/);
  shadow.querySelector(".fp-header-check").dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(env.sentMessages.at(-1).type, "WNACG_GET_SESSION_SCAN_STATUS");
  assert.match(env.document.getElementById("wnacg-helper-toast-region").textContent, /侧栏刷新本地磁盘/);
  const [, refresh] = shadow.querySelector(".fp-dir-actions").querySelectorAll("button");
  refresh.dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(env.sentMessages.at(-1).intent, "refresh-index");
  await env.updateDirSummary({ ...statusReady, sessionCoveredPrefixes: ["样本漫画", "新关注"] });
  shadow.querySelector(".fp-header-check").dispatchEvent({ type: "click", isTrusted: true });
  assert.equal(env.sentMessages.at(-1).type, "WNACG_BACKGROUND_SCAN");
  await env.flush();
});

test("浮窗点击选中下载、失败重试、添加关注和 Check 均不派发侧栏消息", async () => {
  const updates = [
    { aid: "101", comicName: "样本漫画", title: "样本漫画 1話", status: "pending", selected: true },
    { aid: "102", comicName: "样本漫画", title: "样本漫画 2話", status: "failed", selected: false }
  ];
  let finish;
  const env = createContentEnv({
    initialState: { updates }, initialFloatingUi: { openSections: ["updates", "watches"] }, sessionStatus: statusReady,
    sendMessageImpl: ({ type }) => type === "WNACG_FLOATING_BATCH_DOWNLOAD"
      ? new Promise((resolve) => { finish = resolve; })
      : Promise.resolve({ ok: true, totalAdded: 1, sessionIndexNeedsRefresh: false })
  });
  await env.load();
  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  const button = (label) => shadow.querySelectorAll("button").find((item) => item.textContent === label);
  const click = (node, isTrusted = true) => node.dispatchEvent({ type: "click", isTrusted });
  const toast = () => env.document.getElementById("wnacg-helper-toast-region").textContent;
  assert.match(shadow.querySelector(".fp-dock-dir").textContent, /Chrome 默认下载目录/);
  click(button("下载选中项 (1)"), false);
  assert.equal(env.sentMessages.length, 1);
  click(button("下载选中项 (1)"));
  assert.deepEqual(structuredClone(env.sentMessages.at(-1)), {
    type: "WNACG_FLOATING_BATCH_DOWNLOAD", recordKeys: ["album:101"], mode: "selected"
  });
  assert.equal(button("重试 1").disabled, true);
  await env.updateDirSummary({ busy: true, backgroundScan: { kind: "download" },
    progress: { current: 1, total: 2, label: "正在下载 1/2 · 样本漫画 1話" } });
  assert.equal(shadow.querySelector(".fp-updates-dock").querySelector(".fp-progress-bar").style.width, "50%");
  await env.updateDirSummary({ busy: false });
  finish({ ok: true, succeeded: 1, failed: 0, skipped: 0, hasReplacementNotice: true });
  await env.flush();
  assert.match(toast(), /成功 1 项，失败 0 项.*未自动删除旧版 ZIP/);

  click(button("重试 1"));
  assert.deepEqual(structuredClone(env.sentMessages.at(-1)), {
    type: "WNACG_FLOATING_BATCH_DOWNLOAD", recordKeys: ["album:102"], mode: "retry"
  });
  finish({ ok: true, succeeded: 0, failed: 1, skipped: 0 });
  await env.flush();
  assert.match(toast(), /成功 0 项，失败 1 项/);

  const input = () => shadow.querySelector(".fp-input");
  input().value = " 样本漫画 ";
  shadow.querySelector(".fp-watch-form").dispatchEvent({ type: "submit", isTrusted: true });
  assert.deepEqual(env.sentMessages.at(-1), { type: "WNACG_BACKGROUND_ADD_WATCH", prefix: "样本漫画" });
  await env.updateState({ watches: [enabledWatch], updates });
  assert.equal(input().value, "");
  assert.match(shadow.querySelector(".fp-watch-name").textContent, /样本漫画/);
  assert.match(toast(), /已添加关注“样本漫画”/);
  click(shadow.querySelector(".fp-header-check"));
  await env.flush();
  assert.equal(env.sentMessages.at(-1).type, "WNACG_BACKGROUND_SCAN");
  assert.equal(env.sentMessages.filter(({ type }) => type === "WNACG_OPEN_SIDE_PANEL").length, 0);
});

test("浮窗添加未核盘关注提示主动刷新，失败时保留输入", async () => {
  let attempt = 0;
  const env = createContentEnv({ sessionStatus: statusReady, initialFloatingUi: { openSections: ["watches"] },
    sendMessageImpl: async () => ++attempt === 1 ? { ok: false, message: "该标题前缀已在关注列表中。" }
      : { ok: true, totalAdded: 0, sessionIndexNeedsRefresh: true }
  });
  await env.load();
  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  const input = () => shadow.querySelector(".fp-input");
  const submit = () => shadow.querySelector(".fp-watch-form").dispatchEvent({ type: "submit", isTrusted: true });
  input().value = "新关注";
  submit();
  await env.flush();
  assert.equal(input().value, "新关注");
  submit();
  await env.flush();
  assert.equal(input().value, "");
  assert.match(env.document.getElementById("wnacg-helper-toast-region").textContent, /新关注尚未核盘.*侧栏刷新本地磁盘/);
  assert.equal(env.sentMessages.filter(({ type }) => type === "WNACG_OPEN_SIDE_PANEL").length, 0);
});

test("浮窗在 Native Host 已挂载时跳过会话索引直接后台 Check，且未挂载时明确提示不弹侧栏", async () => {
  const nativeMounted = {
    permitted: true,
    connected: true,
    mounted: true,
    writable: true,
    libraryDir: "/Volumes/media/comic/R18+/韩漫",
    saveDir: "/Volumes/media/comic/R18+/韩漫",
    error: ""
  };
  const env = createContentEnv({
    initialState: { watches: [enabledWatch] },
    initialFloatingUi: { openSections: ["updates", "dirs"] },
    sessionStatus: { ok: true, sessionIndexReady: false, native: nativeMounted },
    sendMessageImpl: async ({ type }) => type === "WNACG_BACKGROUND_SCAN"
      ? { ok: true, backend: "native", totalAdded: 2, incomplete: 0, collectionErrors: 0 }
      : { ok: true }
  });
  await env.load();
  const shadow = env.document.getElementById("wnacg-helper-floating-root").shadowRoot;
  assert.match(shadow.querySelector(".fp-dock-dir").textContent, /本地助手 · 韩漫/);
  assert.match(shadow.querySelector(".fp-dir-hint").textContent, /\/Volumes\/media\/comic\/R18\+\/韩漫/);

  // 即使 sessionIndexReady 为 false，Check 也直接后台检查（0 次打开侧栏）
  shadow.querySelector(".fp-header-check").dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.equal(env.sentMessages.at(-1).type, "WNACG_BACKGROUND_SCAN");
  assert.equal(env.sentMessages.filter(({ type }) => type === "WNACG_OPEN_SIDE_PANEL").length, 0);

  // 切换为外置盘未挂载：显示明确警告且点击 Check 不弹侧栏
  await env.updateDirSummary({
    native: {
      ...nativeMounted,
      mounted: false,
      writable: false,
      error: "外置盘未挂载，请先连接 /Volumes/media。"
    }
  });
  assert.match(shadow.querySelector(".fp-dock-dir").textContent, /外置盘未挂载/);
  const countBefore = env.sentMessages.length;
  shadow.querySelector(".fp-header-check").dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.equal(env.sentMessages.length, countBefore, "外置盘未挂载时不应派发打开侧栏或后台扫描");
  assert.match(env.document.getElementById("wnacg-helper-toast-region").textContent, /外置盘未挂载/);
});

test("列表卡片高亮 [中国翻訳]/[DL版]/[無修正] 保持原标题属性且安全挂载下载按钮", async () => {
  const env = createContentEnv();
  const item = env.document.createElement("li");
  item.className = "li gallary_item";
  const info = env.document.createElement("div");
  info.className = "info";
  const titleDiv = env.document.createElement("div");
  titleDiv.className = "title";
  const link = env.document.createElement("a");
  const fullTitle = "[無修正] [ねこのおやしろ (ましゅー)] 戦乙女といくさごと！ 〜女聖騎士編Vol.2〜 [中国翻訳] [DL版]";
  link.setAttribute("href", "/photos-index-aid-414500.html");
  link.setAttribute("title", fullTitle);
  link.textContent = fullTitle;
  titleDiv.append(link);
  const infoCol = env.document.createElement("div");
  infoCol.className = "info_col";
  infoCol.textContent = "155張圖片，創建於2026-12-14";
  info.append(titleDiv, infoCol);
  item.append(info);
  env.document.body.append(item);

  await env.load();

  const tokens = link.querySelectorAll(".wnacg-helper-title-token");
  assert.deepEqual(
    tokens.map((node) => ({ className: node.className, text: node.textContent })),
    [
      { className: "wnacg-helper-title-token is-uncensored", text: "[無修正]" },
      { className: "wnacg-helper-title-token is-translation", text: "[中国翻訳]" },
      { className: "wnacg-helper-title-token is-dl", text: "[DL版]" }
    ]
  );
  assert.equal(link.textContent, fullTitle, "高亮拆分不得丢失或改动标题文本");
  assert.equal(link.getAttribute("title"), fullTitle, "不得改动原链接 title 属性");
  const downloadBtn = infoCol.querySelector(".wnacg-helper-download");
  assert.ok(downloadBtn, "应在 .info > .info_col 注入一键下载按钮");
  assert.equal(downloadBtn.dataset.aid, "414500");
  assert.equal(downloadBtn.dataset.title, fullTitle);
});
