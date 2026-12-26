import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { createMockLocks } from "./helpers/mock-locks.mjs";
import { SimpleDOMParser } from "./helpers/simple-dom-parser.mjs";
import { setDownloadThrottleTestOverrides } from "../download-throttle.js";

const APP_HTML = await readFile(new URL("../app.html", import.meta.url), "utf8");
const STORAGE_KEY = "wnacgStateV1";
const SITE = "https://www.wnacg.com";
const DL_HOST = "https://dl1.wn01.download";
const DL_HOST_2 = "https://dl2.wn01.download";
const VALID_ZIP = Buffer.from(
  "504b0304140000000000000021000000000000000000000000000100000061" +
  "504b010214001400000000000000210000000000000000000000000001000000000000000000000000000000000061" +
  "504b050600000000010001002f0000001f0000000000",
  "hex"
);

class MockClassList {
  #set = new Set();
  add(...names) { for (const name of names) this.#set.add(name); }
  remove(...names) { for (const name of names) this.#set.delete(name); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.#set.has(name)) { this.#set.delete(name); return false; }
      this.#set.add(name);
      return true;
    }
    if (force) this.#set.add(name);
    else this.#set.delete(name);
    return Boolean(force);
  }
  contains(name) { return this.#set.has(name); }
  setFromString(value) {
    this.#set = new Set(String(value || "").split(/\s+/u).filter(Boolean));
  }
  toString() { return [...this.#set].join(" "); }
}

class MockElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this.classList = new MockClassList();
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.indeterminate = false;
    this.textContent = "";
    this.open = false;
    this.returnValue = "";
  }
  get className() { return this.classList.toString(); }
  set className(val) { this.classList.setFromString(val); }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  removeAttribute(name) { this.attrs.delete(name); }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.attrs.has(name) : Boolean(force);
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
    if (name === "hidden") this.hidden = on;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node && typeof node === "object") node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) {
      if (child && typeof child === "object") child.parentNode = null;
    }
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child?.contains?.(node));
  }
  matchesSelector(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    const attrMatch = selector.match(/^(\w+)?\[([^=\]]+)="([^"]+)"\]$/u);
    if (attrMatch) {
      const [, tag, attr, val] = attrMatch;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (attr.startsWith("data-")) {
        const key = attr.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
        return this.dataset[key] === val;
      }
      return this.getAttribute(attr) === val;
    }
    const bareAttr = selector.match(/^(\w+)?\[([^\]]+)\]$/u);
    if (bareAttr) {
      const [, tag, attr] = bareAttr;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (attr.startsWith("data-")) {
        const key = attr.slice(5).replace(/-([a-z])/gu, (_, c) => c.toUpperCase());
        return key in this.dataset;
      }
      return this.attrs.has(attr);
    }
    return this.tagName === selector.toUpperCase();
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matchesSelector?.(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child?.matchesSelector?.(selector)) return child;
      const found = child?.querySelector?.(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    for (const child of this.children) {
      if (child?.matchesSelector?.(selector)) out.push(child);
      if (child?.querySelectorAll) out.push(...child.querySelectorAll(selector));
    }
    return out;
  }
  addEventListener(type, fn, opts) {
    if (opts?.signal?.aborted) return;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    const entry = { fn, once: Boolean(opts?.once) };
    this.listeners.get(type).add(entry);
    opts?.signal?.addEventListener?.("abort", () => {
      this.listeners.get(type)?.delete(entry);
    }, { once: true });
  }
  removeEventListener(type, fn) {
    for (const entry of this.listeners.get(type) || []) {
      if (entry.fn === fn) this.listeners.get(type).delete(entry);
    }
  }
  listenerCount(type) {
    return this.listeners.get(type)?.size || 0;
  }
  fire(type, props = {}) {
    const entries = [...(this.listeners.get(type) || [])];
    let lastResult;
    for (const entry of entries) {
      if (entry.once) this.listeners.get(type).delete(entry);
      lastResult = entry.fn({
        target: this,
        currentTarget: this,
        preventDefault() {},
        ...props
      });
    }
    return lastResult;
  }
  reset() {
    for (const child of this.querySelectorAll("input")) child.value = "";
  }
  focus() {}
  showModal() { this.open = true; }
  close(value) {
    if (value !== undefined) this.returnValue = String(value);
    if (!this.open) return;
    this.open = false;
    this.fire("close");
  }
  pressEscape() {
    this.fire("cancel");
    this.close();
  }
}

function makeMemoryFolder(files = new Map()) {
  return {
    files,
    async getFileHandle(name, opts) {
      if (!files.has(name)) {
        if (!opts?.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
        files.set(name, new Uint8Array());
      }
      return {
        name,
        kind: "file",
        async getFile() {
          const data = files.get(name);
          return {
            size: data.length,
            lastModified: 100,
            slice(start = 0, end = data.length) {
              const part = data.subarray(start, end);
              return {
                async arrayBuffer() {
                  return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength);
                }
              };
            }
          };
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(bytes) { chunks.push(Uint8Array.from(bytes)); },
            async close() { files.set(name, Uint8Array.from(chunks.flatMap((c) => [...c]))); },
            async abort() {}
          };
        }
      };
    },
    async *values() {
      for (const name of files.keys()) yield await this.getFileHandle(name, { create: false });
    },
    async removeEntry(name) { files.delete(name); }
  };
}

function makeRootDir(name, folders = new Map()) {
  return {
    name,
    async queryPermission() { return "granted"; },
    async requestPermission() { return "granted"; },
    async getDirectoryHandle(folderName, opts) {
      if (!folders.has(folderName)) {
        if (!opts?.create) throw Object.assign(new Error("not found"), { name: "NotFoundError" });
        folders.set(folderName, makeMemoryFolder());
      }
      return folders.get(folderName);
    }
  };
}

let instanceCounter = 0;
const INTENT_KEY = "wnacgSidePanelIntent";
function makePanelIntent(raw) {
  return { requestId: crypto.randomUUID(), windowId: 10, ...raw };
}

async function createSidePanelEnv({
  initial = {},
  initialSession = {},
  snapshot = null,
  mockFetch = null,
  library = null,
  saveRoot: customSaveRoot = null,
  showDirectoryPicker = null,
  activeTabUrl = `${SITE}/albums-index-cate-20.html`,
  tabsById = null,
  permissions = null,
  onSendMessage = null
} = {}) {
  let local = {
    version: 1,
    watches: [],
    updates: [],
    quickDownloads: [],
    activity: [],
    lastScanAt: null,
    ...structuredClone(initial)
  };
  const extraStorage = {};
  let sessionStorage = structuredClone(initialSession);
  if (sessionStorage[INTENT_KEY]) {
    sessionStorage[INTENT_KEY] = [makePanelIntent(sessionStorage[INTENT_KEY])];
  }
  const mockLocks = createMockLocks();
  const storageListeners = new Set();
  const runtimeListeners = new Set();
  const visits = [];
  const executedTabIds = [];
  const saveRoot = customSaveRoot || makeRootDir("保存目录");
  const idbHandles = new Map([
    ["download-root", saveRoot],
    ["comic-library-root", library]
  ]);

  const dom = new MockElement("document");
  dom.body = new MockElement("body");
  const elementMap = new Map(
    [...APP_HTML.matchAll(/<(\w+)\b([^>]*)\bid="([^"]+)"([^>]*)>/gu)]
      .map(([, tag, before, id, after]) => {
        const el = new MockElement(tag);
        if (/\bhidden\b/u.test(`${before} ${after}`)) {
          el.toggleAttribute("hidden", true);
        }
        return [id, el];
      })
  );
  dom.getElementById = (id) => elementMap.get(id) || null;
  dom.querySelector = () => null;
  dom.querySelectorAll = () => [];
  dom.createElement = (tag) => new MockElement(tag);
  dom.createElementNS = (_ns, tag) => new MockElement(tag);
  dom.createTextNode = (text) => ({ textContent: String(text) });

  const original = {
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    DOMParser: globalThis.DOMParser,
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    indexedDB: globalThis.indexedDB,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    setTimeout: globalThis.setTimeout
  };

  globalThis.DOMParser = SimpleDOMParser;
  globalThis.location = { search: "" };
  if (showDirectoryPicker) {
    globalThis.window = { showDirectoryPicker };
  }

  globalThis.setTimeout = (fn, delay, ...args) => {
    const timer = original.setTimeout(fn, delay, ...args);
    if (delay >= 1000) timer.unref?.();
    return timer;
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: mockLocks
    }
  });
  globalThis.document = dom;
  globalThis.indexedDB = {
    open() {
      const req = {
        result: {
          objectStoreNames: { contains: () => true },
          close() {},
          transaction() {
            return {
              objectStore() {
                return {
                  get(key) {
                    const r = { result: idbHandles.get(key) ?? null };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  },
                  put(value, key) {
                    idbHandles.set(key, value);
                    const r = { result: key };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  }
                };
              }
            };
          }
        }
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    }
  };
  globalThis.fetch = async (url, init) => {
    visits.push(String(url));
    if (mockFetch) return mockFetch(String(url), init);
    return new Response(VALID_ZIP, {
      headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
    });
  };
  const emitStorageChange = (changes, area = "local") => {
    for (const listener of storageListeners) {
      listener(structuredClone(changes), area);
    }
  };
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const all = { [STORAGE_KEY]: structuredClone(local), ...structuredClone(extraStorage) };
          if (typeof keys === "string") return { [keys]: all[keys] };
          return all;
        },
        async set(value) {
          const changes = {};
          for (const [key, nextVal] of Object.entries(value || {})) {
            if (key === STORAGE_KEY) {
              const prev = local;
              local = structuredClone(nextVal);
              changes[key] = { oldValue: structuredClone(prev), newValue: structuredClone(local) };
            } else {
              const prev = extraStorage[key];
              extraStorage[key] = structuredClone(nextVal);
              changes[key] = { oldValue: structuredClone(prev), newValue: structuredClone(extraStorage[key]) };
            }
          }
          if (Object.keys(changes).length > 0) emitStorageChange(changes);
        }
      },
      session: {
        async get(keys) {
          if (typeof keys === "string") return { [keys]: structuredClone(sessionStorage[keys]) };
          return structuredClone(sessionStorage);
        },
        async set(value) {
          const oldValue = sessionStorage[INTENT_KEY];
          sessionStorage = { ...sessionStorage, ...structuredClone(value) };
          if (Object.hasOwn(value, INTENT_KEY)) {
            emitStorageChange({ [INTENT_KEY]: { oldValue, newValue: value[INTENT_KEY] } }, "session");
          }
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) delete sessionStorage[key];
        }
      },
      onChanged: {
        addListener(fn) { storageListeners.add(fn); }
      }
    },
    runtime: {
      ...(onSendMessage ? { sendMessage: onSendMessage } : {}),
      onMessage: {
        addListener(fn) { runtimeListeners.add(fn); }
      }
    },
    ...(permissions ? { permissions } : {}),
    windows: { async getCurrent() { return { id: 10 }; } },
    tabs: {
      async query() { return [{ id: 1, url: activeTabUrl }]; },
      async get(tabId) {
        if (tabsById && tabsById.has(tabId)) return structuredClone(tabsById.get(tabId));
        throw new Error(`No tab with id ${tabId}`);
      }
    },
    scripting: {
      async executeScript(injection) {
        executedTabIds.push(injection?.target?.tabId ?? null);
        return [{ result: typeof snapshot === "function" ? snapshot(injection?.target?.tabId) : snapshot }];
      }
    }
  };

  const appUrl = `${new URL("../app.js", import.meta.url).href}?test=${++instanceCounter}`;
  await import(appUrl);
  await dom.fire("DOMContentLoaded");

  return {
    id: (name) => elementMap.get(name),
    body: dom.body,
    visits,
    executedTabIds,
    saveRoot,
    state: () => structuredClone(local),
    session: () => structuredClone(sessionStorage),
    storageKey: (key) => structuredClone(key === STORAGE_KEY ? local : extraStorage[key]),
    async dispatchRuntimeMessage(message) {
      const intent = makePanelIntent(message);
      if (!message.requestId) {
        await chrome.storage.session.set({ [INTENT_KEY]: [intent] });
      }
      for (const listener of runtimeListeners) listener(intent);
    },
    async externalWrite(mutator) {
      await globalThis.navigator.locks.request("wnacg-state-write", async () => {
        const prev = structuredClone(local);
        const next = structuredClone(local);
        await mutator(next);
        local = next;
        emitStorageChange({ [STORAGE_KEY]: { oldValue: prev, newValue: next } });
      });
    },
    async flush() {
      await mockLocks.flush();
      await setImmediate();
      await mockLocks.flush();
      await setImmediate();
    },
    cleanup() {
      globalThis.document = original.document;
      globalThis.window = original.window;
      globalThis.location = original.location;
      globalThis.DOMParser = original.DOMParser;
      globalThis.chrome = original.chrome;
      globalThis.fetch = original.fetch;
      globalThis.indexedDB = original.indexedDB;
      globalThis.setTimeout = original.setTimeout;
      if (original.navigator) {
        Object.defineProperty(globalThis, "navigator", original.navigator);
      }
    }
  };
}

