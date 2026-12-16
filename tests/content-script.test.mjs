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
  sendMessageImpl = null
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
      return selector.split(",").some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s.startsWith(".")) return this.classList.contains(s.slice(1));
        if (s.startsWith("#")) return this.id === s.slice(1);
        const attrMatch = s.match(/^([a-z0-9_-]*)\[([^\]=]+)="([^"]*)"\]$/i);
        if (attrMatch) {
          const [, tag, attr, val] = attrMatch;
          if (tag && this.tagName !== tag.toUpperCase()) return false;
          return this.getAttribute(attr) === val;
        }
        return this.tagName === s.toUpperCase();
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
    setTimeout,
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
  assert.deepEqual(env.sentMessages, []);

  // 真实点击 Check 按钮应通过 WNACG_OPEN_SIDE_PANEL 发送 intent: "scan"
  const clickEvt = { type: "click", isTrusted: true };
  checkBtn.dispatchEvent(clickEvt);
  await env.flush();
  assert.equal(clickEvt.propagationStopped, true, "Check 按钮 click 应阻止冒泡");

  // 真实点击打开侧栏按钮应发送 intent: "manage"
  sidePanelBtn.dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.deepEqual(env.sentMessages, [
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
  assert.deepEqual(env.sentMessages, []);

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
    ["侧栏查重 / 授权目录", "侧栏检查更新"]
  );
  const hint = shadow.querySelector(".fp-dir-hint");
  assert.equal(
    hint.textContent,
    "目录授权、本地查重与无修正写盘在浏览器右侧侧栏中完成，完成后可直接关闭侧栏，浮窗自动同步。"
  );

  dirButtons[0].dispatchEvent({ type: "click", isTrusted: true });
  await env.flush();
  assert.deepEqual(env.sentMessages, [
    { type: "WNACG_OPEN_SIDE_PANEL", intent: "verify-dirs", prefix: "" }
  ]);
  const toastRegion = env.document.getElementById("wnacg-helper-toast-region");
  assert.ok(toastRegion, "展开失败时应渲染非阻塞 Toast 容器");
  assert.equal(
    toastRegion.children[0].textContent,
    "无法自动展开侧栏，请点击浏览器右上角扩展图标打开"
  );
});