function makeChapter(aid, overrides = {}) {
  return {
    aid: String(aid),
    downloadAid: String(aid),
    sourceAid: String(aid),
    recordKey: `album:${aid}`,
    watchId: "w1",
    comicName: "样本漫画",
    title: `样本漫画 ${aid}話`,
    sourceUrl: `${SITE}/photos-index-aid-${aid}.html`,
    downloadPageUrl: `${SITE}/download-index-aid-${aid}.html`,
    zipUrl: `${DL_HOST}/${aid}.zip`,
    status: "pending",
    selected: true,
    detectedAt: "2026-10-01T00:00:00.000Z",
    ...overrides
  };
}

test("侧栏与后台交错写入不回滚 downloaded，且通过 storage.onChanged 实时同步", async () => {
  const env = await createSidePanelEnv({
    initial: {
      watches: [{ id: "w1", prefix: "样本漫画", enabled: true }],
      updates: [makeChapter("101", { status: "pending", selected: true })]
    }
  });
  try {
    // 1. 模拟后台一键下载将 101 标记为 downloaded，不触发侧栏 reload
    await env.externalWrite((latest) => {
      latest.updates[0].status = "downloaded";
      latest.updates[0].selected = false;
      latest.updates[0].filePath = "样本漫画/样本漫画 101話.zip";
      latest.quickDownloads.push({ aid: "101", status: "downloaded" });
    });
    await env.flush();
    // 闲时通过 storage.onChanged 同步后，待处理计数归零
    assert.equal(env.id("pending-count").textContent, 0);

    // 2. 侧栏随后停用关注开关，绝不能把后台写入的 downloaded 回滚回 pending
    const toggle = env.id("watch-list").querySelector('input[data-action="toggle"]');
    toggle.checked = false;
    env.id("watch-list").fire("change", { target: toggle });
    await env.flush();

    const persisted = env.state();
    assert.equal(persisted.watches[0].enabled, false);
    assert.equal(persisted.updates[0].status, "downloaded");
    assert.equal(persisted.updates[0].filePath, "样本漫画/样本漫画 101話.zip");
  } finally {
    env.cleanup();
  }
});

test("侧栏在陈旧勾选触发前后台已完成下载时，不覆盖后台终态", async () => {
  const env = await createSidePanelEnv({
    initial: {
      updates: [makeChapter("102", { status: "pending", selected: true })]
    }
  });
  try {
    // 默认折叠，先点击组头展开后再勾选
    const toggle = env.id("updates-list").querySelector(".update-group-toggle");
    env.id("updates-list").fire("click", { target: toggle });
    const checkbox = env.id("updates-list").querySelector(".update-checkbox");
    // 后台抢先写为 downloaded（假设还未触发或正并发）
    await env.externalWrite((latest) => {
      latest.updates[0].status = "downloaded";
      latest.updates[0].selected = false;
      latest.updates[0].filePath = "样本漫画/样本漫画 102話.zip";
    });
    // 侧栏用旧 checkbox 节点触发取消勾选
    checkbox.checked = false;
    env.id("updates-list").fire("change", { target: checkbox });
    await env.flush();

    assert.equal(env.state().updates[0].status, "downloaded");
    assert.equal(env.state().updates[0].selected, false);
  } finally {
    env.cleanup();
  }
});

test("等价章节组同步取消勾选、忽略不复活，且 bundle 为 downloaded 时下载 album 不锁死 busy", async () => {
  const env = await createSidePanelEnv({
    initial: {
      updates: [
        makeChapter("388404", {
          recordKey: "album:388404",
          comicName: "砲友滿屋",
          title: "砲友滿屋 18-19話",
          status: "failed",
          selected: true
        }),
        makeChapter("388404", {
          recordKey: "bundle:390062:388404",
          sourceAid: "390062",
          isCollection: true,
          comicName: "砲友滿屋",
          title: "砲友滿屋 18-19話",
          status: "pending",
          selected: true
        })
      ]
    }
  });
  try {
    // 2a: 默认折叠，先展开分组再取消勾选投影行，两条等价记录同步 selected=false
    const toggle = env.id("updates-list").querySelector(".update-group-toggle");
    env.id("updates-list").fire("click", { target: toggle });
    const checkbox = env.id("updates-list").querySelector(".update-checkbox");
    assert.equal(checkbox.dataset.recordKey, "bundle:390062:388404");
    checkbox.checked = false;
    env.id("updates-list").fire("change", { target: checkbox });
    await env.flush();
    assert.deepEqual(env.state().updates.map((u) => u.selected), [false, false]);

    // 重新全选后再忽略：确认弹窗点击 ok 后两条原始记录均为 ignored，不会复活
    const selectAll = env.id("select-all-updates");
    selectAll.checked = true;
    selectAll.fire("change");
    await env.flush();
    assert.deepEqual(env.state().updates.map((u) => u.selected), [true, true]);

    const ignorePromise = env.id("ignore-selected-btn").fire("click");
    env.id("confirm-ok").fire("click");
    await ignorePromise;
    await env.flush();
    assert.deepEqual(env.state().updates.map((u) => u.status), ["ignored", "ignored"]);
    assert.equal(env.id("pending-count").textContent, 0);
  } finally {
    env.cleanup();
  }

  // 2b: album 带 localCheckedAt 为 pending，bundle 为未核查 downloaded -> 点击下载安全流转 album 且不锁死 busy
  const env2b = await createSidePanelEnv({
    initial: {
      updates: [
        makeChapter("388405", {
          recordKey: "album:388405",
          comicName: "砲友滿屋",
          title: "砲友滿屋 20話",
          status: "pending",
          selected: true,
          localCheckedAt: "2026-10-01T00:00:00.000Z",
          localFilePresent: false
        }),
        makeChapter("388405", {
          recordKey: "bundle:390062:388405",
          sourceAid: "390062",
          isCollection: true,
          comicName: "砲友滿屋",
          title: "砲友滿屋 20話",
          status: "downloaded",
          selected: false
        })
      ]
    }
  });
  try {
    await env2b.id("download-selected-btn").fire("click");
    await env2b.flush();
    assert.equal(env2b.state().updates[0].status, "downloaded");
    assert.equal(env2b.id("scan-btn-label").textContent, "检查更新", "busy 必须已正确解除");
  } finally {
    env2b.cleanup();
  }
});

test("confirmAction 按 Escape 关闭后不泄漏监听器，后续确认清空日志不误删关注项", async () => {
  const env = await createSidePanelEnv({
    initial: {
      watches: [{ id: "w-a", prefix: "关注A", enabled: true }],
      activity: [{ id: "act-1", level: "info", message: "测试日志", createdAt: "2026-10-01T00:00:00.000Z" }]
    }
  });
  try {
    const deleteBtn = env.id("watch-list").querySelector('button[data-action="delete"]');
    env.id("watch-list").fire("click", { target: deleteBtn });
    const dialog = env.id("confirm-dialog");
    assert.equal(dialog.open, true);

    // 按 Escape 关闭确认框
    dialog.pressEscape();
    await env.flush();
    assert.equal(dialog.open, false);
    assert.equal(env.id("confirm-ok").listenerCount("click"), 0, "Escape 后不得残留旧监听器");

    // 稍后点击「清空活动记录」并点击「确认」
    const clearPromise = env.id("clear-activity-btn").fire("click");
    assert.equal(dialog.open, true);
    env.id("confirm-ok").fire("click");
    await clearPromise;
    await env.flush();

    assert.equal(env.state().activity.length, 0, "活动记录已清空");
    assert.equal(env.state().watches.length, 1, "先前按 Escape 取消删除的关注 A 绝不能被误删");
    assert.equal(env.state().watches[0].id, "w-a");
  } finally {
    env.cleanup();
  }
});

test("retryFailed 仅下载失败项，不改动也不顺带下载已勾选的待处理项", async () => {
  const env = await createSidePanelEnv({
    initial: {
      updates: [
        makeChapter("201", { status: "failed", selected: false, error: "HTTP 503" }),
        makeChapter("202", { status: "pending", selected: true })
      ]
    }
  });
  try {
    assert.equal(env.id("retry-failed-label").textContent, "重试 1");
    await env.id("retry-failed-btn").fire("click");
    await env.flush();

    assert.deepEqual(env.visits, [`${DL_HOST}/201.zip`]);
    const updates = env.state().updates;
    assert.equal(updates[0].status, "downloaded");
    assert.equal(updates[1].status, "pending", "未请求重试的待处理项必须保持 pending");
    assert.equal(updates[1].selected, true, "待处理项原有勾选态必须保留");
  } finally {
    env.cleanup();
  }
});

test("deleteWatch 仅移除该关注下未完成记录，保留 downloaded 与 ignored 历史", async () => {
  const env = await createSidePanelEnv({
    initial: {
      watches: [{ id: "w1", prefix: "样本漫画", enabled: true }],
      updates: [
        makeChapter("301", { watchId: "w1", status: "pending", selected: true }),
        makeChapter("302", { watchId: "w1", status: "failed", selected: true }),
        makeChapter("303", { watchId: "w1", status: "downloaded", selected: false }),
        makeChapter("304", { watchId: "w1", status: "ignored", selected: false })
      ]
    }
  });
  try {
    const deleteBtn = env.id("watch-list").querySelector('button[data-action="delete"]');
    env.id("watch-list").fire("click", { target: deleteBtn });
    env.id("confirm-ok").fire("click");
    await env.flush();

    assert.equal(env.state().watches.length, 0);
    assert.deepEqual(
      env.state().updates.map((u) => [u.aid, u.status]),
      [["303", "downloaded"], ["304", "ignored"]]
    );
  } finally {
    env.cleanup();
  }
});

test("无修正洗版被忽略后，启动刷新本地漫画库索引也不会复活", async () => {
  const oldFolder = makeMemoryFolder(new Map([["作品 1話.zip", new Uint8Array(VALID_ZIP)]]));
  const libRoot = makeRootDir("漫画库", new Map([["作品", oldFolder]]));
  const env = await createSidePanelEnv({
    library: libRoot,
    initial: {
      watches: [{ id: "w-unc", prefix: "作品", enabled: true }],
      updates: [
        makeChapter("601", {
          watchId: "w-unc",
          comicName: "作品",
          title: "作品 1話 [無修正]",
          status: "ignored",
          selected: false
        })
      ]
    }
  });
  try {
    await env.flush();
    assert.equal(env.state().updates[0].status, "ignored");
    assert.equal(env.state().updates[0].selected, false);
  } finally {
    env.cleanup();
  }
});

test("侧栏忙碌下载期间收到外部存储更新，在任务结束后自动重读同步", async () => {
  let releaseFetch;
  const fetchStarted = new Promise((resolve) => {
    releaseFetch = resolve;
  });
  let finishFetch;
  const fetchGate = new Promise((resolve) => {
    finishFetch = resolve;
  });
  const env = await createSidePanelEnv({
    initial: {
      updates: [
        makeChapter("701", { status: "pending", selected: true }),
        makeChapter("702", { status: "pending", selected: false })
      ]
    },
    mockFetch: async () => {
      releaseFetch();
      await fetchGate;
      return new Response(VALID_ZIP, {
        headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
      });
    }
  });
  try {
    const dlPromise = env.id("download-selected-btn").fire("click");
    await fetchStarted;

    // 侧栏正忙于下载 701 时，后台完成了 702 的一键下载
    await env.externalWrite((latest) => {
      latest.updates[1].status = "downloaded";
      latest.updates[1].selected = false;
      latest.updates[1].filePath = "样本漫画/样本漫画 702話.zip";
    });
    finishFetch();
    await dlPromise;
    await env.flush();

    assert.deepEqual(env.state().updates.map((u) => u.status), ["downloaded", "downloaded"]);
    assert.equal(env.id("pending-count").textContent, 0, "任务结束后应已同步外部完成的记录");
  } finally {
    env.cleanup();
  }
});

test("侧栏复查已知合集缺 #ch-wrap 时回退 act=chapters，且单个合集失败不中断其余关注项", async () => {
  const libRoot = makeRootDir("漫画库");
  const env = await createSidePanelEnv({
    library: libRoot,
    initial: {
      watches: [
        {
          id: "bad-col",
          prefix: "损坏合集",
          enabled: true,
          isCollection: true,
          baselineAid: "800",
          collectionBaselineChapterIds: []
        },
        {
          id: "good-col",
          prefix: "正常合集",
          enabled: true,
          isCollection: true,
          baselineAid: "801",
          collectionBaselineChapterIds: ["8011"]
        }
      ]
    },
    mockFetch: async (url) => {
      if (url.includes("aid-800")) return new Response("error", { status: 503 });
      if (url.includes("aid-801")) {
        return new Response(`<title>正常合集</title><a class="ads" href="${DL_HOST}/801.zip">dl</a>`);
      }
      if (url.includes("act=chapters") && url.includes("sid=801")) {
        return new Response(JSON.stringify({
          code: 0,
          sid: "801",
          total: 1,
          page: 1,
          limit: 30,
          list: [{ id: "8012", name: "正常合集 2話", dl2: `${DL_HOST}/8012.zip` }]
        }));
      }
      // 栏目页（bad-col 未到达基线时会继续扫，返回空列表或包含 800）
      return new Response(`<li class="gallary_item"><div class="title"><a href="/photos-index-aid-800.html" title="损坏合集">损坏合集</a></div></li>`);
    }
  });
  try {
    await env.id("scan-btn").fire("click");
    await env.flush();
    assert.ok(
      env.state().updates.some((u) => u.recordKey === "bundle:801:8012"),
      "已知合集缺 #ch-wrap 时侧栏应回退章节接口并成功入队子章"
    );
    assert.ok(
      env.state().activity.some((a) => a.level === "error" && a.message.includes("损坏合集")),
      "失败的单个合集应单独记录错误且不影响其余合集"
    );
  } finally {
    env.cleanup();
  }
});

test("单次手动检查共享 collectionCache，同一父合集仅请求一次下载页", async () => {
  const parent = "700";
  const title = "共享缓存合集";
  const downloadUrl = `${SITE}/download-index-aid-${parent}.html`;
  const snapshot = {
    url: `${SITE}/albums-index-cate-20.html`,
    albums: [{ aid: parent, title, isCollection: true, url: `${SITE}/photos-index-aid-${parent}.html` }]
  };
  const collectionHtml = `<div id="ch-wrap" data-sid="${parent}" data-total="1" data-limit="30">
    <div class="ch-row"><a class="ch-info" href="/download-index-aid-701.html?s=${parent}">
    <span class="ch-name">${title} 1話</span></a>
    <a class="ch-dl2" href="${DL_HOST}/701.zip">下载</a></div></div>`;
  const env = await createSidePanelEnv({
    snapshot,
    library: makeRootDir("漫画库"),
    initial: {
      watches: [{
        id: "col-cache",
        prefix: title,
        enabled: true,
        isCollection: true,
        baselineAid: parent,
        collectionBaselineChapterIds: ["701"]
      }]
    },
    mockFetch: async (url) => {
      assert.equal(url, downloadUrl);
      return new Response(collectionHtml);
    }
  });
  try {
    env.visits.length = 0;
    await env.id("scan-btn").fire("click");
    await env.flush();
    assert.deepEqual(env.visits, [downloadUrl], "单次手动检查内同一父合集只应请求一次下载页");
    assert.equal(env.state().updates[0].recordKey, "bundle:700:701");
  } finally {
    env.cleanup();
  }
});

test("global 基线在第 1 页到达后直接原子升级为 series，且不对普通单话多发下载页请求", async () => {
  const env = await createSidePanelEnv({
    library: makeRootDir("漫画库"),
    initial: {
      watches: [{
        id: "w-global",
        prefix: "稀有漫画",
        enabled: true,
        baselineAid: "384588",
        baselineKind: "global",
        baselineTitle: "其他作品 10話"
      }]
    },
    mockFetch: async (url) => {
      assert.equal(url, `${SITE}/albums-index-cate-20.html`, "普通单话升级基线不应多发下载页或第 2 页请求");
      return new Response(`<ul>
        <li class="gallary_item"><div class="title"><a href="/photos-index-aid-385000.html" title="稀有漫画 1話">稀有漫画 1話</a></div></li>
        <li class="gallary_item"><div class="title"><a href="/photos-index-aid-384588.html" title="其他作品 10話">其他作品 10話</a></div></li>
      </ul>`);
    }
  });
  try {
    env.visits.length = 0;
    await env.id("scan-btn").fire("click");
    await env.flush();
    assert.deepEqual(env.visits, [`${SITE}/albums-index-cate-20.html`]);
    const watch = env.state().watches[0];
    assert.equal(watch.baselineKind, "series");
    assert.equal(watch.baselineAid, "385000");
    assert.equal(watch.baselineTitle, "稀有漫画 1話");
    assert.equal(env.state().updates[0].aid, "385000");
  } finally {
    env.cleanup();
  }
});

test("标签第 1 页无 page-1- 前缀时直接复用当前快照，且不重复抓取第 1 页", async () => {
  const tagUrlNoPage1 = `${SITE}/albums-index-tag-%E4%BA%BA%E5%A6%BB%E7%8D%B5%E4%BA%BA.html`;
  const snapshot = {
    url: tagUrlNoPage1,
    title: "标签页",
    albums: [{ aid: "4100", title: "人妻獵人 10話", url: `${SITE}/photos-index-aid-4100.html`, isCollection: false }]
  };
  const env = await createSidePanelEnv({
    snapshot,
    library: makeRootDir("漫画库"),
    mockFetch: async (url) => {
      if (url.includes("download-index-aid-4100")) {
        return new Response(`<title>人妻獵人 10話.zip</title><a class="ads" href="${DL_HOST}/4100.zip">dl</a>`);
      }
      // 第 2 页无条目触发停止
      assert.ok(!url.includes("page-1-"), `不应重复请求标签第 1 页：${url}`);
      return new Response("<html></html>");
    }
  });
  try {
    env.id("watch-prefix-input").value = "人妻獵人";
    await env.id("watch-form").fire("submit");
    await env.flush();
    assert.ok(env.visits.every((u) => !u.includes("page-1-")), "标签第 1 页应直接复用快照");
    assert.equal(env.state().watches.length, 1);
    assert.equal(env.state().updates[0].aid, "4100");
  } finally {
    env.cleanup();
  }
});

test("readCurrentPageSnapshot 放行主页、/albums 前缀与 /search/ 页面", async () => {
  const appSource = await readFile(new URL("../update-scan.js", import.meta.url), "utf8");
  const start = appSource.indexOf("func: () => {");
  const end = appSource.indexOf("\n    }\n  });\n  const snapshot =", start);
  assert.ok(start !== -1 && end > start, "应找到 readCurrentPageSnapshot 注入函数");
  const injectedBody = appSource.slice(start + "func: () => {".length, end);
  const runSnapshot = (pathname) => {
    const fakeLocation = { hostname: "www.wnacg.com", pathname, href: `${SITE}${pathname}` };
    const fakeDoc = {
      title: "搜索结果",
      querySelector: () => null,
      querySelectorAll: () => [{
        querySelector: (sel) => sel.includes("photos-index-aid")
          ? { getAttribute: (k) => k === "href" ? "/photos-index-aid-9001.html" : "搜索漫画 1話", textContent: "搜索漫画 1話" }
          : null,
        querySelectorAll: () => []
      }]
    };
    return new Function("location", "document", injectedBody)(fakeLocation, fakeDoc);
  };
  assert.equal(runSnapshot("/").albums[0].aid, "9001");
  assert.equal(runSnapshot("/albums.html").albums[0].aid, "9001");
  assert.equal(runSnapshot("/albums-index-cate-20.html").albums[0].aid, "9001");
  assert.equal(runSnapshot("/search/?q=test").albums[0].aid, "9001");
  assert.equal(runSnapshot("/users-login.html"), null);
});

test("默认折叠分组惰性渲染 0 行，全选不重建折叠隐藏行，展开后复选框状态准确", async () => {
  const chapters = Array.from({ length: 120 }, (_, i) => makeChapter(String(400 + i)));
  const env = await createSidePanelEnv({
    initial: { updates: chapters }
  });
  try {
    const list = env.id("updates-list");
    const groupToggleBefore = list.querySelector(".update-group-toggle");
    const rowsContainer = list.querySelector(".update-group-rows");
    assert.equal(rowsContainer.hidden, true);
    assert.equal(list.querySelectorAll(".update-row").length, 0, "折叠分组初始不得创建任何隐藏行节点");

    // 切换全选为取消勾选：不重建组头节点、不创建任何折叠隐藏行
    const selectAll = env.id("select-all-updates");
    selectAll.checked = false;
    selectAll.fire("change");
    await env.flush();

    assert.equal(list.querySelector(".update-group-toggle"), groupToggleBefore, "全选不得重建组头节点导致焦点丢失");
    assert.equal(list.querySelectorAll(".update-row").length, 0, "全选切换后折叠分组仍应为 0 行");
    assert.equal(env.id("selection-count").textContent, "已选 0 / 120");

    // 点击展开后才惰性渲染 120 行，且所有复选框反映最新未勾选状态
    list.fire("click", { target: groupToggleBefore });
    const rowsAfterExpand = list.querySelectorAll(".update-row");
    assert.equal(rowsAfterExpand.length, 120);
    assert.ok(list.querySelectorAll(".update-checkbox").every((cb) => cb.checked === false));

    // 已展开状态下再次全选：直接同步已有复选框而不替换行节点
    selectAll.checked = true;
    selectAll.fire("change");
    await env.flush();
    assert.deepEqual(list.querySelectorAll(".update-row"), rowsAfterExpand, "全选应原地更新已展开行复选框");
    assert.ok(list.querySelectorAll(".update-checkbox").every((cb) => cb.checked === true));
  } finally {
    env.cleanup();
  }
});

test("0 关注启动自动切至关注视图，且双目录均已授权时抽屉保持收起无闪烁", async () => {
  const libRoot = makeRootDir("漫画库");
  const env = await createSidePanelEnv({ library: libRoot });
  try {
    assert.equal(globalThis.document.body.dataset.activeView, "watches");
    assert.equal(globalThis.document.body.dataset.dirOpen, "false");
    assert.equal(env.id("directory-drawer").hidden, true);
    assert.equal(env.id("updates-empty-cta").hidden, false);
  } finally {
    env.cleanup();
  }
});

test("handleWatchSubmit 抓页中途报错时不污染内存 watches，无长度下载不画假 100% 进度", async () => {
  const tagUrl = `${SITE}/albums-index-tag-test.html`;
  const snapshot = {
    url: tagUrl,
    title: "标签页",
    albums: [{ aid: "5001", title: "测试新漫 1話", url: `${SITE}/photos-index-aid-5001.html`, isCollection: false }]
  };
  let failPage2 = true;
  const env = await createSidePanelEnv({
    snapshot,
    library: makeRootDir("漫画库"),
    mockFetch: async (url) => {
      if (url.includes("download-index-aid-5001")) {
        return new Response(`<title>测试新漫 1話.zip</title><a class="ads" href="${DL_HOST}/5001.zip">dl</a>`);
      }
      if (failPage2) return new Response("boom", { status: 503 });
      return new Response("<html></html>");
    }
  });
  try {
    env.id("watch-prefix-input").value = "测试新漫";
    await env.id("watch-form").fire("submit");
    await env.flush();
    assert.equal(env.state().watches.length, 0, "中途失败时不得写入关注项");
    assert.equal(env.state().updates.length, 0, "中途失败时不得半提交候选记录");

    // 恢复网络后重试同一前缀，不应误报“该标题前缀已在关注列表中”
    failPage2 = false;
    await env.id("watch-form").fire("submit");
    await env.flush();
    assert.equal(env.state().watches.length, 1);
  } finally {
    env.cleanup();
  }

  // 无 Content-Length 下载单文件时，写入中进度条不得达到 100%
  const progressWidths = [];
  let releaseSecondChunk;
  const envDl = await createSidePanelEnv({
    initial: { updates: [makeChapter("810", { status: "pending", selected: true })] },
    mockFetch: async () => {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(VALID_ZIP.subarray(0, 10));
          await new Promise((resolve) => { releaseSecondChunk = resolve; });
          controller.enqueue(VALID_ZIP.subarray(10));
          controller.close();
        }
      });
      return new Response(stream, { headers: { "content-type": "application/zip" } });
    }
  });
  try {
    const dlPromise = envDl.id("download-selected-btn").fire("click");
    for (let i = 0; i < 50 && !releaseSecondChunk; i += 1) await setImmediate();
    progressWidths.push(envDl.id("scan-progress-bar").style.width);
    assert.notEqual(progressWidths[0], "100%", "无 Content-Length 时下载中途绝不能画成假 100%");
    releaseSecondChunk();
    await dlPromise;
    await envDl.flush();
    assert.equal(envDl.state().updates[0].status, "downloaded");
  } finally {
    envDl.cleanup();
  }
});

test("Side Panel 冷启动消费 session intent、热态响应实时消息并同步 wnacgDirSummaryV1", async () => {
  const libFolder = makeMemoryFolder(new Map([["样本漫画 1話.zip", new Uint8Array(VALID_ZIP)]]));
  const libRoot = makeRootDir("漫画库", new Map([["样本漫画", libFolder]]));
  const tabsById = new Map([
    [42, { id: 42, url: `${SITE}/albums-index-cate-20.html` }],
    [99, { id: 99, url: "https://example.com/other" }]
  ]);
  const env = await createSidePanelEnv({
    initialSession: {
      wnacgSidePanelIntent: {
        intent: "download",
        prefix: "",
        sourceTabId: 42,
        createdAt: Date.now()
      }
    },
    tabsById,
    library: libRoot,
    snapshot: (tabId) => ({
      url: `${SITE}/albums-index-cate-20.html`,
      title: `tab-${tabId}`,
      albums: [{ aid: "901", title: "样本漫画 901話", url: `${SITE}/photos-index-aid-901.html`, isCollection: false }]
    }),
    initial: {
      watches: [{ id: "w1", prefix: "样本漫画", enabled: true }],
      updates: [makeChapter("901", { status: "pending", selected: true })]
    }
  });
  try {
    // 1. 原生 Side Panel 优先使用当前窗口活动标签页，冷启动自动消费并移除 wnacgSidePanelIntent
    assert.equal(env.body.dataset.surface, undefined);
    assert.equal(env.executedTabIds[0], 1, "原生 Side Panel 应优先向 currentWindow 活动 wnACG 标签页执行快照");
    assert.equal(env.session().wnacgSidePanelIntent, undefined, "冷启动读取意图后必须立即从 session 移除");
    assert.equal(env.id("panel-intent-banner").hidden, false);
    assert.match(env.id("panel-intent-text").textContent, /已选中 1 个章节/);
    assert.match(env.id("panel-intent-text").textContent, /右侧侧栏/);
    assert.equal(env.id("download-selected-btn").classList.contains("is-intent-highlight"), true);

    // 2. 轻量目录摘要同步到 wnacgDirSummaryV1，且绝不污染 wnacgStateV1
    const summary = env.storageKey("wnacgDirSummaryV1");
    assert.equal(summary.library.name, "漫画库");
    assert.equal(summary.library.permission, "granted");
    assert.equal(summary.library.archiveCount, 1);
    assert.equal(summary.save.name, "保存目录");
    assert.equal(summary.save.permission, "granted");
    assert.equal(summary.busy, false);
    assert.equal(env.state().wnacgDirSummaryV1, undefined);

    // 3. 侧栏已打开时接收实时 WNACG_SIDE_PANEL_INTENT 切换为 add-watch 与 verify-dirs，并清理残留 session
    await env.dispatchRuntimeMessage({
      type: "WNACG_SIDE_PANEL_INTENT",
      intent: "add-watch",
      prefix: "秘密教学",
      sourceTabId: 42,
      createdAt: Date.now()
    });
    await env.flush();
    assert.equal(env.session().wnacgSidePanelIntent, undefined, "实时消息消费后应同步清理 session 备份");
    assert.equal(env.body.dataset.activeView, "watches");
    assert.equal(env.id("watch-prefix-input").value, "秘密教学");
    assert.match(env.id("panel-intent-text").textContent, /秘密教学/);

    await env.dispatchRuntimeMessage({
      type: "WNACG_SIDE_PANEL_INTENT",
      intent: "verify-dirs",
      createdAt: Date.now()
    });
    await env.flush();
    assert.equal(env.body.dataset.dirOpen, "true");
    assert.equal(env.id("directory-drawer").hidden, false);

    // 4. 在意图引导下完成下载后，横幅转为成功可关提示且点击收起可隐藏
    await env.id("download-selected-btn").fire("click");
    await env.flush();
    assert.equal(env.state().updates[0].status, "downloaded");
    assert.equal(env.storageKey("wnacgDirSummaryV1").busy, false);
    assert.equal(env.id("panel-intent-banner").dataset.tone, "success");
    assert.match(env.id("panel-intent-text").textContent, /关闭右侧侧栏/);

    env.id("panel-intent-dismiss").fire("click");
    assert.equal(env.id("panel-intent-banner").hidden, true);
  } finally {
    env.cleanup();
  }

  // 5. 超过 30 秒的陈旧 session intent 在冷启动时应被清理并忽略
  const staleEnv = await createSidePanelEnv({
    initialSession: {
      wnacgSidePanelIntent: {
        intent: "scan",
        prefix: "",
        sourceTabId: 42,
        createdAt: Date.now() - 60_000
      }
    },
    tabsById
  });
  try {
    assert.equal(staleEnv.session().wnacgSidePanelIntent, undefined, "过期意图应被清理");
    assert.equal(staleEnv.id("panel-intent-banner").hidden, true, "过期意图不得弹出引导横幅");
  } finally {
    staleEnv.cleanup();
  }

  // 6. 当前活动标签非 wnACG 时，允许回退到 session intent 携带的合法 wnACG sourceTabId；非法域名则忽略
  const fallbackEnv = await createSidePanelEnv({
    activeTabUrl: "https://example.com/other",
    initialSession: {
      wnacgSidePanelIntent: {
        intent: "scan",
        sourceTabId: 42,
        createdAt: Date.now()
      }
    },
    tabsById
  });
  try {
    assert.equal(fallbackEnv.executedTabIds[0], 42, "活动标签非 wnACG 时应安全回退至合法 wnACG sourceTabId");
  } finally {
    fallbackEnv.cleanup();
  }

  const unsafeFallbackEnv = await createSidePanelEnv({
    activeTabUrl: "https://example.com/other",
    initialSession: {
      wnacgSidePanelIntent: {
        intent: "scan",
        sourceTabId: 99,
        createdAt: Date.now()
      }
    },
    tabsById
  });
  try {
    assert.equal(unsafeFallbackEnv.executedTabIds[0], 1, "非 wnACG 的 sourceTabId 不得被回退执行");
  } finally {
    unsafeFallbackEnv.cleanup();
  }
});

test("Check(intent=scan) 在漫画库已授权时冷启动与热态消息均自动触发检查更新，无需第二次点击", async () => {
  const categoryPageHtml = `<ul>
    <li class="gallary_item"><div class="title"><a href="/photos-index-aid-9502.html" title="自动扫描漫 2話">自动扫描漫 2話</a></div></li>
    <li class="gallary_item"><div class="title"><a href="/photos-index-aid-9500.html" title="自动扫描漫 1話">自动扫描漫 1話</a></div></li>
  </ul>`;
  let pageHits = 0;
  const libRoot = makeRootDir("漫画库");

  // 1. 冷启动：wnacgSidePanelIntent 为 scan 且漫画库已 granted -> 自动开始并完成检查
  const coldEnv = await createSidePanelEnv({
    library: libRoot,
    initialSession: {
      wnacgSidePanelIntent: {
        intent: "scan",
        prefix: "",
        sourceTabId: 1,
        createdAt: Date.now()
      }
    },
    initial: {
      watches: [{
        id: "w-auto",
        prefix: "自动扫描漫",
        enabled: true,
        baselineAid: "9500",
        baselineKind: "series",
        baselineTitle: "自动扫描漫 1話"
      }]
    },
    mockFetch: async (url) => {
      assert.equal(url, `${SITE}/albums-index-cate-20.html`);
      pageHits += 1;
      return new Response(categoryPageHtml);
    }
  });
  try {
    await coldEnv.flush();
    assert.equal(pageHits, 1, "冷启动收到 scan 意图且已授权时应自动发起扫描");
    assert.equal(coldEnv.state().updates.length, 1);
    assert.equal(coldEnv.state().updates[0].aid, "9502");
    assert.equal(coldEnv.id("directory-drawer").hidden, true);
    assert.equal(coldEnv.id("panel-intent-action").hidden, true);
    assert.equal(coldEnv.id("panel-intent-banner").dataset.tone, "success");

    // 2. 热态：侧栏保持打开时再次收到 WNACG_SIDE_PANEL_INTENT(scan) -> 立即再次自动扫描
    await coldEnv.dispatchRuntimeMessage({
      type: "WNACG_SIDE_PANEL_INTENT",
      intent: "scan",
      prefix: "",
      sourceTabId: 1,
      createdAt: Date.now()
    });
    await coldEnv.flush();
    assert.equal(pageHits, 2, "热态收到 scan 意图且已授权时应自动再次发起扫描");
    assert.equal(coldEnv.storageKey("wnacgDirSummaryV1").busy, false);
  } finally {
    coldEnv.cleanup();
  }
});

test("Check(intent=scan) 在漫画库为 prompt 时不无手势请求权限，点击一键按钮或重新授权后立即继续检查更新", async () => {
  const categoryHtml = `<ul>
    <li class="gallary_item"><div class="title"><a href="/photos-index-aid-9602.html" title="一键授权漫 2話">一键授权漫 2話</a></div></li>
    <li class="gallary_item"><div class="title"><a href="/photos-index-aid-9600.html" title="一键授权漫 1話">一键授权漫 1話</a></div></li>
  </ul>`;

  function makePromptHandle(name) {
    let permission = "prompt";
    const requestModes = [];
    const handle = {
      name,
      requestModes,
      setPermission(next) { permission = next; },
      async queryPermission() { return permission; },
      async requestPermission(opts) {
        requestModes.push(opts?.mode);
        permission = "granted";
        return "granted";
      },
      async getDirectoryHandle() {
        throw Object.assign(new Error("not found"), { name: "NotFoundError" });
      }
    };
    return handle;
  }

  // 1. 经由横幅主按钮 #panel-intent-action：1 次点击完成授权并自动继续扫描
  const libA = makePromptHandle("只读漫画库");
  const envA = await createSidePanelEnv({
    library: libA,
    initialSession: {
      wnacgSidePanelIntent: { intent: "scan", sourceTabId: 1, createdAt: Date.now() }
    },
    initial: {
      watches: [{
        id: "w-p1",
        prefix: "一键授权漫",
        enabled: true,
        baselineAid: "9600",
        baselineKind: "series",
        baselineTitle: "一键授权漫 1話"
      }]
    },
    mockFetch: async () => new Response(categoryHtml)
  });
  try {
    await envA.flush();
    assert.deepEqual(libA.requestModes, [], "冷启动无用户手势时绝不得调用 requestPermission");
    assert.equal(envA.visits.length, 0, "未授权前不应发起站点扫描");
    assert.equal(envA.id("directory-drawer").hidden, false);
    assert.equal(envA.id("panel-intent-action").hidden, false);
    assert.equal(envA.id("panel-intent-action").textContent, "授权漫画库并检查更新");
    assert.match(envA.id("panel-intent-text").textContent, /漫画库读取后将自动开始检查更新/);

    await envA.id("panel-intent-action").fire("click");
    await envA.flush();
    assert.deepEqual(libA.requestModes, ["read"], "独立漫画库应仅申请只读 read 权限且只弹窗一次");
    assert.equal(envA.visits.length, 1, "授权成功后必须立刻自动执行检查更新，无需第二次点击");
    assert.equal(envA.state().updates[0].aid, "9602");
    const archive = envA.session().wnacgLocalArchiveSessionCache;
    assert.deepEqual(archive.coveredPrefixes, ["一键授权漫"]);
    assert.equal(envA.storageKey("wnacgDirSummaryV1").sessionIndexReady, true);
    assert.equal(envA.id("directory-drawer").hidden, true, "授权并开扫后应自动收起目录抽屉");
    assert.equal(envA.id("panel-intent-action").hidden, true);
    assert.equal(envA.id("panel-intent-banner").dataset.tone, "success");
  } finally {
    envA.cleanup();
  }

  // 2. 经由目录抽屉中的 #choose-library-btn（「重新授权」）：同样在授权后立即自动继续扫描
  const libB = makePromptHandle("独立漫画库B");
  const envB = await createSidePanelEnv({
    library: libB,
    initialSession: {
      wnacgSidePanelIntent: { intent: "scan", sourceTabId: 1, createdAt: Date.now() }
    },
    initial: {
      watches: [{
        id: "w-p2",
        prefix: "一键授权漫",
        enabled: true,
        baselineAid: "9600",
        baselineKind: "series",
        baselineTitle: "一键授权漫 1話"
      }]
    },
    mockFetch: async () => new Response(categoryHtml)
  });
  try {
    await envB.flush();
    assert.deepEqual(libB.requestModes, []);
    await envB.id("choose-library-btn").fire("click");
    await envB.flush();
    assert.deepEqual(libB.requestModes, ["read"]);
    assert.equal(envB.visits.length, 1, "点击「重新授权」后也应直接续接待执行的检查更新");
    assert.equal(envB.state().updates[0].aid, "9602");
    assert.equal(envB.id("directory-drawer").hidden, true);
  } finally {
    envB.cleanup();
  }

  // 3. 漫画库为 missing 时，点击「选择漫画库并检查更新」调起选择器并在选完后直接检查更新
  const pickerCalls = [];
  const pickedLib = makeRootDir("新选漫画库");
  const envMissing = await createSidePanelEnv({
    library: null,
    showDirectoryPicker: async (opts) => {
      pickerCalls.push(opts?.mode);
      return pickedLib;
    },
    initialSession: {
      wnacgSidePanelIntent: { intent: "scan", sourceTabId: 1, createdAt: Date.now() }
    },
    initial: {
      watches: [{
        id: "w-miss",
        prefix: "一键授权漫",
        enabled: true,
        baselineAid: "9600",
        baselineKind: "series",
        baselineTitle: "一键授权漫 1話"
      }]
    },
    mockFetch: async () => new Response(categoryHtml)
  });
  try {
    await envMissing.flush();
    assert.deepEqual(pickerCalls, [], "无用户手势时绝不得调用 showDirectoryPicker");
    assert.equal(envMissing.id("panel-intent-action").textContent, "选择漫画库并检查更新");
    await envMissing.id("panel-intent-action").fire("click");
    await envMissing.flush();
    assert.deepEqual(pickerCalls, ["read"]);
    assert.equal(envMissing.visits.length, 1);
    assert.equal(envMissing.state().updates[0].aid, "9602");
  } finally {
    envMissing.cleanup();
  }
});

test("漫画库与保存目录指向同一目录时，保存目录拒写也能在只读授权后立即扫描", async () => {
  // 模拟同一物理文件夹在 IndexedDB 中保存的两个句柄（Chrome 对同路径 readwrite 授权后 read 自动为 granted）
  let sharedRead = "prompt";
  const sharedWrite = "denied";
  const prompts = [];
  const makeSharedHandle = (tag) => ({
    name: "Downloads",
    async isSameEntry(other) { return Boolean(other && other.name === "Downloads"); },
    async queryPermission(opts) {
      return opts?.mode === "readwrite" ? sharedWrite : sharedRead;
    },
    async requestPermission(opts) {
      prompts.push(`${tag}:${opts?.mode}`);
      if (opts?.mode === "readwrite") return "denied";
      sharedRead = "granted";
      return "granted";
    },
    async getDirectoryHandle() {
      throw Object.assign(new Error("not found"), { name: "NotFoundError" });
    }
  });
  const sharedLib = makeSharedHandle("library");
  const sharedSave = makeSharedHandle("save");

  const env = await createSidePanelEnv({
    library: sharedLib,
    saveRoot: sharedSave,
    initialSession: {
      wnacgSidePanelIntent: { intent: "scan", sourceTabId: 1, createdAt: Date.now() }
    },
    initial: {
      watches: [{
        id: "w-same",
        prefix: "同目录漫",
        enabled: true,
        baselineAid: "9700",
        baselineKind: "series",
        baselineTitle: "同目录漫 1話"
      }]
    },
    mockFetch: async () => new Response(`<ul>
      <li class="gallary_item"><div class="title"><a href="/photos-index-aid-9702.html" title="同目录漫 2話">同目录漫 2話</a></div></li>
      <li class="gallary_item"><div class="title"><a href="/photos-index-aid-9700.html" title="同目录漫 1話">同目录漫 1話</a></div></li>
    </ul>`)
  });
  try {
    await env.flush();
    assert.deepEqual(prompts, []);
    await env.id("panel-intent-action").fire("click");
    await env.flush();

    assert.deepEqual(prompts, ["library:read"]);
    const summary = env.storageKey("wnacgDirSummaryV1");
    assert.equal(summary.library.permission, "granted");
    assert.equal(summary.save.permission, "denied");
    assert.equal(env.visits.length, 1);
    assert.equal(env.state().updates[0].aid, "9702");
  } finally {
    env.cleanup();
  }
});

test("热态自动扫描期间若 Chrome 权限已回退为 prompt，安全退回一键授权横幅且不无手势弹窗", async () => {
  let perm = "granted";
  let requestCalled = 0;
  const lib = {
    name: "漫画库",
    async queryPermission() { return perm; },
    async requestPermission() {
      requestCalled += 1;
      throw Object.assign(new Error("SecurityError"), { name: "SecurityError" });
    },
    async getDirectoryHandle() {
      throw Object.assign(new Error("not found"), { name: "NotFoundError" });
    }
  };
  const env = await createSidePanelEnv({
    library: lib,
    initial: {
      watches: [{
        id: "w-revoked",
        prefix: "回退漫",
        enabled: true,
        baselineAid: "9800",
        baselineKind: "series",
        baselineTitle: "回退漫 1話"
      }]
    }
  });
  try {
    await env.flush();
    // 模拟用户在浏览器设置中撤销权限后，再次从浮窗点击 Check
    perm = "prompt";
    await env.dispatchRuntimeMessage({
      type: "WNACG_SIDE_PANEL_INTENT",
      intent: "scan",
      sourceTabId: 1,
      createdAt: Date.now()
    });
    await env.flush();

    assert.equal(requestCalled, 0, "自动触发扫描不得在无手势上下文下调用 requestPermission");
    assert.equal(env.id("panel-intent-banner").dataset.tone, "warning");
    assert.equal(env.id("panel-intent-action").hidden, false);
    assert.equal(env.id("panel-intent-action").textContent, "授权漫画库并检查更新");
    assert.equal(env.storageKey("wnacgDirSummaryV1").busy, false);
  } finally {
    env.cleanup();
  }
});

test("侧栏首次读取为空时接收迟到的 session 意图，重复广播只扫描一次且保留其他窗口的请求", async () => {
  const env = await createSidePanelEnv({
    library: makeRootDir("漫画库"),
    initial: { watches: [{ id: "w", prefix: "迟到漫画", enabled: true, baselineAid: "100", baselineKind: "series" }] },
    mockFetch: async () => new Response(`<li class="gallary_item"><div class="title"><a href="/photos-index-aid-101.html">迟到漫画 2話</a></div></li><li class="gallary_item"><div class="title"><a href="/photos-index-aid-100.html">迟到漫画 1話</a></div></li>`)
  });
  try {
    assert.equal(env.visits.length, 0);
    const late = makePanelIntent({ intent: "scan", sourceTabId: 1, createdAt: Date.now() });
    const other = makePanelIntent({ ...late, windowId: 99, requestId: "other-window" });
    await chrome.storage.session.set({ [INTENT_KEY]: [other, late] });
    await env.flush();
    await env.dispatchRuntimeMessage({ type: "WNACG_SIDE_PANEL_INTENT", ...late });
    await env.flush();
    assert.equal(env.visits.length, 1);
    assert.ok(env.state().lastScanAt);
    assert.equal(env.state().updates[0].aid, "101");
    assert.deepEqual(env.session()[INTENT_KEY], [other]);
  } finally {
    env.cleanup();
  }
});

test("保存目录授权尚未完成时收到 Check，漫画库只读扫描立即完成", async () => {
  let finishSaveRequest;
  const saveRoot = makeRootDir("保存目录");
  saveRoot.queryPermission = async () => "prompt";
  saveRoot.requestPermission = () => new Promise((resolve) => { finishSaveRequest = resolve; });
  const env = await createSidePanelEnv({
    library: makeRootDir("漫画库"), saveRoot,
    initial: { watches: [{ id: "w", prefix: "忙碌漫画", enabled: true, baselineAid: "100", baselineKind: "series" }] },
    mockFetch: async () => new Response(`<li class="gallary_item"><div class="title"><a href="/photos-index-aid-101.html">忙碌漫画 2話</a></div></li><li class="gallary_item"><div class="title"><a href="/photos-index-aid-100.html">忙碌漫画 1話</a></div></li>`)
  });
  try {
    const authorizing = env.id("choose-directory-btn").fire("click");
    await env.flush();
    assert.equal(typeof finishSaveRequest, "function");
    await env.dispatchRuntimeMessage({ type: "WNACG_SIDE_PANEL_INTENT", intent: "scan", createdAt: Date.now() });
    await env.flush();
    assert.equal(env.visits.length, 1);
    assert.ok(env.state().lastScanAt);
    finishSaveRequest("granted");
    await authorizing;
    await env.flush();
    assert.equal(env.visits.length, 1);
  } finally {
    env.cleanup();
  }
});

test("会话快照中的唯一旧档在真实目录变得有歧义时仍写入新版并保留旧档", async () => {
  const comicName = "快照洗版漫";
  const original = `${comicName} 2話.zip`;
  const second = `${comicName} 第2話.zip`;
  const files = new Map([[original, new Uint8Array(VALID_ZIP)]]);
  const library = makeRootDir("漫画库", new Map([[comicName, makeMemoryFolder(files)]]));
  const env = await createSidePanelEnv({
    library,
    initial: {
      watches: [{ id: "w", prefix: comicName, enabled: true }],
      updates: [makeChapter("901", {
        watchId: "w", comicName, title: `${comicName} 2話 [無修正]`, zipUrl: `${DL_HOST}/901.zip`
      })]
    }
  });
  try {
    assert.equal(env.state().updates[0].replacement.fileName, original);
    assert.equal(env.storageKey("wnacgDirSummaryV1").sessionIndexReady, true);
    files.set(second, new Uint8Array(VALID_ZIP));
    await env.id("download-selected-btn").fire("click");
    await env.flush();
    assert.equal(env.state().updates[0].status, "downloaded");
    assert.equal(files.has(original), true);
    assert.equal(files.has(second), true);
    assert.match(env.state().updates[0].replacementCleanupError, /本地文件与检查结果不一致/);
    assert.equal(env.storageKey("wnacgDirSummaryV1").sessionIndexReady, false);
  } finally {
    env.cleanup();
  }
});

test("侧栏刷新本地磁盘重建 ZIP 索引，不请求写权限或访问站点", async () => {
  const prefix = "磁盘刷新漫";
  const files = new Map([[`${prefix} 1話.zip`, new Uint8Array(VALID_ZIP)]]);
  const library = makeRootDir("漫画库", new Map([[prefix, makeMemoryFolder(files)]]));
  const env = await createSidePanelEnv({ library, initial: { watches: [{ id: "w", prefix, enabled: true }] } });
  try {
    const before = env.session().wnacgLocalArchiveSessionCache;
    assert.equal(before.archiveCount, 1);
    files.set(`${prefix} 2話.zip`, new Uint8Array(VALID_ZIP));
    await env.dispatchRuntimeMessage({ type: "WNACG_SIDE_PANEL_INTENT", intent: "refresh-index", createdAt: Date.now() });
    await env.flush();
    assert.equal(env.id("panel-intent-action").textContent, "读取漫画库并刷新索引");
    await env.id("panel-intent-action").fire("click");
    await env.flush();
    const after = env.session().wnacgLocalArchiveSessionCache;
    assert.notEqual(after.directoryRevision, before.directoryRevision);
    assert.equal(after.archiveCount, 2);
    assert.equal(env.id("panel-intent-banner").dataset.tone, "success");
    assert.deepEqual(env.visits, []);
  } finally {
    env.cleanup();
  }
});

test("侧栏启用与停用本机写入助手在用户手势中请求权限并刷新状态", async () => {
  let permitted = false;
  const reqCalls = [];
  const removeCalls = [];
  const env = await createSidePanelEnv({
    permissions: {
      async request(opts) {
        reqCalls.push(opts);
        permitted = true;
        return true;
      },
      async remove(opts) {
        removeCalls.push(opts);
        permitted = false;
        return true;
      }
    },
    onSendMessage: async (msg) => {
      if (msg?.type === "WNACG_NATIVE_STATUS") {
        return permitted
          ? {
            ok: true,
            permitted: true,
            connected: true,
            mounted: true,
            writable: true,
            libraryDir: "/Volumes/media/comic/R18+/韩漫",
            saveDir: "/Volumes/media/comic/R18+/韩漫",
            error: ""
          }
          : { ok: true, permitted: false, connected: false, mounted: false, writable: false, libraryDir: "", saveDir: "", error: "" };
      }
      return { ok: true };
    }
  });
  try {
    assert.equal(env.id("native-status").textContent, "未启用");
    assert.equal(env.id("toggle-native-btn").textContent.trim(), "启用本地助手");

    await env.id("toggle-native-btn").fire("click");
    await env.flush();
    assert.deepEqual(reqCalls, [{ permissions: ["nativeMessaging"] }]);
    assert.equal(env.id("native-status").textContent, "已挂载 · 可写");
    assert.equal(env.id("native-path").textContent, "/Volumes/media/comic/R18+/韩漫");
    assert.equal(env.id("toggle-native-btn").textContent, "停用");

    await env.id("toggle-native-btn").fire("click");
    await env.flush();
    assert.deepEqual(removeCalls, [{ permissions: ["nativeMessaging"] }]);
    assert.equal(env.id("native-status").textContent, "未启用");
    assert.equal(env.id("toggle-native-btn").textContent, "启用本地助手");
  } finally {
    env.cleanup();
  }
});

test("侧栏在外置盘判定失败时展示助手返回的真实原因，而不是只显示目标路径", async () => {
  const reason = "挂载卷来源与已配置共享不一致。";
  const env = await createSidePanelEnv({
    permissions: { async contains() { return true; } },
    onSendMessage: async (msg) => msg?.type === "WNACG_NATIVE_STATUS"
      ? {
        ok: true, permitted: true, connected: true, mounted: false, writable: false,
        libraryDir: "/Volumes/media/comic/R18+/韩漫", saveDir: "/Volumes/media/comic/R18+/韩漫", error: reason
      }
      : { ok: true }
  });
  try {
    await env.flush();
    assert.equal(env.id("native-status").textContent, "外置盘未挂载");
    assert.equal(env.id("native-path").textContent, reason);
    assert.match(env.id("native-path").title, /\/Volumes\/media\/comic/u);
  } finally {
    env.cleanup();
  }
});

test("侧栏批量下载同主机 Server 2 活跃 ZIP 连接峰值严格为 1 且遵守 400ms 冷却，外层 3 路并发提前预取下载页", async () => {
  const aids = ["701", "702", "703", "704"];
  let fakeNow = 20_000;
  const sleeps = [];
  const pageGates = new Map();
  const zipGates = new Map();
  let activePageFetches = 0;
  let peakPageFetches = 0;
  let activeZipFetches = 0;
  let peakZipFetches = 0;

  setDownloadThrottleTestOverrides({
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    }
  });

  const env = await createSidePanelEnv({
    initial: {
      updates: aids.map((aid) => makeChapter(aid, {
        comicName: "同主机漫画",
        title: `同主机漫画 ${aid}話`,
        zipUrl: null,
        downloadPageUrl: `${SITE}/download-index-aid-${aid}.html`,
        status: "pending",
        selected: true
      }))
    },
    mockFetch: async (url) => {
      const pageMatch = url.match(/download-index-aid-(\d+)\.html/u);
      if (pageMatch) {
        const aid = pageMatch[1];
        activePageFetches += 1;
        peakPageFetches = Math.max(peakPageFetches, activePageFetches);
        const gate = Promise.withResolvers();
        pageGates.set(aid, gate);
        await gate.promise;
        activePageFetches -= 1;
        return new Response(`<a class="ads" href="${DL_HOST}/${aid}.zip">备用下载</a>`, { status: 200 });
      }
      const zipMatch = url.match(/\/(\d+)\.zip/u);
      if (zipMatch) {
        const aid = zipMatch[1];
        activeZipFetches += 1;
        peakZipFetches = Math.max(peakZipFetches, activeZipFetches);
        const gate = Promise.withResolvers();
        zipGates.set(aid, gate);
        await gate.promise;
        activeZipFetches -= 1;
        return new Response(VALID_ZIP, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
        });
      }
      return new Response("", { status: 404 });
    }
  });
  try {
    const dlPromise = env.id("download-selected-btn").fire("click");
    for (let i = 0; i < 80 && pageGates.size < 3; i += 1) await setImmediate();
    assert.equal(peakPageFetches, 3, "外层 3 路并发应同时预取前 3 章下载页 HTML");

    pageGates.get("701").resolve();
    pageGates.get("702").resolve();
    pageGates.get("703").resolve();
    for (let i = 0; i < 80 && zipGates.size < 1; i += 1) await setImmediate();
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(zipGates.size, 1, "同主机只应放行第 1 条 ZIP 连接");
    assert.equal(activeZipFetches, 1);

    zipGates.get("701").resolve();
    for (let i = 0; i < 80 && (!zipGates.has("702") || !pageGates.has("704")); i += 1) await setImmediate();
    assert.equal(peakZipFetches, 1, "同主机活跃 ZIP 连接峰值必须严格为 1");

    pageGates.get("704").resolve();
    zipGates.get("702").resolve();
    for (let i = 0; i < 80 && !zipGates.has("703"); i += 1) await setImmediate();

    zipGates.get("703").resolve();
    for (let i = 0; i < 80 && !zipGates.has("704"); i += 1) await setImmediate();
    zipGates.get("704").resolve();

    await dlPromise;
    await env.flush();
    assert.equal(peakZipFetches, 1, "同主机活跃 ZIP 连接峰值必须严格为 1");
    assert.deepEqual(sleeps, [400, 400, 400], "同主机相邻 4 条 ZIP 间应执行 3 次 400ms 冷却");
    assert.equal(env.state().updates.filter((u) => u.status === "downloaded").length, 4);
    assert.equal(env.storageKey("wnacgDirSummaryV1").busy, false);
  } finally {
    setDownloadThrottleTestOverrides(null);
    env.cleanup();
  }
});

test("侧栏批量下载跨两个 Server 2 子域 5 项活跃连接峰值为 2，锁内标 downloading 并汇总多任务进度", async () => {
  const aids = ["711", "712", "713", "714", "715"];
  const gates = new Map();
  let activeFetches = 0;
  let peakFetches = 0;
  setDownloadThrottleTestOverrides({ hostCooldownMs: 0 });
  const env = await createSidePanelEnv({
    initial: {
      updates: aids.map((aid, idx) => makeChapter(aid, {
        comicName: `并发漫画${(idx % 2) + 1}`,
        title: `并发漫画${(idx % 2) + 1} ${aid}話`,
        zipUrl: `${idx % 2 === 0 ? DL_HOST : DL_HOST_2}/${aid}.zip`,
        status: "pending",
        selected: true
      }))
    },
    mockFetch: async (url) => {
      const aid = url.match(/\/(\d+)\.zip/u)[1];
      activeFetches += 1;
      peakFetches = Math.max(peakFetches, activeFetches);
      const gate = Promise.withResolvers();
      gates.set(aid, gate);
      await gate.promise;
      activeFetches -= 1;
      return new Response(VALID_ZIP, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
      });
    }
  });
  try {
    const dlPromise = env.id("download-selected-btn").fire("click");
    for (let i = 0; i < 80 && gates.size < 2; i += 1) await setImmediate();
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(gates.size, 2, "跨 dl1/dl2 两个 Server 2 子域首批应并发启动 2 项 ZIP 请求");
    assert.equal(activeFetches, 2, "在途跨子域 fetch 并发数应严格为 2");
    assert.equal(peakFetches, 2);
    assert.equal(
      env.state().updates.filter((u) => u.status === "downloading").length,
      3,
      "外层 3 路 worker 应在锁内领取 3 个在途任务"
    );
    assert.equal(env.id("scan-progress-label").textContent, "正在下载 3 项（已完成 0/5）");
    assert.match(env.id("scan-status").textContent, /正在下载 3 项（已完成 0\/5）/);

    gates.get("711").resolve();
    for (let i = 0; i < 80 && !gates.has("713"); i += 1) await setImmediate();
    assert.equal(gates.has("713"), true, "完成 1 项后应补位第 3 项");
    assert.equal(env.id("scan-progress-label").textContent, "正在下载 3 项（已完成 1/5）");

    gates.get("712").resolve();
    for (let i = 0; i < 80 && !gates.has("714"); i += 1) await setImmediate();
    gates.get("713").resolve();
    for (let i = 0; i < 80 && !gates.has("715"); i += 1) await setImmediate();
    gates.get("714").resolve();
    gates.get("715").resolve();

    await dlPromise;
    await env.flush();
    assert.equal(peakFetches, 2);
    assert.equal(env.state().updates.filter((u) => u.status === "downloaded").length, 5);
    assert.equal(env.storageKey("wnacgDirSummaryV1").busy, false);
  } finally {
    setDownloadThrottleTestOverrides(null);
    env.cleanup();
  }
});

test("侧栏批量下载遇 503/429 写前按 Retry-After 与 2s->5s 退避重试，3 次失败报主机名，写盘断流绝不重试", async () => {
  const attempts = new Map();
  const sleeps = [];
  setDownloadThrottleTestOverrides({
    hostCooldownMs: 0,
    random: () => 0.5,
    sleep: async (ms) => { sleeps.push(ms); }
  });
  const env = await createSidePanelEnv({
    initial: {
      updates: [
        makeChapter("721", { comicName: "退避漫画", title: "退避漫画 1話", zipUrl: `${DL_HOST}/721.zip`, selected: true }),
        makeChapter("722", { comicName: "退避漫画", title: "退避漫画 2話", zipUrl: `${DL_HOST}/722.zip`, selected: true }),
        makeChapter("723", { comicName: "退避漫画", title: "退避漫画 3話", zipUrl: `${DL_HOST}/723.zip`, selected: true })
      ]
    },
    mockFetch: async (url) => {
      const aid = url.match(/\/(\d+)\.zip/u)[1];
      const count = (attempts.get(aid) || 0) + 1;
      attempts.set(aid, count);
      if (aid === "721") {
        if (count === 1) return new Response("503", { status: 503, headers: { "retry-after": "4" } });
        if (count === 2) return new Response("429", { status: 429 });
        return new Response(VALID_ZIP, { status: 200, headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) } });
      }
      if (aid === "722") {
        return new Response("503", { status: 503 });
      }
      // 723: 返回 200 并先输出前 10 字节后断流，绝不重试
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(VALID_ZIP.subarray(0, 10));
          controller.error(new Error("侧栏流读取中断"));
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
      });
    }
  });
  try {
    await env.id("download-selected-btn").fire("click");
    await env.flush();

    assert.equal(attempts.get("721"), 3, "721 经 2 次重试后应成功");
    assert.equal(attempts.get("722"), 3, "722 连续 3 次 503 后中止");
    assert.equal(attempts.get("723"), 1, "723 流式写盘中途断流绝不可重试");
    assert.deepEqual(sleeps, [4_000, 5_250, 2_250, 5_250]);

    const rec721 = env.state().updates.find((u) => u.aid === "721");
    const rec722 = env.state().updates.find((u) => u.aid === "722");
    const rec723 = env.state().updates.find((u) => u.aid === "723");
    assert.equal(rec721.status, "downloaded");
    assert.equal(rec722.status, "failed");
    assert.equal(rec722.error, "ZIP 请求失败（HTTP 503，dl1.wn01.download 并发限流）。");
    assert.equal(rec723.status, "failed");
    assert.match(rec723.error, /侧栏流读取中断/);
  } finally {
    setDownloadThrottleTestOverrides(null);
    env.cleanup();
  }
});

test("侧栏同 comicName 写盘与洗版临界区严格串行：防重名覆盖竞态且安全删旧", async () => {
  const comicName = "同漫竞态测试";
  const old3Name = `${comicName} 3話.zip`;
  const old4Name = `${comicName} 4話.zip`;
  const libFiles = new Map([
    [old3Name, new Uint8Array(VALID_ZIP)],
    [old4Name, new Uint8Array(VALID_ZIP)]
  ]);
  const library = makeRootDir("漫画库", new Map([[comicName, makeMemoryFolder(libFiles)]]));

  const savedFiles = new Map();
  let activeWrites = 0;
  let peakWrites = 0;
  const baseSaveFolder = makeMemoryFolder(savedFiles);
  const instrumentedSaveFolder = {
    async getFileHandle(name, opts) {
      const handle = await baseSaveFolder.getFileHandle(name, opts);
      const origCreateWritable = handle.createWritable.bind(handle);
      return {
        ...handle,
        async createWritable() {
          activeWrites += 1;
          peakWrites = Math.max(peakWrites, activeWrites);
          const writable = await origCreateWritable();
          return {
            async write(bytes) {
              // 放大异步写盘窗口，若未按 comicName 串行，并发写入必会重叠加剧并引发同名覆盖
              await new Promise((resolve) => setTimeout(resolve, 15));
              return writable.write(bytes);
            },
            async close() {
              try {
                return await writable.close();
              } finally {
                activeWrites -= 1;
              }
            },
            async abort() {
              try {
                return await writable.abort();
              } finally {
                activeWrites -= 1;
              }
            }
          };
        }
      };
    },
    values: () => baseSaveFolder.values(),
    removeEntry: (name) => baseSaveFolder.removeEntry(name)
  };
  const saveRoot = makeRootDir("保存目录", new Map([[comicName, instrumentedSaveFolder]]));

  let activeFetches = 0;
  let peakFetches = 0;
  const fetchGates = new Map();
  setDownloadThrottleTestOverrides({ hostCooldownMs: 0 });
  const env = await createSidePanelEnv({
    library,
    saveRoot,
    initial: {
      watches: [{ id: "w-race", prefix: comicName, enabled: true }],
      updates: [
        // 两条同标题不同 aid 分布在不同子域：允许 2 路网络并发，测试 chooseAvailableName 与写盘临界区是否严格串行
        makeChapter("801", { watchId: "w-race", comicName, title: `${comicName} 1話`, zipUrl: `${DL_HOST}/801.zip`, selected: true }),
        makeChapter("802", { watchId: "w-race", comicName, title: `${comicName} 1話`, zipUrl: `${DL_HOST_2}/802.zip`, selected: true }),
        // 两条同漫画无修正洗版项
        makeChapter("803", { watchId: "w-race", comicName, title: `${comicName} 3話 [無修正]`, zipUrl: `${DL_HOST}/803.zip`, selected: true }),
        makeChapter("804", { watchId: "w-race", comicName, title: `${comicName} 4話 [無修正]`, zipUrl: `${DL_HOST_2}/804.zip`, selected: true })
      ]
    },
    mockFetch: async (url) => {
      const aid = url.match(/\/(\d+)\.zip/u)[1];
      activeFetches += 1;
      peakFetches = Math.max(peakFetches, activeFetches);
      if (["801", "802"].includes(aid)) {
        const gate = Promise.withResolvers();
        fetchGates.set(aid, gate);
        await gate.promise;
      }
      activeFetches -= 1;
      return new Response(VALID_ZIP, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
      });
    }
  });
  try {
    const dlPromise = env.id("download-selected-btn").fire("click");
    for (let i = 0; i < 80 && fetchGates.size < 2; i += 1) await setImmediate();
    assert.equal(peakFetches, 2, "同漫画多话跨子域网络 fetch 仍可 2 路并发");

    // 同时放行前 2 路，测试同漫画写盘临界区是否严格串行
    for (const gate of fetchGates.values()) gate.resolve();
    await dlPromise;
    await env.flush();

    assert.equal(peakWrites, 1, "同一 comicName 的写盘临界区峰值并发必须严格为 1");
    assert.equal(env.state().updates.every((u) => u.status === "downloaded"), true);
    const savedNames = [...savedFiles.keys()].sort();
    assert.equal(savedNames.length, 4, `预期落盘 4 个不冲突文件，实际为：${savedNames.join(", ")}`);
    assert.ok(savedNames.includes(`${comicName} 1話.zip`));
    assert.ok(savedNames.some((n) => /1話 \[aid-80[12]\]\.zip$/u.test(n)), "同标题第二话应安全分配独立 aid 文件名");
    assert.equal(libFiles.has(old3Name), false, "3話旧普通版应已安全删除");
    assert.equal(libFiles.has(old4Name), false, "4話旧普通版应已安全删除");
  } finally {
    setDownloadThrottleTestOverrides(null);
    env.cleanup();
  }
});

function makeServer1DownloadHtml(aid, title, {
  host = DL_HOST,
  workerApi = "https://d1.wcdn.date/api/generate-link",
  fileKey = `down/${aid}/${aid}.zip`,
  fileName = `${title}.zip`
} = {}) {
  return `<!doctype html><title>${title}.zip 下載</title>
    <a class="ads" href="${host}/${aid}.zip">备用下载</a>
    <script>
      const CONFIG = {
        WORKER_API: ${JSON.stringify(workerApi)},
        FILE_KEY: ${JSON.stringify(fileKey)},
        FILE_NAME: ${JSON.stringify(fileName)}
      };
    </script>`;
}

test("侧栏批量下载 Server 1 5 项峰值并发实证为 3，同漫画写盘仍严格串行", async () => {
  const comicName = "侧栏S1并发漫";
  const aids = ["901", "902", "903", "904", "905"];
  const savedFiles = new Map();
  let activeWrites = 0;
  let peakWrites = 0;
  const baseSaveFolder = makeMemoryFolder(savedFiles);
  const instrumentedSaveFolder = {
    async getFileHandle(name, opts) {
      const handle = await baseSaveFolder.getFileHandle(name, opts);
      const origCreateWritable = handle.createWritable.bind(handle);
      return {
        ...handle,
        async createWritable() {
          activeWrites += 1;
          peakWrites = Math.max(peakWrites, activeWrites);
          const writable = await origCreateWritable();
          return {
            async write(bytes) {
              await new Promise((resolve) => setTimeout(resolve, 10));
              return writable.write(bytes);
            },
            async close() {
              try { return await writable.close(); } finally { activeWrites -= 1; }
            },
            async abort() {
              try { return await writable.abort(); } finally { activeWrites -= 1; }
            }
          };
        }
      };
    },
    values: () => baseSaveFolder.values(),
    removeEntry: (name) => baseSaveFolder.removeEntry(name)
  };
  const saveRoot = makeRootDir("保存目录", new Map([[comicName, instrumentedSaveFolder]]));

  const s1Gates = new Map();
  let activeS1 = 0;
  let peakS1 = 0;
  let s2Calls = 0;

  const env = await createSidePanelEnv({
    saveRoot,
    initial: {
      updates: aids.map((aid) => makeChapter(aid, {
        comicName,
        title: `${comicName} ${aid}話`,
        zipUrl: null,
        downloadPageUrl: `${SITE}/download-index-aid-${aid}.html`,
        status: "pending",
        selected: true
      }))
    },
    mockFetch: async (url, init) => {
      const pageMatch = url.match(/download-index-aid-(\d+)\.html/u);
      if (pageMatch) {
        const aid = pageMatch[1];
        return new Response(makeServer1DownloadHtml(aid, `${comicName} ${aid}話`), { status: 200 });
      }
      if (url.includes("act=permission")) {
        return new Response(JSON.stringify({ allowed: true, msg: "" }), { status: 200 });
      }
      if (url === "https://d1.wcdn.date/api/generate-link") {
        const body = JSON.parse(init.body);
        const aid = body.file_key.match(/down\/(\d+)\//u)[1];
        return new Response(JSON.stringify({
          success: true,
          url: `https://d1.wcdn.date/download?key=${encodeURIComponent(body.file_key)}&expiry=999999&sign=sig${aid}`
        }), { status: 200 });
      }
      if (url.startsWith("https://d1.wcdn.date/download?")) {
        const aid = new URL(url).searchParams.get("key").match(/down\/(\d+)\//u)[1];
        activeS1 += 1;
        peakS1 = Math.max(peakS1, activeS1);
        const gate = Promise.withResolvers();
        s1Gates.set(aid, gate);
        await gate.promise;
        activeS1 -= 1;
        return new Response(VALID_ZIP, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
        });
      }
      if (url.includes("wn01.download")) s2Calls += 1;
      return new Response("", { status: 404 });
    }
  });

  try {
    const dlPromise = env.id("download-selected-btn").fire("click");
    for (let i = 0; i < 80 && s1Gates.size < 3; i += 1) await setImmediate();
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(activeS1, 3, "侧栏 Server 1 首批应同时拉取 3 个 d1.wcdn.date 直链");
    assert.equal(peakS1, 3);
    assert.equal(env.id("scan-progress-label").textContent, "正在下载 3 项（已完成 0/5）");

    s1Gates.get("901").resolve();
    for (let i = 0; i < 100 && !s1Gates.has("904"); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(s1Gates.has("904"), true, "释放 1 槽位后第 4 项应补位");
    s1Gates.get("902").resolve();
    for (let i = 0; i < 100 && !s1Gates.has("905"); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(s1Gates.has("905"), true, "释放第 2 个槽位后第 5 项应补位");
    s1Gates.get("903").resolve();
    s1Gates.get("904").resolve();
    s1Gates.get("905").resolve();

    await dlPromise;
    await env.flush();

    assert.equal(peakS1, 3, "侧栏 Server 1 峰值并发必须实证为 3");
    assert.equal(peakWrites, 1, "同漫画名写盘临界区峰值并发必须严格为 1");
    assert.equal(s2Calls, 0, "Server 1 全部成功时不应回退 Server 2");
    assert.equal(savedFiles.size, 5);
    assert.equal(env.state().updates.filter((u) => u.status === "downloaded").length, 5);
  } finally {
    env.cleanup();
  }
});

test("侧栏批量下载 Server 1 各类写前失败均自动无缝降级 Server 2 且单主机严格限流为 1，写中已开流断流绝不重试不降级", async () => {
  // 911: 缺 fileKey; 912: permission allowed:false; 913: generate-link 失败;
  // 914: Server 1 写前 HTTP 503; 915: Server 1 非 ZIP 首包; 916: Server 1 写中已过 PK\x03\x04 后断流
  const aids = ["911", "912", "913", "914", "915", "916"];
  let activeS2 = 0;
  let peakS2 = 0;
  let permCalls = 0;
  const s2Fetched = [];
  let s1Attempt916 = 0;
  const sleeps = [];

  setDownloadThrottleTestOverrides({
    sleep: async (ms) => { sleeps.push(ms); }
  });

  const env = await createSidePanelEnv({
    initial: {
      updates: aids.map((aid) => makeChapter(aid, {
        comicName: "侧栏降级漫画",
        title: `侧栏降级漫画 ${aid}話`,
        zipUrl: null,
        downloadPageUrl: `${SITE}/download-index-aid-${aid}.html`,
        status: "pending",
        selected: true
      }))
    },
    mockFetch: async (url, init) => {
      const pageMatch = url.match(/download-index-aid-(\d+)\.html/u);
      if (pageMatch) {
        const aid = pageMatch[1];
        if (aid === "911") {
          return new Response(`<a class="ads" href="${DL_HOST}/${aid}.zip">备用下载</a>`, { status: 200 });
        }
        return new Response(makeServer1DownloadHtml(aid, `侧栏降级漫画 ${aid}話`), { status: 200 });
      }
      if (url.includes("act=permission")) {
        permCalls += 1;
        if (permCalls === 1) {
          return new Response(JSON.stringify({ allowed: false, msg: "今日额度用尽" }), { status: 200 });
        }
        return new Response(JSON.stringify({ allowed: true, msg: "" }), { status: 200 });
      }
      if (url === "https://d1.wcdn.date/api/generate-link") {
        const body = JSON.parse(init.body);
        const aid = body.file_key.match(/down\/(\d+)\//u)[1];
        if (aid === "913") {
          return new Response(JSON.stringify({ success: false, msg: "Worker 不可用" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          success: true,
          url: `https://d1.wcdn.date/download?key=${encodeURIComponent(body.file_key)}&sign=sig${aid}`
        }), { status: 200 });
      }
      if (url.startsWith("https://d1.wcdn.date/download?")) {
        const aid = new URL(url).searchParams.get("key").match(/down\/(\d+)\//u)[1];
        if (aid === "914") return new Response("503", { status: 503 });
        if (aid === "915") {
          return new Response(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]), {
            status: 200,
            headers: { "content-type": "application/octet-stream" }
          });
        }
        if (aid === "916") {
          s1Attempt916 += 1;
          let sent = false;
          const brokenStream = new ReadableStream({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(VALID_ZIP.subarray(0, 12));
                return;
              }
              controller.error(new Error("侧栏 Server 1 写中连接重置"));
            }
          });
          return new Response(brokenStream, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
          });
        }
      }
      const s2Match = url.match(/dl1\.wn01\.download\/(\d+)\.zip/u);
      if (s2Match) {
        const aid = s2Match[1];
        activeS2 += 1;
        peakS2 = Math.max(peakS2, activeS2);
        s2Fetched.push(aid);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeS2 -= 1;
        return new Response(VALID_ZIP, {
          status: 200,
          headers: { "content-type": "application/zip", "content-length": String(VALID_ZIP.length) }
        });
      }
      return new Response("", { status: 404 });
    }
  });

  try {
    await env.id("download-selected-btn").fire("click");
    await env.flush();

    assert.equal(peakS2, 1, "降级至 dl1.wn01.download 时同主机峰值并发必须严格受限于 1");
    assert.deepEqual(s2Fetched.sort(), ["911", "912", "913", "914", "915"], "5 种写前失败均应自动无缝降级到 Server 2，916 写中失败绝不降级");
    assert.equal(s1Attempt916, 1, "916 Server 1 写中失败绝不可重试");
    assert.ok(sleeps.length >= 4 && sleeps.every((ms) => ms > 0 && ms <= 400), "降级 Server 2 应保留 400ms 同主机冷却");

    for (const aid of ["911", "912", "913", "914", "915"]) {
      const rec = env.state().updates.find((u) => u.aid === aid);
      assert.equal(rec.status, "downloaded", `${aid} 降级 Server 2 后应成功完成`);
    }
    const rec916 = env.state().updates.find((u) => u.aid === "916");
    assert.equal(rec916.status, "failed");
    assert.match(rec916.error, /侧栏 Server 1 写中连接重置/);
  } finally {
    setDownloadThrottleTestOverrides(null);
    env.cleanup();
  }
});
