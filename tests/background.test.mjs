import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createMockLocks } from "./helpers/mock-locks.mjs";
import { SimpleDOMParser } from "./helpers/simple-dom-parser.mjs";
import { SESSION_INDEX_KEY, serializeArchiveIndex, withScanLock } from "../session-scan.js";
import { setDownloadThrottleTestOverrides } from "../download-throttle.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function downloadPage(aid, title = `测试漫画 ${aid}話`, host = "dl1.wn01.download") {
  return `<!doctype html><title>${title}.zip 下載 - 紳士漫畫</title>
    <a class="ads" href="https://${host}/test-${aid}.zip">备用下载</a>`;
}

function collectionDownloadPage({ sourceAid, items, total = items.length, limit = 30 }) {
  const rows = items.map((item, index) => `
    <div class="ch-row" data-key="down/${item.aid}/${item.aid}.zip">
      <a class="ch-info" href="/download-index-aid-${item.aid}.html?s=${sourceAid}" title="第${index + 1}話 ${item.title}">
        <span class="ch-name">${item.title}</span>
      </a>
      <a class="ch-dl ch-dl2" href="https://dl1.wn01.download/down/${item.aid}/${item.aid}.zip?n=${item.aid}">下載地址二</a>
    </div>`).join("");
  return `<div id="ch-wrap" data-sid="${sourceAid}" data-total="${total}" data-limit="${limit}">${rows}</div>`;
}

function createEnvironment({
  localState,
  initialSummary,
  scanFetch,
  readSnapshot,
  initialSession = {},
  sessionDelayMs = 0,
  runtimeId = "test-ext-id",
  initialDownloads = new Map(),
  fetchGate,
  pageTitle,
  redirectUrl,
  downloadError,
  collection,
  libraryFiles = null,
  sidePanelOpenError = null,
  native = null
} = {}) {
  let local = {
    wnacgDirSummaryV1: initialSummary,
    wnacgStateV1: localState || {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: [],
      activity: [],
      lastScanAt: null
    }
  };
  let session = structuredClone(initialSession);
  const removedFiles = [];
  const sessionReadKeys = [];
  let messageListener;
  let changedListener;
  let alarmListener;
  let determiningFilenameListener;
  let downloadCalls = 0;
  const downloadStartTimes = [];
  const sentMessages = [];
  const runtimeMessages = [];
  const sidePanelOpenCalls = [];
  const sidePanelEventLog = [];
  const downloads = new Map(initialDownloads);
  const downloadOptions = [];
  const fetchUrls = [];
  const sidePanelCalls = [];
  const scanProgress = [];
  const localWrites = [];
  const offscreenCalls = [];
  let offscreenListener;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: createMockLocks() } });
  const alarms = [];
  let libraryPermissionQueries = 0;

  delete globalThis.indexedDB;
  if (libraryFiles) {
    const directory = {
      async *values() {
        for (const name of libraryFiles.files) {
          yield {
            kind: "file", name,
            async getFile() {
              const bytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1]);
              return { size: bytes.length, slice() {
                return { async arrayBuffer() { return bytes.buffer; } };
              } };
            }
          };
        }
      }
    };
    const handle = {
      async queryPermission() {
        libraryPermissionQueries += 1;
        return libraryFiles.permission || "granted";
      },
      async getDirectoryHandle(name) {
        if (name === libraryFiles.comicName) return directory;
        throw Object.assign(new Error("not found"), { name: "NotFoundError" });
      }
    };
    const database = {
      transaction() { return { objectStore() { return {
        get(key) {
          const request = { result: key === "comic-library-root" ? handle : null };
          queueMicrotask(() => request.onsuccess?.());
          return request;
        }
      }; } }; },
      close() {}
    };
    globalThis.indexedDB = { open() {
      const request = { result: database };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    } };
  }

  globalThis.chrome = {
    storage: {
      local: {
        get: async () => structuredClone(local),
        set: async (value) => {
          localWrites.push(structuredClone(value));
          local = { ...local, ...structuredClone(value) };
          if (value.wnacgDirSummaryV1) scanProgress.push(value.wnacgDirSummaryV1);
        }
      },
      session: {
        get: async (key) => {
          sessionReadKeys.push(key);
          if (sessionDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, sessionDelayMs));
          }
          return structuredClone(session);
        },
        set: async (value) => {
          for (const key of Object.keys(value || {})) {
            sidePanelEventLog.push(`session.set:${key}`);
          }
          session = { ...session, ...structuredClone(value) };
        },
        remove: async (key) => {
          const keys = Array.isArray(key) ? key : [key];
          for (const k of keys) {
            sidePanelEventLog.push(`session.remove:${k}`);
            delete session[k];
          }
        }
      }
    },
    runtime: {
      id: runtimeId,
      async getPlatformInfo() { return { os: "mac" }; },
      getURL(path = "") {
        return `chrome-extension://${runtimeId}/${String(path).replace(/^\/+/, "")}`;
      },
      async getContexts() { return offscreenListener ? [{}] : []; },
      async sendMessage(message) {
        if (message.type === "WNACG_PARSE_SCAN_ALBUMS") {
          return new Promise((respond) => offscreenListener(message, { id: runtimeId }, respond));
        }
        sidePanelEventLog.push(`runtime.sendMessage:${message?.type || ""}`);
        runtimeMessages.push(structuredClone(message));
      },
      onMessage: {
        addListener(listener) {
          messageListener = listener;
        }
      },
      ...(native?.connectNative ? { connectNative: native.connectNative } : {})
    },
    ...(native ? {
      permissions: {
        async contains({ permissions }) {
          return Boolean(native.permitted && permissions?.includes("nativeMessaging"));
        },
        onRemoved: { addListener() {} }
      }
    } : {}),
    scripting: { async executeScript({ target }) { return [{ result: readSnapshot?.(target.tabId) }]; } },
    offscreen: {
      Reason: { DOM_PARSER: "DOM_PARSER" },
      async createDocument(options) {
        offscreenCalls.push(options);
        const runtime = chrome.runtime;
        const register = runtime.onMessage.addListener;
        runtime.onMessage.addListener = (listener) => { offscreenListener = listener; };
        globalThis.DOMParser = class {
          parseFromString(html) {
            return { querySelector: () => ({ content: new SimpleDOMParser().parseFromString(html) }) };
          }
        };
        try {
          await import(new URL(`../offscreen.js?test=${crypto.randomUUID()}`, import.meta.url));
        } finally {
          runtime.onMessage.addListener = register;
        }
      }
    },
    sidePanel: {
      async setPanelBehavior(options) {
        sidePanelCalls.push(structuredClone(options));
      },
      open(options) {
        sidePanelEventLog.push("sidePanel.open:sync");
        sidePanelOpenCalls.push(structuredClone(options));
        if (sidePanelOpenError) {
          const err = typeof sidePanelOpenError === "function"
            ? sidePanelOpenError(options)
            : sidePanelOpenError;
          return Promise.reject(err);
        }
        return Promise.resolve();
      }
    },
    alarms: {
      create(name, options) {
        alarms.push({ name, options: structuredClone(options) });
      },
      onAlarm: {
        addListener(listener) {
          alarmListener = listener;
        }
      }
    },
    downloads: {
      async download(options) {
        downloadCalls += 1;
        downloadStartTimes.push(Date.now());
        downloadOptions.push(structuredClone(options));
        const currentError = typeof downloadError === "function"
          ? downloadError(downloadCalls)
          : downloadError;
        if (currentError) throw currentError;
        const id = 900 + downloadCalls;
        const item = {
          id,
          state: "in_progress",
          url: options.url,
          finalUrl: redirectUrl || options.url,
          filename: `/Users/tester/Downloads/server-name-${id}.zip`,
          mime: "application/zip",
          fileSize: 32,
          exists: true
        };
        let suggestion = null;
        determiningFilenameListener?.(structuredClone(item), (value) => {
          suggestion = value;
        });
        if (suggestion?.filename) {
          item.filename = `/Users/tester/Downloads/${suggestion.filename}`;
        }
        downloads.set(id, item);
        return id;
      },
      async search({ id }) {
        const item = downloads.get(id);
        return item ? [structuredClone(item)] : [];
      },
      async removeFile(id) {
        removedFiles.push(id);
        const item = downloads.get(id);
        if (item) item.exists = false;
      },
      onDeterminingFilename: {
        addListener(listener) {
          determiningFilenameListener = listener;
        }
      },
      onChanged: {
        addListener(listener) {
          changedListener = listener;
        }
      }
    },
    tabs: {
      async sendMessage(tabId, message) {
        sentMessages.push({ tabId, message: structuredClone(message) });
      }
    }
  };

  globalThis.fetch = async (url, options) => {
    fetchUrls.push(String(url));
    if (scanFetch) return scanFetch(String(url), options);
    const aid = String(url).match(/(\d+)(?:\.html|\.zip)$/u)?.[1] || "0";
    if (String(url).includes("act=chapters")) {
      const page = Number(new URL(String(url)).searchParams.get("page"));
      const payload = collection?.pages?.[page] || {
        code: 0,
        list: [],
        total: collection?.total || 0,
        page,
        limit: collection?.limit || 30
      };
      return { ok: true, text: async () => JSON.stringify(payload) };
    }
    if (String(url).includes("download-index")) {
      if (fetchGate) await fetchGate.promise;
      return {
        ok: true,
        text: async () => collection && aid === String(collection.sourceAid)
          ? collection.pageHtml ?? collectionDownloadPage(collection)
          : downloadPage(aid, pageTitle || `测试漫画 ${aid}話`)
      };
    }
    throw new Error(`不应由 fetch 预请求 ZIP：${url}`);
  };

  return {
    downloads,
    downloadOptions,
    downloadStartTimes,
    sessionReadKeys,
    fetchUrls,
    sentMessages,
    runtimeMessages,
    sidePanelOpenCalls,
    sidePanelEventLog,
    sidePanelCalls,
    offscreenCalls,
    scanProgress,
    localWrites,
    message(payload, sender = { tab: { id: 77, url: "https://www.wnacg.com/albums-index.html" } }) {
      return new Promise((respond) => assert.equal(messageListener(payload, sender, respond), true));
    },
    scanMessage(type = "WNACG_BACKGROUND_SCAN", sender) {
      return this.message({ type }, sender);
    },
    alarms,
    removedFiles,
    get determiningFilenameListener() {
      return determiningFilenameListener;
    },
    get downloadCalls() {
      return downloadCalls;
    },
    get local() {
      return local;
    },
    get session() {
      return session;
    },
    get libraryPermissionQueries() {
      return libraryPermissionQueries;
    },
    async send(
      aid,
      tabId,
      url = "https://www.wnacg.com/albums-index.html",
      title = `测试漫画 ${aid}話`,
      isCollection = false
    ) {
      return new Promise((resolve) => {
        const keepAlive = messageListener(
          { type: "WNACG_QUICK_DOWNLOAD", aid: String(aid), title, isCollection },
          { tab: { id: tabId, url } },
          resolve
        );
        assert.equal(keepAlive, true);
      });
    },
    async states(aids, tabId = 1) {
      return new Promise((resolve) => {
        const keepAlive = messageListener(
          { type: "WNACG_QUICK_DOWNLOAD_STATES", aids },
          { tab: { id: tabId, url: "https://www.wnacg.com/albums-index.html" } },
          resolve
        );
        assert.equal(keepAlive, true);
      });
    },
    change(delta) {
      changedListener(delta);
    },
    fireAlarm(name) {
      alarmListener({ name });
    },
    async openSidePanel(
      payload = {},
      sender = { tab: { id: 42, windowId: 10, url: "https://www.wnacg.com/albums-index-cate-20.html" } }
    ) {
      return new Promise((resolve) => {
        const keepAlive = messageListener(
          { type: "WNACG_OPEN_SIDE_PANEL", ...payload },
          sender,
          resolve
        );
        sidePanelEventLog.push("onMessage:return");
        assert.equal(keepAlive, true);
      });
    }
  };
}

async function importBackground(label) {
  await import(new URL(`../background.js?test=${label}-${Date.now()}-${Math.random()}`, import.meta.url));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

async function finishChapter(env, id, state = "complete", error = null) {
  await waitFor(() => env.downloads.has(id), `下载任务 ${id} 应在前一话结束后创建`);
  env.downloads.get(id).state = state;
  env.change({ id, state: { current: state }, ...(error ? { error: { current: error } } : {}) });
  await waitFor(() => env.local.wnacgStateV1.quickDownloads.some((item) =>
    item.downloadId === id && ["downloaded", "failed"].includes(item.status)),
  `下载任务 ${id} 应完成终态处理`);
}

async function finishChapters(env, firstId, count) {
  for (let id = firstId; id < firstId + count; id += 1) {
    await finishChapter(env, id);
  }
}

test("同一 aid 的并发点击只创建一次下载并通知全部标签", async () => {
  const gate = deferred();
  const env = createEnvironment({
    fetchGate: gate,
    localState: {
      version: 1,
      watches: [],
      updates: [{
        aid: "386225",
        title: "测试漫画 386225話",
        status: "pending",
        selected: true,
        detectedAt: "2026-09-20T00:00:00.000Z"
      }],
      quickDownloads: [],
      activity: [],
      lastScanAt: null
    }
  });
  await importBackground("concurrent");

  const first = env.send("386225", 11);
  const second = env.send("386225", 22);
  gate.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(env.downloadCalls, 1);
  assert.deepEqual(env.sidePanelCalls, [{ openPanelOnActionClick: true }]);
  assert.deepEqual(env.fetchUrls, [
    "https://www.wnacg.com/download-index-aid-386225.html"
  ]);
  assert.equal(
    env.downloadOptions[0].filename,
    "测试漫画/测试漫画 386225話.zip"
  );
  assert.equal(firstResult.state, "downloading");
  assert.equal(secondResult.state, "downloading");
  const [downloadId] = env.downloads.keys();
  assert.equal(
    env.downloads.get(downloadId).filename,
    "/Users/tester/Downloads/测试漫画/测试漫画 386225話.zip"
  );
  env.downloads.get(downloadId).state = "complete";
  env.change({ id: downloadId, state: { current: "complete" } });
  await waitFor(() => env.sentMessages.length === 2, "两个标签都应收到完成通知");
  assert.deepEqual(env.sentMessages.map((item) => item.tabId).sort(), [11, 22]);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].status, "downloaded");
  assert.equal(env.local.wnacgStateV1.updates[0].status, "downloaded");
  assert.equal(env.local.wnacgStateV1.updates[0].downloadMethod, "quick");
});

test("不同标签页的普通漫画下载不互相等待一秒", async () => {
  const env = createEnvironment();
  await importBackground("global-download-start-spacing");
  const [first, second] = await Promise.all([
    env.send("386229", 21),
    env.send("386230", 22)
  ]);
  assert.equal(first.state, "downloading");
  assert.equal(second.state, "downloading");
  assert.equal(env.downloadCalls, 2);
  assert.ok(env.downloadStartTimes[1] - env.downloadStartTimes[0] < 500,
    "普通漫画不应受合集子话的间隔影响");
});

test("合集只间隔自身子话，不阻挡另一个普通漫画按钮", async () => {
  const sourceAid = "390900";
  const env = createEnvironment({
    collection: {
      sourceAid,
      items: [
        { aid: "390901", title: "独立合集 1話" },
        { aid: "390902", title: "独立合集 2話" }
      ],
      total: 2,
      limit: 30
    }
  });
  await importBackground("collection-local-spacing-only");
  const [collectionResult, singleResult] = await Promise.all([
    env.send(sourceAid, 24, undefined, "独立合集", true),
    env.send("386234", 25)
  ]);
  assert.equal(collectionResult.state, "downloading");
  assert.equal(singleResult.state, "downloading");
  const firstChapter = env.downloadOptions.findIndex((item) => item.url.includes("/390901/"));
  const ordinary = env.downloadOptions.findIndex((item) => item.url.includes("test-386234.zip"));
  assert.ok([firstChapter, ordinary].every((index) => index >= 0));
  assert.equal(env.downloadCalls, 2, "第一话未结束时不得创建第二话");
  assert.ok(Math.abs(env.downloadStartTimes[ordinary] - env.downloadStartTimes[firstChapter]) < 500,
    "普通漫画应与合集第一话独立启动");
  const finishedAt = Date.now();
  await finishChapter(env, 901 + firstChapter);
  await waitFor(() => env.downloadCalls === 3, "首话结束后应启动第二话");
  assert.ok(env.downloadStartTimes[2] - finishedAt >= 1_000,
    "合集第二话须在第一话结束至少一秒后启动");
  await finishChapter(env, 903);
});

test("旧版 session 全局时间戳不再阻挡普通漫画下载", async () => {
  const env = createEnvironment();
  env.session.wnacgNextDownloadStartAt = Date.now() + 30_000;
  await importBackground("restored-download-start-spacing");
  const result = await env.send("386233", 23);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  assert.ok(!env.sessionReadKeys.includes("wnacgNextDownloadStartAt"),
    "普通漫画不得读取旧版全局等待时间");
});

test("普通漫画完成后再次点击会重新下载并保留前次记录", async () => {
  const env = createEnvironment();
  await importBackground("single-explicit-redownload");
  const first = await env.send("386226", 12);
  env.downloads.get(first.downloadId).state = "complete";
  env.change({ id: first.downloadId, state: { current: "complete" } });
  await waitFor(() => env.local.wnacgStateV1.quickDownloads[0]?.status === "downloaded",
    "首次下载应完成");
  assert.equal((await env.states(["386226"])).states["386226"], "complete");

  const second = await env.send("386226", 12);
  assert.equal(second.state, "downloading");
  assert.equal(env.downloadCalls, 2);
  assert.deepEqual(env.downloadOptions.map((item) => item.filename), [
    "测试漫画/测试漫画 386226話.zip",
    "测试漫画/测试漫画 386226話.zip"
  ]);
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].status, "downloaded");
  assert.equal(env.local.wnacgStateV1.quickDownloads[1].status, "downloading");
  assert.notEqual(env.local.wnacgStateV1.quickDownloads[0].batchId,
    env.local.wnacgStateV1.quickDownloads[1].batchId);
  assert.equal((await env.states(["386226"])).states["386226"], "downloading");
});

test("漫画库权限为 prompt 时，网页按钮和状态查询都不请求目录授权", async () => {
  const env = createEnvironment({
    libraryFiles: {
      comicName: "测试漫画",
      files: ["测试漫画 386227話.zip"],
      permission: "prompt"
    }
  });
  await importBackground("quick-no-library-permission");
  assert.deepEqual((await env.states(["386227"])).states, {});
  const result = await env.send("386227", 13);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  assert.equal((await env.states(["386227"])).states["386227"], "downloading");
  assert.equal(env.libraryPermissionQueries, 0);
});

test("前一轮下载晚于新一轮结束时，不覆盖最新按钮状态或历史", async () => {
  const env = createEnvironment();
  await importBackground("overlapping-explicit-batches");
  const first = await env.send("386228", 14);
  const second = await env.send("386228", 15);
  assert.equal(env.downloadCalls, 2);

  env.downloads.get(second.downloadId).state = "complete";
  env.change({ id: second.downloadId, state: { current: "complete" } });
  await waitFor(() => env.local.wnacgStateV1.quickDownloads[1]?.status === "downloaded",
    "新批次应先完成");
  assert.equal((await env.states(["386228"])).states["386228"], "complete");
  assert.ok(Object.values(env.session.wnacgFilenamePaths || {})
    .includes("测试漫画/测试漫画 386228話.zip"),
  "旧批次仍在下载时不得清除共用文件名映射");
  const messagesAfterSecond = env.sentMessages.length;

  env.downloads.get(first.downloadId).state = "complete";
  env.change({ id: first.downloadId, state: { current: "complete" } });
  await waitFor(() => env.local.wnacgStateV1.quickDownloads[0]?.status === "downloaded",
    "旧批次应独立完成");
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2);
  assert.equal((await env.states(["386228"])).states["386228"], "complete");
  assert.equal(env.sentMessages.length, messagesAfterSecond,
    "旧批次不得再次覆盖新批次按钮通知");
  assert.deepEqual(env.session.wnacgFilenamePaths || {}, {});
});

test("长标题按完整路径预算并优先使用列表标题作为目录名", async () => {
  const pageTitle = `${"服务器拼接标题 ".repeat(80)}1~6 [中国翻訳] [無修正] [DL版]`;
  const requestTitle = "[陸の孤島亭 (しゃよー)] 桜春女学院の男優 1~6 [中国翻訳] [無修正] [DL版]";
  const env = createEnvironment({ pageTitle });
  await importBackground("long-title-path");

  const result = await env.send("386240", 51, undefined, requestTitle);
  assert.equal(result.state, "downloading");
  const relativePath = env.downloadOptions[0].filename;
  assert.ok(new TextEncoder().encode(relativePath).byteLength <= 240);
  assert.match(relativePath, /^\[陸の孤島亭 \(しゃよー\)\] 桜春女学院の男優\//u);
  assert.match(relativePath, /\/\[陸の孤島亭 \(しゃよー\)\] 桜春女学院の男優 1~6 \[中国翻訳\] \[無修正\] \[DL版\]\.zip$/u);
  assert.doesNotMatch(relativePath, /服务器拼接标题/u);
  assert.ok(Object.values(env.session.wnacgFilenamePaths || {}).includes(relativePath));
});

test("重定向后仍强制使用目标相对路径", async () => {
  const env = createEnvironment({
    redirectUrl: "https://dl2.wn01.download/redirected-file.zip"
  });
  await importBackground("redirect-filename");

  const result = await env.send("386241", 52);
  assert.equal(result.state, "downloading");
  assert.equal(
    env.downloads.get(result.downloadId).filename,
    "/Users/tester/Downloads/测试漫画/测试漫画 386241話.zip"
  );
});

test("同名文件的 Chrome 冲突后缀仍视为成功", async () => {
  const env = createEnvironment();
  await importBackground("uniquified-filename");

  const result = await env.send("386242", 53);
  const item = env.downloads.get(result.downloadId);
  item.filename = "/Users/tester/Downloads/测试漫画/测试漫画 386242話 (1).zip";
  item.state = "complete";
  env.change({ id: result.downloadId, state: { current: "complete" } });

  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads[0]?.status === "downloaded",
    "Chrome 的同名冲突后缀应保持 downloaded 状态"
  );
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].status, "downloaded");
});

test("Invalid filename 会转换为可恢复的中文提示", async () => {
  const env = createEnvironment({ downloadError: new Error("Invalid filename") });
  await importBackground("invalid-filename");

  const result = await env.send("386243", 54);
  assert.equal(result.ok, false);
  assert.match(result.message, /Chrome 拒绝了下载文件名/);
  assert.deepEqual(env.session.wnacgFilenamePaths || {}, {});
});

test("首选文件名被 Chrome 拒绝时保留漫画目录并用 aid 文件名重试", async () => {
  const env = createEnvironment({
    downloadError: (attempt) => attempt === 1 ? new Error("Invalid filename") : null
  });
  await importBackground("invalid-filename-retry");

  const result = await env.send("386244", 55);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 2);
  assert.ok(env.downloadStartTimes[1] - env.downloadStartTimes[0] < 500,
    "同一话的文件名回退不应额外等待一秒");
  assert.equal(env.downloadOptions[0].filename, "测试漫画/测试漫画 386244話.zip");
  assert.equal(env.downloadOptions[1].filename, "测试漫画/wnacg-386244.zip");
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].relativePath, "测试漫画/wnacg-386244.zip");
});

test("外置目录已下载不会阻止 Downloads 一键下载", async () => {
  const env = createEnvironment({
    localState: {
      version: 1,
      watches: [],
      updates: [{ aid: "386231", status: "downloaded", filePath: "外置目录/旧文件.zip" }],
      quickDownloads: [],
      activity: [],
      lastScanAt: null
    }
  });
  await importBackground("managed-isolation");

  const result = await env.send("386231", 47);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
});

test("旧记录保存到错误根路径时允许按新目录结构重新下载", async () => {
  const oldId = 700;
  const env = createEnvironment({
    localState: {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: [{
        aid: "386232",
        title: "测试漫画 386232話",
        comicName: "测试漫画",
        relativePath: "测试漫画/测试漫画 386232話.zip",
        actualFilePath: "/Users/tester/Downloads/测试漫画 386232話.zip",
        status: "downloaded",
        downloadId: oldId
      }],
      activity: [],
      lastScanAt: null
    },
    initialDownloads: new Map([[oldId, {
      id: oldId,
      state: "complete",
      url: "https://dl1.wn01.download/old.zip",
      finalUrl: "https://dl1.wn01.download/old.zip",
      filename: "/Users/tester/Downloads/测试漫画 386232話.zip",
      mime: "application/zip",
      fileSize: 10,
      exists: true
    }]])
  });
  await importBackground("wrong-root-redownload");

  const result = await env.send("386232", 48);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  const newItem = env.downloads.get(901);
  assert.equal(
    newItem.filename,
    "/Users/tester/Downloads/测试漫画/测试漫画 386232話.zip"
  );
});

test("服务器失败会提示可能的 503 并清理残留文件", async () => {
  const env = createEnvironment();
  await importBackground("server-failed-cleanup");

  const result = await env.send("386233", 49);
  const item = env.downloads.get(result.downloadId);
  item.state = "interrupted";
  item.error = "SERVER_FAILED";
  item.filename = "/Users/tester/Downloads/server-error.html";
  item.mime = "text/html";
  env.change({
    id: result.downloadId,
    state: { current: "interrupted" },
    error: { current: "SERVER_FAILED" }
  });

  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads[0]?.status === "failed",
    "服务器失败应收敛为 failed"
  );
  assert.equal(item.exists, false);
  assert.match(env.local.wnacgStateV1.quickDownloads[0].error, /HTTP 503/);
  assert.match(env.sentMessages.at(-1).message.message, /HTTP 503/);
});

test("极快完成时请求直接返回 complete 而不是重新覆盖为 downloading", async () => {
  const env = createEnvironment();
  const originalDownload = chrome.downloads.download;
  chrome.downloads.download = async (options) => {
    const id = await originalDownload(options);
    env.downloads.get(id).state = "complete";
    return id;
  };
  await importBackground("fast-complete");

  const result = await env.send("386226", 33);
  assert.equal(result.ok, true);
  assert.equal(result.state, "complete");
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].status, "downloaded");
});

test("浏览器重启后从本地记录恢复并收敛已完成下载", async () => {
  const downloadId = 777;
  const env = createEnvironment({
    localState: {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: [{
        aid: "386227",
        title: "测试漫画 386227話",
        comicName: "测试漫画",
        relativePath: "测试漫画/测试漫画 386227話.zip",
        status: "downloading",
        downloadId,
        startedAt: "2026-09-20T00:00:00.000Z"
      }],
      activity: [],
      lastScanAt: null
    },
    initialDownloads: new Map([[downloadId, {
      id: downloadId,
      state: "complete",
      url: "https://dl1.wn01.download/test-386227.zip",
      finalUrl: "https://dl1.wn01.download/test-386227.zip",
      filename: "/Users/tester/Downloads/测试漫画/测试漫画 386227話.zip",
      mime: "application/zip",
      fileSize: 64
    }]])
  });
  await importBackground("recovery");

  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads[0].status === "downloaded",
    "恢复流程应把已完成任务标记为 downloaded"
  );
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].actualFilePath,
    "/Users/tester/Downloads/测试漫画/测试漫画 386227話.zip");
});

test("浏览器重启后合集子任务独立恢复且父记录最终全部完成", async () => {
  const sourceAid = "388292";
  const firstId = 776;
  const secondId = 777;
  const records = [
    {
      aid: "230001",
      downloadAid: "230001",
      sourceAid,
      recordKey: `bundle:${sourceAid}:230001`,
      title: "恢复合集 1話",
      comicName: "恢复合集",
      isCollection: true,
      collectionTotal: 2,
      relativePath: "恢复合集/恢复合集 1話.zip",
      actualFilePath: "/Users/tester/Downloads/恢复合集/恢复合集 1話.zip",
      status: "downloaded",
      downloadId: firstId
    },
    {
      aid: "230002",
      downloadAid: "230002",
      sourceAid,
      recordKey: `bundle:${sourceAid}:230002`,
      title: "恢复合集 2話",
      comicName: "恢复合集",
      isCollection: true,
      collectionTotal: 2,
      relativePath: "恢复合集/恢复合集 2話.zip",
      status: "downloading",
      downloadId: secondId
    }
  ];
  const initialDownloads = new Map(records.map((record) => [record.downloadId, {
    id: record.downloadId,
    state: "complete",
    url: `https://dl1.wn01.download/${record.aid}.zip`,
    finalUrl: `https://dl1.wn01.download/${record.aid}.zip`,
    filename: `/Users/tester/Downloads/${record.relativePath}`,
    mime: "application/zip",
    fileSize: 64,
    exists: true
  }]));
  const env = createEnvironment({
    localState: {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: records,
      activity: [],
      lastScanAt: null
    },
    initialDownloads
  });
  await importBackground("collection-recovery");

  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads.every((item) => item.status === "downloaded"),
    "合集下载应按子任务从 Chrome 下载记录恢复"
  );
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2);
  assert.equal(
    env.local.wnacgStateV1.quickDownloads.find((item) => item.aid === "230002").actualFilePath,
    "/Users/tester/Downloads/恢复合集/恢复合集 2話.zip"
  );
});

test("后台重启时保留合集队列，活动 ZIP 未结束前不提交下一话", async () => {
  const sourceAid = "390950";
  const batchId = "restart-batch";
  const firstId = 776;
  const first = {
    aid: "390951", downloadAid: "390951", sourceAid,
    recordKey: `bundle:${sourceAid}:390951`, batchId,
    title: "恢复队列 1話", sourceTitle: "恢复队列", comicName: "恢复队列",
    zipUrl: "https://dl1.wn01.download/down/390951/390951.zip",
    isCollection: true, collectionTotal: 2,
    relativePath: "恢复队列/恢复队列 1話.zip",
    status: "downloading", downloadId: firstId, tabIds: [78]
  };
  const second = {
    aid: "390952", downloadAid: "390952", sourceAid,
    recordKey: `bundle:${sourceAid}:390952`, batchId,
    title: "恢复队列 2話", sourceTitle: "恢复队列", comicName: "恢复队列",
    zipUrl: "https://dl1.wn01.download/down/390952/390952.zip",
    isCollection: true, collectionTotal: 2,
    status: "queued", tabIds: [78]
  };
  const env = createEnvironment({
    localState: {
      version: 1, watches: [], updates: [],
      quickDownloads: [first, second], activity: [], lastScanAt: null
    },
    initialDownloads: new Map([[firstId, {
      id: firstId, state: "in_progress", url: first.zipUrl,
      finalUrl: first.zipUrl,
      filename: `/Users/tester/Downloads/${first.relativePath}`,
      mime: "application/zip", fileSize: 64, exists: true
    }]])
  });
  await importBackground("collection-queued-recovery");
  assert.equal(env.downloadCalls, 0, "已有活动下载时不得再次创建子任务");
  const repeat = await env.send(sourceAid, 78, undefined, "恢复队列", true);
  assert.equal(repeat.state, "downloading");
  assert.equal(env.downloadCalls, 0, "重启后重复点击不应开启新批次");
  const finishedAt = Date.now();
  await finishChapter(env, firstId);
  await waitFor(() => env.downloadCalls === 1, "恢复后应按顺序创建第二话");
  assert.ok(env.downloadStartTimes[0] - finishedAt >= 1_000);
  await finishChapter(env, 901);
  await waitFor(() => env.sentMessages.at(-1)?.message.state === "complete",
    "恢复队列最终应通知完成");
});

test("精确主页允许一键下载，但详情页与伪造主机仍被拒绝", async () => {
  const env = createEnvironment();
  await importBackground("homepage-source");

  const homepage = await env.send("386228", 44, "https://www.wnacg.com/?from=test#latest");
  assert.equal(homepage.ok, true);
  assert.equal(homepage.state, "downloading");
  assert.equal(env.downloadCalls, 1);

  const detail = await env.send(
    "386229",
    45,
    "https://www.wnacg.com/photos-index-aid-386229.html"
  );
  const forged = await env.send("386230", 46, "https://www.wnacg.com.evil.test/");
  assert.equal(detail.ok, false);
  assert.equal(forged.ok, false);
  assert.equal(env.downloadCalls, 1);
});

test("合集一键下载按子章节保存多个 ZIP，全部完成后才通知父按钮", async () => {
  const sourceAid = "388288";
  const items = [
    { aid: "213231", title: "朋友的媽媽 外傳1-3話" },
    { aid: "215244", title: "朋友的媽媽 外傳4-5話" },
    { aid: "217722", title: "朋友的媽媽 外傳6-7話" }
  ];
  const env = createEnvironment({
    collection: { sourceAid, items, total: 3, limit: 30 }
  });
  await importBackground("collection-download");

  const result = await env.send(
    sourceAid,
    61,
    undefined,
    "朋友的媽媽 外傳",
    true
  );
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1, "第一话未完成时不得提交后续话数");
  const repeated = await env.send(sourceAid, 62, undefined, "朋友的媽媽 外傳", true);
  assert.equal(repeated.state, "downloading");
  assert.equal(env.downloadCalls, 1, "下载中的重复点击应复用同一批次");
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 3);
  assert.deepEqual(
    env.local.wnacgStateV1.quickDownloads.map((item) => ({
      recordKey: item.recordKey,
      sourceAid: item.sourceAid,
      aid: item.aid,
      status: item.status
    })),
    items.map((item, index) => ({
      recordKey: `bundle:${sourceAid}:${item.aid}`,
      sourceAid,
      aid: item.aid,
      status: index === 0 ? "downloading" : "queued"
    }))
  );
  await finishChapter(env, 901);
  assert.equal(env.downloadCalls, 1, "终态处理后仍须等待一秒");
  assert.ok(env.alarms.length > 0, "后台回收后需要 alarm 保底唤醒");
  env.fireAlarm(env.alarms.at(-1).name);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(env.downloadCalls, 1, "提前触发 alarm 也不得越过一秒间隔");
  await finishChapter(env, 902);
  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads.filter((item) => item.status === "downloaded").length === 2,
    "前两个合集子项应分别完成"
  );
  assert.equal(env.sentMessages.length, 0, "合集未全部完成时不应把父按钮标成完成");

  await finishChapter(env, 903);
  assert.deepEqual(env.downloadOptions.map((item) => item.filename), [
    "朋友的媽媽 外傳/朋友的媽媽 外傳1-3話.zip",
    "朋友的媽媽 外傳/朋友的媽媽 外傳4-5話.zip",
    "朋友的媽媽 外傳/朋友的媽媽 外傳6-7話.zip"
  ]);
  assert.ok(env.downloadStartTimes.every((time, index, times) =>
    index === 0 || time - times[index - 1] >= 1_000),
  "合集相邻子话至少间隔一秒启动");
  await waitFor(() => env.sentMessages.length === 2, "合集全部完成后应通知两个标签");
  assert.deepEqual(env.sentMessages.map((entry) => entry.tabId).sort(), [61, 62]);
  assert.equal(env.sentMessages[0].message.aid, sourceAid);
  assert.equal(env.sentMessages[0].message.state, "complete");
  assert.match(env.sentMessages[0].message.message, /3 个文件/);
});

test("卡片标注合集而下载页缺少章节容器时，从接口补齐全话并存入同一目录", async () => {
  const sourceAid = "390800";
  const chapter = (aid, title) => ({
    id: aid,
    name: title,
    dl2: `https://dl1.wn01.download/down/${aid}/${aid}.zip`
  });
  const env = createEnvironment({
    collection: {
      sourceAid,
      pageHtml: "<title>合集父容器</title><div>章节由接口载入</div>",
      items: [],
      total: 3,
      limit: 2,
      pages: {
        1: { code: 0, sid: sourceAid, total: 3, limit: 2, page: 1,
          list: [chapter("390801", "合集测试 1話"), chapter("390802", "合集测试 2話")] },
        2: { code: 0, sid: sourceAid, total: 3, limit: 2, page: 2,
          list: [chapter("390803", "合集测试 3話")] }
      }
    }
  });
  await importBackground("collection-card-api-fallback");

  const result = await env.send(sourceAid, 70, undefined, "合集测试", true);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  await finishChapters(env, 901, 3);
  assert.deepEqual(env.downloadOptions.map((item) => item.filename), [
    "合集测试/合集测试 1話.zip",
    "合集测试/合集测试 2話.zip",
    "合集测试/合集测试 3話.zip"
  ]);
  assert.deepEqual(env.fetchUrls.slice(1), [
    `https://www.wnacg.com/?ctl=download&act=chapters&sid=${sourceAid}&page=1`,
    `https://www.wnacg.com/?ctl=download&act=chapters&sid=${sourceAid}&page=2`
  ]);
  assert.ok(env.local.wnacgStateV1.quickDownloads.every((item) =>
    item.recordKey.startsWith(`bundle:${sourceAid}:`)));
});

test("卡片标注合集但章节接口无效时不误下父 ZIP", async () => {
  const sourceAid = "390810";
  const env = createEnvironment({
    collection: {
      sourceAid,
      pageHtml: downloadPage(sourceAid, "合集父容器"),
      items: [],
      total: 2,
      pages: { 1: { code: 1, list: [] } }
    }
  });
  await importBackground("collection-card-invalid-api");

  const result = await env.send(sourceAid, 71, undefined, "合集测试", true);
  assert.equal(result.ok, false);
  assert.match(result.message, /合集章节分页响应格式无效/);
  assert.equal(env.downloadCalls, 0);
  assert.deepEqual(env.local.wnacgStateV1.quickDownloads, []);
});

test("旧独立话文件已存在时，合集按钮仍下载子话并保留历史", async () => {
  const childAid = "388404";
  const parentAid = "390062";
  const relativePath = "砲友滿屋/砲友滿屋 18-19話.zip";
  const filename = `/Users/tester/Downloads/${relativePath}`;
  const env = createEnvironment({
    localState: {
      version: 1,
      watches: [], updates: [], activity: [], lastScanAt: null,
      quickDownloads: [{
        aid: childAid, recordKey: `album:${childAid}`,
        comicName: "砲友滿屋", status: "downloaded",
        relativePath, actualFilePath: filename, downloadId: 500,
        startedAt: "2026-09-28T17:05:00Z"
      }]
    },
    initialDownloads: new Map([[500, {
      id: 500, state: "complete", filename, exists: true,
      url: "https://dl1.wn01.download/old.zip",
      finalUrl: "https://dl1.wn01.download/old.zip",
      mime: "application/zip", fileSize: 32
    }]]),
    collection: {
      sourceAid: parentAid,
      items: [{ aid: childAid, title: "砲友滿屋 18-19話" }],
      total: 1, limit: 30
    }
  });
  await importBackground("collection-reuses-old-quick-download");

  const result = await env.send(parentAid, 67, undefined, "砲友滿屋", false);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2,
    "旧独立下载历史必须保留");
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].recordKey, `album:${childAid}`);
  const record = env.local.wnacgStateV1.quickDownloads[1];
  assert.equal(record.recordKey, `bundle:${parentAid}:${childAid}`);
  assert.equal(record.status, "downloading");
  assert.equal(record.downloadMethod, "quick");
  assert.equal(env.downloadOptions[0].filename, relativePath);
});

test("网页按钮不读取已授权漫画库，已有 ZIP 也重新下载", async () => {
  const env = createEnvironment({
    libraryFiles: {
      comicName: "砲友滿屋",
      files: ["砲友滿屋 18-19話.zip"]
    },
    collection: {
      sourceAid: "390062",
      items: [{ aid: "388404", title: "砲友滿屋 18-19話" }],
      total: 1, limit: 30
    }
  });
  await importBackground("local-archive-baseline");
  const result = await env.send("390062", 67, undefined, "砲友滿屋", false);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  assert.equal(env.libraryPermissionQueries, 0);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].downloadMethod, "quick");
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].localFilePath, undefined);
});

test("旧下载记录不会阻止网页按钮创建新下载", async () => {
  const env = createEnvironment({
    libraryFiles: { comicName: "砲友滿屋", files: [] },
    localState: {
      version: 1, watches: [], updates: [], activity: [], lastScanAt: null,
      quickDownloads: [{
        aid: "388404", recordKey: "album:388404", comicName: "砲友滿屋",
        title: "砲友滿屋 18-19話", status: "downloaded",
        relativePath: "砲友滿屋/砲友滿屋 18-19話.zip",
        actualFilePath: "/Users/tester/Downloads/砲友滿屋/砲友滿屋 18-19話.zip",
        startedAt: "2026-09-28"
      }]
    },
    collection: {
      sourceAid: "390062",
      items: [{ aid: "388404", title: "砲友滿屋 18-19話" }],
      total: 1, limit: 30
    }
  });
  await importBackground("missing-local-beats-history");
  const result = await env.send("390062", 68, undefined, "砲友滿屋", false);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].recordKey, "album:388404",
    "旧历史记录仍保留");
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2);
});

test("旧独立话仍在下载时，合集按钮创建独立新任务", async () => {
  const childAid = "388405";
  const parentAid = "390062";
  const relativePath = "砲友滿屋/砲友滿屋 20-21話.zip";
  const filename = `/Users/tester/Downloads/${relativePath}`;
  const url = "https://dl1.wn01.download/old-388405.zip";
  const env = createEnvironment({
    localState: {
      version: 1,
      watches: [], updates: [], activity: [], lastScanAt: null,
      quickDownloads: [{
        aid: childAid, recordKey: `album:${childAid}`,
        title: "砲友滿屋 20-21話", comicName: "砲友滿屋",
        status: "downloading", relativePath, downloadId: 500,
        zipUrl: url, startedAt: "2026-09-28T17:05:00Z"
      }]
    },
    initialDownloads: new Map([[500, {
      id: 500, state: "in_progress", filename,
      url, finalUrl: url, mime: "application/zip", fileSize: 32, exists: true
    }]]),
    collection: {
      sourceAid: parentAid,
      items: [{ aid: childAid, title: "砲友滿屋 20-21話" }],
      total: 1, limit: 30
    }
  });
  await importBackground("collection-reuses-active-old-download");

  const result = await env.send(parentAid, 68, undefined, "砲友滿屋", false);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].recordKey, `album:${childAid}`);
  assert.equal(env.local.wnacgStateV1.quickDownloads[1].recordKey,
    `bundle:${parentAid}:${childAid}`);

  env.downloads.get(500).state = "complete";
  env.change({ id: 500, state: { current: "complete" } });
  await waitFor(() => env.local.wnacgStateV1.quickDownloads[0].status === "downloaded",
    "原下载任务应独立完成");
  assert.equal(env.local.wnacgStateV1.quickDownloads[1].status, "downloading");
  env.downloads.get(901).state = "complete";
  env.change({ id: 901, state: { current: "complete" } });
  await waitFor(() => env.local.wnacgStateV1.quickDownloads[1].status === "downloaded",
    "合集新任务应独立完成");
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 2);
  assert.equal(env.local.wnacgStateV1.quickDownloads[1].actualFilePath,
    `/Users/tester/Downloads/${relativePath}`);
});

test("合集一键下载完成会同步并合并旧独立话的失败进度", async () => {
  const childAid = "388406";
  const parentAid = "390062";
  const env = createEnvironment({
    localState: {
      version: 1, watches: [], quickDownloads: [], activity: [], lastScanAt: null,
      updates: [
        { aid: childAid, recordKey: `album:${childAid}`, comicName: "砲友滿屋",
          title: "砲友滿屋 22-23話", status: "failed", selected: true,
          error: "HTTP 503" },
        { aid: childAid, downloadAid: childAid, sourceAid: parentAid,
          recordKey: `bundle:${parentAid}:${childAid}`, isCollection: true,
          comicName: "砲友滿屋", title: "砲友滿屋 22-23話",
          status: "pending", selected: true }
      ]
    },
    collection: {
      sourceAid: parentAid,
      items: [{ aid: childAid, title: "砲友滿屋 22-23話" }],
      total: 1, limit: 30
    }
  });
  await importBackground("collection-completes-old-progress");

  const result = await env.send(parentAid, 69, undefined, "砲友滿屋", false);
  assert.equal(result.state, "downloading");
  env.downloads.get(901).state = "complete";
  env.change({ id: 901, state: { current: "complete" } });
  await waitFor(() => env.local.wnacgStateV1.updates.length === 2 &&
    env.local.wnacgStateV1.updates.every((record) => record.status === "downloaded"),
  "下载完成后应保留两条原始记录并标记已下载");
  assert.equal(env.local.wnacgStateV1.updates[0].recordKey, `album:${childAid}`);
  assert.equal(env.local.wnacgStateV1.updates[1].recordKey,
    `bundle:${parentAid}:${childAid}`);
  assert.equal(env.local.wnacgStateV1.updates[1].error, null);
});

test("合集新增章节时复用已完成批次，只下载新增子章节", async () => {
  const sourceAid = "390059";
  const items = Array.from({ length: 7 }, (_, index) => ({
    aid: String(390101 + index),
    title: `连载合集 ${index + 1}話`
  }));
  const chapterPage = (chapters) => ({
    code: 0,
    sid: sourceAid,
    list: chapters.map((item) => ({
      id: item.aid,
      name: item.title,
      dl2: `https://dl1.wn01.download/down/${item.aid}/${item.aid}.zip`
    })),
    total: chapters.length,
    page: 1,
    limit: 30
  });
  const collection = {
    sourceAid,
    items: items.slice(0, 2),
    total: 7,
    limit: 30,
    pages: { 1: chapterPage(items) }
  };
  const env = createEnvironment({ collection });
  await importBackground("serial-collection-seven-chapters");

  const first = await env.send(sourceAid, 66, undefined, "连载合集", false);
  assert.equal(first.state, "downloading", "下载页结构应覆盖缺失的卡片合集标签");
  assert.equal(env.downloadCalls, 1);
  assert.ok(env.fetchUrls.some((url) => url.includes(`sid=${sourceAid}&page=1`)));
  await finishChapters(env, 901, 7);
  await waitFor(() => env.sentMessages.at(-1)?.message.state === "complete",
    "七话完成后父按钮应显示完成");

  const eighth = { aid: "390108", title: "连载合集 8話" };
  collection.items = items.slice(0, 3);
  collection.total = 8;
  collection.pages[1] = chapterPage([...items, eighth]);
  const second = await env.send(sourceAid, 66, undefined, "连载合集", false);
  assert.equal(second.state, "downloading");
  assert.equal(env.downloadCalls, 8, "新增章节只启动新增的第八话");
  await finishChapter(env, 908);
  assert.equal(env.downloadCalls, 8, "已完成的前七话不应重复创建下载任务");
  assert.equal(env.downloadOptions.at(-1).filename, "连载合集/连载合集 8話.zip");
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 8,
    "新增章节应追加到原批次，历史记录不重复生成");
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].batchId,
    env.local.wnacgStateV1.quickDownloads[7].batchId);

  const third = await env.send(sourceAid, 66, undefined, "连载合集", false);
  assert.equal(third.state, "downloading");
  assert.equal(env.downloadCalls, 9,
    "全部完成且没有新增章节时，主动再次点击仍创建新的下载批次");
  assert.notEqual(
    env.local.wnacgStateV1.quickDownloads[0].batchId,
    env.local.wnacgStateV1.quickDownloads[8].batchId
  );
  await finishChapter(env, 909);
});

test("合集部分失败后再次点击从未完成子项续传", async () => {
  const sourceAid = "388290";
  const items = [
    { aid: "220001", title: "重试合集 1話" },
    { aid: "220002", title: "重试合集 2話" },
    { aid: "220003", title: "重试合集 3話" }
  ];
  const env = createEnvironment({
    collection: { sourceAid, items, total: 3, limit: 30 },
    downloadError: (attempt) => attempt === 2 ? new Error("network unavailable") : null
  });
  await importBackground("collection-partial-retry");

  const first = await env.send(sourceAid, 62, undefined, "重试合集", true);
  assert.equal(first.state, "downloading");
  assert.equal(env.downloadCalls, 1);
  await finishChapter(env, 901);
  await waitFor(() => env.downloadCalls === 2, "第一话完成后应尝试第二话");
  await waitFor(() => env.local.wnacgStateV1.quickDownloads.find(
    (item) => item.recordKey === `bundle:${sourceAid}:220002`
  )?.status === "failed", "第二话创建失败应被记录");
  assert.equal(env.downloadCalls, 2, "网络失败后不应继续提交第三话");
  assert.equal(env.local.wnacgStateV1.quickDownloads[2].status, "paused");
  await waitFor(
    () => env.sentMessages.at(-1)?.message.state === "error",
    "其余子项结束后父按钮应显示可重试错误"
  );

  const retry = await env.send(sourceAid, 62, undefined, "重试合集", true);
  assert.equal(retry.state, "downloading");
  assert.equal(env.downloadCalls, 3);
  await finishChapters(env, 903, 2);
  assert.equal(env.downloadCalls, 4, "续传只应为失败和暂停的两话创建任务");
  assert.deepEqual(env.downloadOptions.slice(2).map((item) => item.filename),
    items.slice(1).map((item) => `重试合集/${item.title}.zip`));
  await waitFor(
    () => env.sentMessages.at(-1)?.message.state === "complete",
    "失败子项重试成功后父按钮应完成"
  );
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 3);
  assert.ok(env.local.wnacgStateV1.quickDownloads.every((item) => item.status === "downloaded"));
  assert.equal(
    new Set(env.local.wnacgStateV1.quickDownloads.map((item) => item.batchId)).size,
    1,
    "续传应复用原批次，不新增历史批次"
  );
});

test("超过 30 话的合集会读取分页接口并下载完整清单", async () => {
  const sourceAid = "388291";
  const firstPageItems = Array.from({ length: 30 }, (_, index) => ({
    aid: String(300001 + index),
    title: `分页合集 ${index + 1}話`
  }));
  const env = createEnvironment({
    collection: {
      sourceAid,
      items: firstPageItems,
      total: 31,
      limit: 30,
      pages: {
        2: {
          code: 0,
          list: [{
            id: 300031,
            idx: 31,
            name: "分页合集 31話",
            dl2: "https://dl1.wn01.download/down/300031/300031.zip?n=300031"
          }],
          total: 31,
          page: 2,
          limit: 30
        }
      }
    }
  });
  await importBackground("collection-pagination");

  const result = await env.send(sourceAid, 63, undefined, "分页合集", true);
  assert.equal(result.state, "downloading");
  assert.equal(env.downloadCalls, 1, "分页合集也只允许一个进行中的 ZIP");
  assert.equal(
    env.fetchUrls[1],
    `https://www.wnacg.com/?ctl=download&act=chapters&sid=${sourceAid}&page=2`
  );
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 31);
  assert.equal(env.local.wnacgStateV1.quickDownloads.at(-1).title, "分页合集 31話");
  await finishChapter(env, 901, "interrupted", "NETWORK_FAILED");
  assert.equal(env.downloadCalls, 1, "网络失败后不应提交其余 30 话");
});

test("合集章节清单不完整时在创建任何 Chrome 下载前终止", async () => {
  const sourceAid = "388293";
  const env = createEnvironment({
    collection: {
      sourceAid,
      items: [
        { aid: "240001", title: "残缺合集 1話" },
        { aid: "240002", title: "残缺合集 2話" }
      ],
      total: 3,
      limit: 30
    }
  });
  await importBackground("collection-incomplete");

  const result = await env.send(sourceAid, 64, undefined, "残缺合集", true);
  assert.equal(result.ok, false);
  assert.match(result.message, /章节清单不完整/);
  assert.equal(env.downloadCalls, 0);
  assert.deepEqual(env.local.wnacgStateV1.quickDownloads, []);
});

test("合集写回清单时保留旧版父 aid 历史但不计入当前下载", async () => {
  const sourceAid = "388294";
  const env = createEnvironment({
    collection: {
      sourceAid,
      items: [
        { aid: "250001", title: "迁移合集 1話" },
        { aid: "250002", title: "迁移合集 2話" }
      ],
      total: 2,
      limit: 30
    },
    localState: {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: [{
        aid: sourceAid,
        title: "迁移合集",
        comicName: "迁移合集",
        status: "failed",
        relativePath: "迁移合集/迁移合集.zip",
        error: "旧版父记录"
      }],
      activity: [],
      lastScanAt: null
    }
  });
  await importBackground("collection-remove-legacy-parent");

  const result = await env.send(sourceAid, 65, undefined, "迁移合集", true);
  assert.equal(result.state, "downloading");
  assert.equal(env.local.wnacgStateV1.quickDownloads.length, 3);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].aid, sourceAid);
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].error, "旧版父记录");
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].supersededByCollection, true);
  assert.deepEqual(
    env.local.wnacgStateV1.quickDownloads.slice(1).map((item) => item.recordKey),
    [`bundle:${sourceAid}:250001`, `bundle:${sourceAid}:250002`]
  );
  assert.ok(env.local.wnacgStateV1.quickDownloads.slice(1)
    .every((item) => item.sourceAid === sourceAid));
});

test("Service Worker 冷唤醒时 onDeterminingFilename 异步等待路径映射并避免误删文件", async () => {
  const zipUrl = "https://dl1.wn01.download/down/386240/cold-wake.zip?n=abc";
  const expectedRel = "测试漫画/测试漫画 1話.zip";
  const env = createEnvironment({
    sessionDelayMs: 30,
    initialSession: {
      wnacgFilenamePaths: {
        [zipUrl]: expectedRel,
        "https://dl1.wn01.download/down/386240/cold-wake.zip": expectedRel
      },
      wnacgQuickDownloads: {
        "555": {
          aid: "386240",
          downloadAid: "386240",
          sourceAid: "386240",
          recordKey: "album:386240",
          batchId: "b-cold",
          comicName: "测试漫画",
          title: "测试漫画 1話",
          zipUrl,
          relativePath: expectedRel,
          tabIds: []
        }
      }
    },
    localState: {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: [{
        aid: "386240",
        downloadAid: "386240",
        sourceAid: "386240",
        recordKey: "album:386240",
        batchId: "b-cold",
        comicName: "测试漫画",
        title: "测试漫画 1話",
        zipUrl,
        relativePath: expectedRel,
        status: "downloading",
        downloadId: 555
      }],
      activity: [],
      lastScanAt: null
    },
    initialDownloads: new Map([[555, {
      id: 555,
      state: "in_progress",
      url: zipUrl,
      finalUrl: zipUrl,
      filename: "/Users/tester/Downloads/server-hash.zip",
      mime: "application/zip",
      fileSize: 1024,
      exists: true
    }]])
  });

  await importBackground("cold-wake-determining-filename");

  // 1. 其他扩展的下载必须直接忽略放行（同步返回 undefined）
  let foreignSuggestCalls = 0;
  const foreignRet = env.determiningFilenameListener(
    { id: 999, url: zipUrl, finalUrl: zipUrl, byExtensionId: "other-ext-id" },
    () => { foreignSuggestCalls += 1; }
  );
  assert.equal(foreignRet, undefined);
  assert.equal(foreignSuggestCalls, 0);

  // 2. 冷唤醒瞬间本扩展下载进入监听：必须返回 true 并在 storage.session 恢复后异步 suggest
  const ownSuggested = deferred();
  const ret = env.determiningFilenameListener(
    { id: 555, url: zipUrl, finalUrl: zipUrl, byExtensionId: "test-ext-id" },
    (value) => ownSuggested.resolve(value)
  );
  assert.equal(ret, true, "冷唤醒未就绪时必须返回字面量 true 声明异步 suggest");

  // 3. 冷唤醒瞬间未知非本扩展 URL 也应在恢复完成后调用无参 suggest() 放行
  const unknownSuggested = deferred();
  const unknownRet = env.determiningFilenameListener(
    { id: 556, url: "https://example.com/other.bin", finalUrl: "https://example.com/other.bin" },
    (value) => unknownSuggested.resolve(value)
  );
  assert.equal(unknownRet, true);

  const [ownValue, unknownValue] = await Promise.all([ownSuggested.promise, unknownSuggested.promise]);
  assert.deepEqual(ownValue, { filename: expectedRel, conflictAction: "uniquify" });
  assert.equal(unknownValue, undefined, "未命中映射时应调用无参 suggest() 放行");

  // 4. 按建议路径落盘完成后，终检成功且绝不调用 removeFile 误删
  env.downloads.get(555).filename = `/Users/tester/Downloads/${ownValue.filename}`;
  env.downloads.get(555).state = "complete";
  env.change({ id: 555, state: { current: "complete" } });
  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads[0].status === "downloaded",
    "冷唤醒恢复后的下载应正常收敛为 downloaded"
  );
  assert.deepEqual(env.removedFiles, []);
});

test("合集恢复遇到缺少 downloadId 的 downloading 记录时暂停队列并支持再次点击续传", async () => {
  const sourceAid = "399100";
  const batchId = "deadlock-batch";
  const items = [
    { aid: "399101", title: "恢复合集 1話" },
    { aid: "399102", title: "恢复合集 2話" }
  ];
  const env = createEnvironment({
    collection: { sourceAid, items, total: 2, limit: 30 },
    localState: {
      version: 1,
      watches: [],
      updates: [],
      quickDownloads: [
        {
          aid: "399101",
          downloadAid: "399101",
          sourceAid,
          recordKey: `bundle:${sourceAid}:399101`,
          batchId,
          title: "恢复合集 1話",
          sourceTitle: "恢复合集",
          comicName: "恢复合集",
          isCollection: true,
          collectionTotal: 2,
          status: "downloading",
          downloadId: null
        },
        {
          aid: "399102",
          downloadAid: "399102",
          sourceAid,
          recordKey: `bundle:${sourceAid}:399102`,
          batchId,
          title: "恢复合集 2話",
          sourceTitle: "恢复合集",
          comicName: "恢复合集",
          isCollection: true,
          collectionTotal: 2,
          status: "queued"
        }
      ],
      activity: [],
      lastScanAt: null
    }
  });
  await importBackground("collection-missing-download-id-recovery");
  await waitFor(
    () => env.local.wnacgStateV1.quickDownloads[1].status === "paused",
    "缺少 downloadId 的合集子话恢复失败后应暂停剩余 queued 队列"
  );
  assert.equal(env.local.wnacgStateV1.quickDownloads[0].status, "failed");

  const states = await env.states([sourceAid], 70);
  assert.equal(states.states[sourceAid], "error", "按钮应转为可重试错误态而非永久 downloading 死锁");

  const resumed = await env.send(sourceAid, 70, undefined, "恢复合集", true);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.state, "downloading");
  assert.equal(env.downloadCalls, 1, "再次点击应立即从未完成话数续传");
});

test("WNACG_OPEN_SIDE_PANEL 严格校验来源、在任何 await 前同步调用 sidePanel.open 并处理错误降级", async () => {
  const env = createEnvironment();
  await importBackground("open-side-panel-sync");

  // 1. 拒绝非 wnACG 来源、详情页以及缺少 windowId/tabId 的发送方
  const rejectedForeign = await env.openSidePanel(
    { intent: "download" },
    { tab: { id: 9, windowId: 10, url: "https://evil.example/albums-index.html" } }
  );
  assert.equal(rejectedForeign.ok, false);
  assert.equal(env.sidePanelOpenCalls.length, 0);

  const rejectedDetail = await env.openSidePanel(
    { intent: "download" },
    { tab: { id: 9, windowId: 10, url: "https://www.wnacg.com/photos-index-aid-12345.html" } }
  );
  assert.equal(rejectedDetail.ok, false);
  assert.equal(env.sidePanelOpenCalls.length, 0);

  const rejectedNoTarget = await env.openSidePanel(
    { intent: "download" },
    { url: "https://www.wnacg.com/albums-index-cate-20.html" }
  );
  assert.equal(rejectedNoTarget.ok, false);
  assert.equal(env.sidePanelOpenCalls.length, 0);

  // 2. 合法请求必须在 onMessage 同步返回前、且在 session.set 与 runtime.sendMessage 之前同步调用 sidePanel.open({ windowId })
  env.sidePanelEventLog.length = 0;
  const opened = await env.openSidePanel(
    { intent: "add-watch", prefix: "秘密教学" },
    { tab: { id: 42, windowId: 10, url: "https://www.wnacg.com/albums-index-cate-20.html" } }
  );
  assert.equal(opened.ok, true);
  assert.equal(opened.windowId, 10);
  assert.deepEqual(env.sidePanelOpenCalls, [{ windowId: 10 }]);

  const openIdx = env.sidePanelEventLog.indexOf("sidePanel.open:sync");
  const sessionIdx = env.sidePanelEventLog.indexOf("session.set:wnacgSidePanelIntent");
  const msgIdx = env.sidePanelEventLog.indexOf("runtime.sendMessage:WNACG_SIDE_PANEL_INTENT");
  const returnIdx = env.sidePanelEventLog.indexOf("onMessage:return");
  assert.ok(openIdx !== -1 && sessionIdx !== -1 && msgIdx !== -1 && returnIdx !== -1);
  assert.ok(openIdx < sessionIdx, "sidePanel.open 必须在 storage.session.set 之前同步调用");
  assert.ok(openIdx < msgIdx, "sidePanel.open 必须在 runtime.sendMessage 之前同步调用");
  assert.ok(openIdx < returnIdx, "sidePanel.open 必须在 onMessage 同步返回前完成发起，避免丢失用户手势");

  assert.equal(env.session.wnacgSidePanelIntent[0].intent, "add-watch");
  assert.equal(env.session.wnacgSidePanelIntent[0].prefix, "秘密教学");
  assert.equal(env.session.wnacgSidePanelIntent[0].sourceTabId, 42);
  assert.equal(typeof env.session.wnacgSidePanelIntent[0].createdAt, "number");
  assert.equal(env.runtimeMessages.at(-1).type, "WNACG_SIDE_PANEL_INTENT");
  assert.equal(env.runtimeMessages.at(-1).intent, "add-watch");
  assert.equal(env.runtimeMessages.at(-1).prefix, "秘密教学");
  assert.equal(env.runtimeMessages.at(-1).sourceTabId, 42);

  // 3. 缺少 windowId 时无法保证意图窗口归属
  const fallbackTab = await env.openSidePanel(
    { intent: "scan" },
    { tab: { id: 77, url: "https://www.wnacg.com/search/?q=test" } }
  );
  assert.equal(fallbackTab.ok, false);
  assert.equal(env.sidePanelOpenCalls.length, 1);
  assert.equal(env.session.wnacgSidePanelIntent[0].windowId, 10);
  assert.equal(env.session.wnacgSidePanelIntent[0].requestId, env.runtimeMessages.at(-1).requestId);

  // 4. chrome.sidePanel.open 拒绝时返回 { ok: false, error } 并清理刚写入的 session intent
  const failEnv = createEnvironment({
    sidePanelOpenError: new Error("sidePanel.open() may only be called in response to a user gesture.")
  });
  await importBackground("open-side-panel-error");
  const failed = await failEnv.openSidePanel(
    { intent: "download" },
    { tab: { id: 48, windowId: 10, url: "https://www.wnacg.com/" } }
  );
  assert.equal(failed.ok, false);
  assert.match(failed.error, /user gesture/i);
  assert.equal(failEnv.session.wnacgSidePanelIntent, undefined, "展开失败后应清理待消费的 session intent");
});

const scanWatch = { id: "watch", prefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" };
const scanSession = () => ({
  [SESSION_INDEX_KEY]: serializeArchiveIndex(new Map([[scanWatch.prefix, []]]), {
    libraryName: "漫画库", directoryRevision: "initial"
  })
});
const scanPage = (...ids) => ids.map((id) =>
  `<li class="gallary_item"><div class="title"><a href="/photos-index-aid-${id}.html">后台漫画 ${id}話</a></div></li>`
).join("");

test("后台检查跨 Worker 重载复用会话索引，每轮请求新页面并实时更新进度，侧栏打开零次", async () => {
  let aid = 101;
  const snapshotTabs = [];
  const env = createEnvironment({
    localState: { watches: [scanWatch] }, initialSession: scanSession(),
    readSnapshot(tabId) { snapshotTabs.push(tabId); return null; },
    scanFetch: async (url, options) => {
      assert.match(url, /albums-index-cate-20/);
      assert.equal(options.cache, "no-store");
      assert.equal(options.credentials, "include");
      return new Response(scanPage(aid, aid - 1));
    }
  });
  await importBackground("scan-first");
  assert.equal((await env.scanMessage("WNACG_GET_SESSION_SCAN_STATUS")).sessionIndexReady, true);
  assert.equal((await env.scanMessage()).totalAdded, 1);
  aid = 102;
  await importBackground("scan-worker-reload");
  assert.equal((await env.scanMessage()).totalAdded, 1);
  assert.deepEqual(env.local.wnacgStateV1.updates.map(({ aid }) => aid), ["101", "102"]);
  assert.equal(env.local.wnacgStateV1.watches[0].baselineAid, "102");
  assert.equal(env.fetchUrls.length, 2);
  assert.deepEqual(snapshotTabs, [77, 77]);
  assert.deepEqual(env.sidePanelOpenCalls, []);
  assert.deepEqual(env.offscreenCalls.map(({ reasons }) => reasons), [["DOM_PARSER"]]);
  assert.ok(env.scanProgress.some(({ busy, progress }) => busy && progress.current === 1));
  assert.equal(env.local.wnacgDirSummaryV1.busy, false);
});

test("后台检查拒绝外部来源，缺索引及新增未覆盖关注时明确回退", async () => {
  for (const initialSession of [{}, scanSession()]) {
    const env = createEnvironment({
      localState: { watches: [scanWatch, { ...scanWatch, id: "new", prefix: "新关注" }] },
      initialSession
    });
    await importBackground("scan-missing");
    const status = await env.scanMessage("WNACG_GET_SESSION_SCAN_STATUS");
    assert.deepEqual(status.sessionCoveredPrefixes, initialSession[SESSION_INDEX_KEY]?.coveredPrefixes || []);
    assert.equal((await env.scanMessage()).state, status.sessionIndexReady ? "session_index_uncovered" : "session_index_missing");
    assert.equal((await env.scanMessage("WNACG_BACKGROUND_SCAN", { tab: { url: "https://evil.example/" } })).ok, false);
    assert.deepEqual(env.sidePanelOpenCalls, []);
    assert.deepEqual(env.fetchUrls, []);
  }
});

test("扫描锁拒绝后台连点与侧栏并发，网络失败后释放锁且基线和候选均未提交", async () => {
  const start = deferred();
  const resume = deferred();
  const env = createEnvironment({
    localState: { watches: [scanWatch] }, initialSession: scanSession(),
    initialSummary: { busy: true, panelScan: true, panelBusy: true },
    scanFetch: async (url) => {
      if (url.includes("page-2")) {
        start.resolve();
        await resume.promise;
        return new Response("请求失败", { status: 503 });
      }
      return new Response(scanPage(101));
    }
  });
  await importBackground("scan-lock");
  assert.equal((await env.scanMessage("WNACG_GET_SESSION_SCAN_STATUS")).sessionIndexReady, true);
  assert.equal(env.local.wnacgDirSummaryV1.busy, false, "状态查询清理已中断扫描");
  const running = env.scanMessage();
  await start.promise;
  assert.equal((await env.scanMessage()).state, "scan_busy");
  assert.equal((await withScanLock(() => assert.fail("侧栏不能取得同一把锁"))).state, "scan_busy");
  assert.equal((await env.scanMessage("WNACG_GET_SESSION_SCAN_STATUS")).sessionIndexReady, true);
  assert.equal(env.local.wnacgDirSummaryV1.busy, true);
  resume.resolve();
  assert.equal((await running).state, "error");
  assert.equal(env.local.wnacgStateV1.watches[0].baselineAid, "100");
  assert.equal(env.local.wnacgStateV1.lastScanAt, undefined);
  assert.deepEqual(env.local.wnacgStateV1.updates || [], []);
  assert.equal(env.local.wnacgDirSummaryV1.busy, false);
  assert.match(env.local.wnacgDirSummaryV1.backgroundScan.error, /503/);
  await setImmediate();
  assert.equal(await withScanLock(() => "已释放"), "已释放");
});

const batchMessage = (env, recordKeys, mode = "selected", sender) => env.message({
  type: "WNACG_FLOATING_BATCH_DOWNLOAD", recordKeys, mode
}, sender);
const batchRecord = (aid, patch = {}) => ({
  aid: String(aid), recordKey: `album:${aid}`, comicName: scanWatch.prefix, watchId: scanWatch.id,
  title: `${scanWatch.prefix} ${aid}話`, status: "pending", selected: true, ...patch
});

async function finishFloating(env, id, state = "complete", error) {
  await waitFor(() => env.downloads.has(id), `浮窗下载 ${id} 未启动`);
  Object.assign(env.downloads.get(id), { state, error });
  env.change({ id, state: { current: state }, error: { current: error } });
}

test("浮窗选中批次并发下载，单项失败后继续，完成即写入会话，后续 Check 不复活洗版项", async () => {
  const old = { fileName: "后台漫画 102話.zip", relativePath: "后台漫画/后台漫画 102話.zip",
    chapter: { label: "102话", tags: "", uncensored: false }, source: "library" };
  const session = scanSession();
  session[SESSION_INDEX_KEY].entries[0][1].push(old);
  session[SESSION_INDEX_KEY].archiveCount = 1;
  const updated = batchRecord(102, { title: "后台漫画 102話 [無修正]", replacement: old });
  const env = createEnvironment({
    localState: { watches: [scanWatch], updates: [batchRecord(101), updated, batchRecord(103)] },
    initialSession: session,
    scanFetch: async (url) => {
      if (url.includes("download-index")) {
        const aid = url.match(/(\d+)\.html/u)[1];
        const host = aid === "102" ? "dl2.wn01.download" : "dl1.wn01.download";
        return new Response(downloadPage(aid, `测试漫画 ${aid}話`, host));
      }
      return new Response(scanPage(100) + scanPage(102).replace("102話", "102話 [無修正]"));
    }
  });
  await importBackground("floating-batch-selected");
  const running = batchMessage(env, ["album:101", "album:102", "album:404"]);
  await waitFor(() => env.downloads.size === 2, "两项应并发启动");
  assert.equal(env.downloadCalls, 2);
  assert.equal((await env.scanMessage()).state, "scan_busy");
  assert.match(env.local.wnacgDirSummaryV1.progress.label, /正在下载 2 项（已完成 0\/2）/);
  const dl101Entry = [...env.downloads.entries()].find(([, item]) => item.url.includes("test-101.zip"));
  const dl102Entry = [...env.downloads.entries()].find(([, item]) => item.url.includes("test-102.zip"));
  assert.ok(dl101Entry && dl102Entry);
  const [id101] = dl101Entry;
  const [id102, item102] = dl102Entry;
  await finishFloating(env, id101, "interrupted", "NETWORK_FAILED");
  await waitFor(() => /正在下载 1 项（已完成 1\/2）/.test(env.local.wnacgDirSummaryV1.progress.label), "完成后应更新多任务汇总进度");
  item102.filename = item102.filename.replace(/\.zip$/u, " (1).zip");
  await finishFloating(env, id102);
  assert.deepEqual(await running, { ok: true, succeeded: 1, failed: 1, skipped: 1, hasReplacementNotice: true });
  assert.equal(env.local.wnacgDirSummaryV1.busy, false);
  const [failed, completed, unrequested] = env.local.wnacgStateV1.updates;
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /网络连接失败/);
  assert.equal(unrequested.status, "pending");
  assert.equal(completed.status, "downloaded");
  assert.equal(completed.selected, false);
  assert.equal(completed.downloadMethod, "floating-chrome");
  const opt102 = env.downloadOptions.find((opt) => opt.url.includes("test-102.zip"));
  assert.equal(completed.savedRelativePath, opt102.filename.replace(/\.zip$/u, " (1).zip"));
  assert.equal(completed.savedFileName, completed.savedRelativePath.split("/").at(-1));
  assert.deepEqual(env.sidePanelOpenCalls, []);
  assert.ok(env.removedFiles.every((id) => id === id101), "只可清理本次失败下载，保留旧档与新版");
  assert.match(env.local.wnacgStateV1.activity[0].message, /已保存至 Chrome 默认下载目录，未自动删除旧版 ZIP/);
  const index = env.session[SESSION_INDEX_KEY];
  assert.deepEqual(index.entries, session[SESSION_INDEX_KEY].entries);
  assert.equal(index.floatingDownloads[0].savedRelativePath, completed.savedRelativePath);
  assert.equal((await env.scanMessage()).ok, true);
  assert.equal(env.local.wnacgStateV1.updates[1].status, "downloaded");
  assert.equal(env.local.wnacgStateV1.updates[1].downloadMethod, "floating-chrome");
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

test("浮窗重试只接受失败项，优先按同版合集主记录取链接，不同步无修正版", async () => {
  const collection = { sourceAid: "9000", items: [{ aid: "102", title: "后台漫画 102話" }] };
  const env = createEnvironment({ collection, localState: { watches: [scanWatch], updates: [
    batchRecord(101), batchRecord(102, { status: "failed" }),
    batchRecord(102, { recordKey: "bundle:9000:102", sourceAid: "9000", downloadAid: "102", isCollection: true }),
    batchRecord(102, { recordKey: "bundle:9001:102", sourceAid: "9001", downloadAid: "102", isCollection: true,
      title: "后台漫画 102話 [無修正]" })
  ] } });
  await importBackground("floating-batch-retry");
  const result = batchMessage(env, ["album:101", "album:102"], "retry");
  await finishFloating(env, 901);
  assert.deepEqual(await result, { ok: true, succeeded: 1, failed: 0, skipped: 1, hasReplacementNotice: false });
  assert.match(env.downloadOptions[0].url, /down\/102\/102\.zip/);
  assert.deepEqual(env.local.wnacgStateV1.updates.map(({ status }) => status), ["pending", "downloaded", "downloaded", "pending"]);
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

test("浮窗批次拒绝外部来源与非显式批次参数", async () => {
  const env = createEnvironment({ localState: { updates: [batchRecord(101)] } });
  await importBackground("floating-batch-invalid");
  assert.match((await batchMessage(env, ["album:101"], "selected", {
    tab: { url: "https://evil.example/albums-index.html" }
  })).message, /拒绝/);
  assert.equal((await batchMessage(env, null)).ok, false);
  assert.equal((await batchMessage(env, ["album:101"], "all")).ok, false);
  assert.equal(env.downloadCalls, 0);
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

test("普通版下载期间同键变为无修正版时，不以普通版结果覆盖新版", async () => {
  const env = createEnvironment({ initialSession: scanSession(), localState: { updates: [batchRecord(101)] } });
  await importBackground("floating-version-changed");
  const running = batchMessage(env, ["album:101"]);
  await waitFor(() => env.downloads.has(901), "普通版应开始下载");
  const upgrade = batchRecord(101, { title: "后台漫画 101話 [無修正]" });
  await chrome.storage.local.set({ wnacgStateV1: { ...env.local.wnacgStateV1, updates: [upgrade] } });
  await finishFloating(env, 901);
  assert.equal((await running).succeeded, 1);
  assert.deepEqual(env.local.wnacgStateV1.updates, [upgrade]);
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

const addWatchMessage = (env, prefix, sender) => env.message({
  type: "WNACG_BACKGROUND_ADD_WATCH", prefix, sourceTabId: 999
}, sender);

test("浮窗用发送标签快照添加关注，一次写入基线与候选，已覆盖时 Check 不打开侧栏", async () => {
  const snapshotTabs = [];
  const env = createEnvironment({ initialSession: scanSession(), readSnapshot(tabId) {
    snapshotTabs.push(tabId);
    return { url: "https://www.wnacg.com/albums-index.html", albums: [102, 101].map((aid) => ({
      aid: String(aid), title: `后台漫画 ${aid}話`
    })) };
  }, scanFetch: async (url) => url.includes("download-index") ? new Response(downloadPage(102)) : new Response(scanPage(102)) });
  await importBackground("floating-add-watch");
  const result = await addWatchMessage(env, " 后台漫画 ");
  assert.equal(result.ok, true);
  assert.equal(result.totalAdded, 2);
  assert.equal(result.sessionIndexNeedsRefresh, false);
  assert.deepEqual(snapshotTabs, [77]);
  const { watches, updates, activity } = env.local.wnacgStateV1;
  assert.equal(watches[0].baselineAid, "102");
  assert.deepEqual(updates.map(({ aid, watchId }) => [aid, watchId]), [["102", watches[0].id], ["101", watches[0].id]]);
  assert.ok(activity.some((entry) => entry.message.includes("已添加关注“后台漫画”")));
  const duplicate = await addWatchMessage(env, "后台漫画");
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.message, /已在关注列表/);
  assert.equal(env.localWrites.filter((value) => value.wnacgStateV1).length, 1);
  assert.equal((await env.scanMessage()).ok, true);
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

test("浮窗添加未覆盖的合集关注只读触发标签，明确要求刷新本地索引", async () => {
  const collection = { sourceAid: "9000", items: [{ aid: "102", title: "新合集 1話" }, { aid: "103", title: "新合集 2話" }] };
  const detailUrl = "https://www.wnacg.com/photos-index-aid-9000.html";
  const env = createEnvironment({ collection, initialSession: scanSession(), readSnapshot(tabId) {
    assert.equal(tabId, 12);
    return { url: detailUrl, detailAid: "9000", title: "新合集", albums: [] };
  } });
  await importBackground("floating-add-uncovered");
  const sender = { tab: { id: 12, url: detailUrl } };
  assert.equal((await addWatchMessage(env, "  ", sender)).ok, false);
  assert.equal((await addWatchMessage(env, "新合集", { tab: { id: 12, url: "https://evil.example/" } })).ok, false);
  const result = await addWatchMessage(env, "新合集", sender);
  assert.equal(result.ok, true);
  assert.equal(result.sessionIndexNeedsRefresh, true);
  assert.deepEqual(env.local.wnacgStateV1.watches[0].collectionBaselineChapterIds, ["102", "103"]);
  assert.deepEqual(env.local.wnacgStateV1.updates.map(({ recordKey }) => recordKey), ["bundle:9000:102", "bundle:9000:103"]);
  assert.ok(env.local.wnacgStateV1.updates.every((record) => !record.localCheckedAt));
  assert.deepEqual(env.session[SESSION_INDEX_KEY].coveredPrefixes, [scanWatch.prefix]);
  assert.equal((await env.scanMessage()).state, "session_index_uncovered");
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

test("浮窗添加关注从标签第一页建基线，离屏解析并用已覆盖 ZIP 去重", async () => {
  const initialSession = scanSession();
  initialSession[SESSION_INDEX_KEY].entries[0][1].push({
    fileName: "后台漫画 102話.zip", relativePath: "后台漫画/后台漫画 102話.zip", stem: "后台漫画 102話",
    chapter: { label: "102话", tags: "", uncensored: false }
  });
  const env = createEnvironment({ initialSession, readSnapshot() {
    return { url: "https://www.wnacg.com/albums-index-page-2-tag-42.html",
      albums: [{ aid: "101", title: "后台漫画 101話" }] };
  }, scanFetch: async (url) => {
    if (url.includes("download-index")) return new Response(downloadPage(102));
    return new Response(url.includes("page-3") ? "<html>末页</html>" : scanPage(102));
  } });
  await importBackground("floating-add-tag");
  const result = await addWatchMessage(env, "后台漫画");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.totalAdded, 1);
  assert.equal(env.local.wnacgStateV1.watches[0].baselineAid, "102");
  assert.deepEqual(env.local.wnacgStateV1.updates.map(({ aid, status }) => [aid, status]), [["102", "downloaded"], ["101", "pending"]]);
  assert.equal(env.fetchUrls.filter((url) => url.includes("page-1-tag")).length, 1);
  assert.deepEqual(env.offscreenCalls.map(({ reasons }) => reasons), [["DOM_PARSER"]]);
  assert.deepEqual(env.sidePanelOpenCalls, []);
});

function buildMinimalValidZip(entryName = "001.jpg", text = "native-zip-body") {
  const nameBuf = Buffer.from(entryName, "utf8");
  const dataBuf = Buffer.from(text, "utf8");
  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt32LE(dataBuf.length, 18);
  lfh.writeUInt32LE(dataBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lfh, 30);
  const cdOff = lfh.length + dataBuf.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt32LE(dataBuf.length, 20);
  cd.writeUInt32LE(dataBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  nameBuf.copy(cd, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOff, 16);
  return Buffer.concat([lfh, dataBuf, cd, eocd]);
}

function createRealNativeConnector(configPath, origin = "chrome-extension://test-ext-id/") {
  const hostPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../native-host/host.mjs");
  return () => {
    const child = spawn(process.execPath, [hostPath, origin], {
      env: { ...process.env, WNACG_HELPER_CONFIG: configPath },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const msgListeners = new Set();
    const discListeners = new Set();
    let buf = Buffer.alloc(0);
    child.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
        buf = buf.subarray(4 + len);
        for (const fn of [...msgListeners]) fn(msg);
      }
    });
    child.on("exit", () => {
      for (const fn of [...discListeners]) fn();
    });
    return {
      onMessage: { addListener: (fn) => msgListeners.add(fn), removeListener: (fn) => msgListeners.delete(fn) },
      onDisconnect: { addListener: (fn) => discListeners.add(fn), removeListener: (fn) => discListeners.delete(fn) },
      postMessage(msg) {
        const body = Buffer.from(JSON.stringify(msg), "utf8");
        const head = Buffer.alloc(4);
        head.writeUInt32LE(body.length, 0);
        child.stdin.write(Buffer.concat([head, body]));
      },
      disconnect() {
        child.stdin.end();
      }
    };
  };
}

test("Native Host 就绪时：浮窗 Check、添加关注与批量下载直连真实磁盘并完成无修正洗版，全程 0 弹侧栏", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-native-"));
  const rootDir = path.join(tmpDir, "韩漫");
  const comicDir = path.join(rootDir, "后台漫画");
  fs.mkdirSync(comicDir, { recursive: true });
  const oldZipBytes = buildMinimalValidZip("old.jpg", "old-normal-edition");
  const newZipBytes = buildMinimalValidZip("new.jpg", "new-uncensored-edition");
  const oldZipPath = path.join(comicDir, "后台漫画 101話 [中国翻訳].zip");
  fs.writeFileSync(oldZipPath, oldZipBytes);
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  const fetchInitLog = [];
  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: createRealNativeConnector(configPath) },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: [],
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url, options) => {
        fetchInitLog.push({ url, options });
        if (url.includes("albums-index")) {
          return new Response(`
            <li class="gallary_item"><div class="title"><a href="/photos-index-aid-101.html">后台漫画 101話 [無修正] [中国翻訳]</a></div></li>
            <li class="gallary_item"><div class="title"><a href="/photos-index-aid-100.html">后台漫画 100話 [中国翻訳]</a></div></li>
          `);
        }
        if (url.includes("download-index-aid-101")) {
          return new Response(downloadPage(101, "后台漫画 101話 [無修正] [中国翻訳]"));
        }
        if (url.includes("test-101.zip")) {
          return new Response(newZipBytes, {
            status: 200,
            headers: {
              "content-type": "application/zip",
              "content-length": String(newZipBytes.length)
            }
          });
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("bg-native-e2e");

    // 1. 来源校验：恶意站被拒绝，wnACG 站与 app.html 放行并同步 wnacgDirSummaryV1.native
    assert.equal((await env.message({ type: "WNACG_NATIVE_STATUS" }, { tab: { url: "https://evil.example/" } })).ok, false);
    const status = await env.message({ type: "WNACG_NATIVE_STATUS" }, { id: "test-ext-id", url: "chrome-extension://test-ext-id/app.html" });
    assert.equal(status.ok, true);
    assert.equal(status.connected, true);
    assert.equal(status.mounted, true);
    assert.equal(status.writable, true);
    assert.equal(env.local.wnacgDirSummaryV1.native.mounted, true);

    // 2. 无 session 索引直接执行 WNACG_BACKGROUND_SCAN，实盘识别无修正待替换候选
    const scanRes = await env.scanMessage("WNACG_BACKGROUND_SCAN");
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.backend, "native");
    assert.equal(scanRes.totalAdded, 1);
    const candidate = env.local.wnacgStateV1.updates.find((u) => u.aid === "101");
    assert.ok(candidate);
    assert.ok(candidate.replacement, "应识别出实盘中的唯一普通版作为待替换旧档");

    // 3. 浮窗批量下载：经 SW fetch(credentials:'omit', cache:'no-store') 直写临时目录并自动删旧版
    const dlRes = await batchMessage(env, ["album:101"], "selected");
    assert.equal(dlRes.ok, true);
    assert.equal(dlRes.backend, "native");
    assert.equal(dlRes.succeeded, 1);
    assert.equal(dlRes.hasReplacementNotice, false);
    assert.equal(env.downloadCalls, 0, "Native 模式不应走 Chrome Downloads");

    const zipFetch = fetchInitLog.find((item) => item.url.includes("test-101.zip"));
    assert.equal(zipFetch.options.credentials, "omit");
    assert.equal(zipFetch.options.cache, "no-store");

    const savedRec = env.local.wnacgStateV1.updates.find((u) => u.aid === "101");
    assert.equal(savedRec.status, "downloaded");
    assert.equal(savedRec.downloadMethod, "native-host");
    assert.equal(savedRec.replacedFilePath, "后台漫画/后台漫画 101話 [中国翻訳].zip");
    assert.equal(fs.existsSync(oldZipPath), false, "旧普通版 ZIP 应已安全删除");
    const newZipPath = path.join(rootDir, savedRec.savedRelativePath);
    assert.deepEqual(fs.readFileSync(newZipPath), newZipBytes);

    // 4. 添加关注直连实盘扫描去重，不要求侧栏刷新索引
    const addRes = await addWatchMessage(env, "新漫画");
    assert.equal(addRes.ok, true);
    assert.equal(addRes.backend, "native");
    assert.equal(addRes.sessionIndexNeedsRefresh, false);
    assert.deepEqual(env.sidePanelOpenCalls, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Native Host 已连接但外置盘未挂载时，Check 与批量下载明确报错且绝不静默回退 Chrome Downloads", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-unmounted-"));
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: "/Volumes/wnacg-unmounted-test-vol/韩漫",
    saveDir: "/Volumes/wnacg-unmounted-test-vol/韩漫",
    mountPoint: "/Volumes/wnacg-unmounted-test-vol",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));
  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: createRealNativeConnector(configPath) },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: [batchRecord(101)],
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      }
    });
    await importBackground("bg-native-unmounted");

    const scanRes = await env.scanMessage("WNACG_BACKGROUND_SCAN");
    assert.equal(scanRes.ok, false);
    assert.equal(scanRes.state, "native_unmounted");
    assert.match(scanRes.message, /外置盘未挂载/);

    const dlRes = await batchMessage(env, ["album:101"], "selected");
    assert.equal(dlRes.ok, false);
    assert.equal(dlRes.state, "native_unmounted");
    assert.equal(env.downloadCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Native Host 未安装或未授权时，无缝回退至既有会话索引与 Chrome Downloads 行为", async () => {
  const env = createEnvironment({
    native: {
      permitted: true,
      connectNative() {
        const discListeners = new Set();
        return {
          onMessage: { addListener() {}, removeListener() {} },
          onDisconnect: { addListener: (fn) => discListeners.add(fn), removeListener: (fn) => discListeners.delete(fn) },
          postMessage() {
            queueMicrotask(() => {
              for (const fn of [...discListeners]) fn();
            });
          },
          disconnect() {}
        };
      }
    },
    localState: {
      version: 1,
      watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
      updates: [batchRecord(101)],
      quickDownloads: [],
      activity: [],
      lastScanAt: null
    }
  });
  await importBackground("bg-native-fallback");

  // 未安装时 Check 回退到 session_index_missing
  const scanRes = await env.scanMessage("WNACG_BACKGROUND_SCAN");
  assert.equal(scanRes.ok, false);
  assert.equal(scanRes.state, "session_index_missing");

  // 未安装时批量下载回退到 Chrome Downloads
  const running = batchMessage(env, ["album:101"], "selected");
  await waitFor(() => env.downloads.has(901), "应回退到 Chrome Downloads");
  await finishFloating(env, 901);
  const dlRes = await running;
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.backend, undefined);
  assert.equal(dlRes.succeeded, 1);
});

test("浮窗 Chrome Downloads 模式：同主机 Server 2 活跃连接峰值严格为 1 且遵守 400ms 冷却，外层 3 路并发提前预取下载页", async () => {
  const aids = [201, 202, 203, 204];
  let fakeNow = 10_000;
  const sleeps = [];
  let activePageFetches = 0;
  let peakPageFetches = 0;
  const pageGates = new Map();

  setDownloadThrottleTestOverrides({
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    }
  });
  try {
    const env = createEnvironment({
      localState: { watches: [scanWatch], updates: aids.map((aid) => batchRecord(aid)) },
      initialSession: scanSession(),
      scanFetch: async (url) => {
        const match = url.match(/download-index-aid-(\d+)\.html/u);
        if (match) {
          const aid = match[1];
          activePageFetches += 1;
          peakPageFetches = Math.max(peakPageFetches, activePageFetches);
          const gate = Promise.withResolvers();
          pageGates.set(aid, gate);
          await gate.promise;
          activePageFetches -= 1;
          return new Response(downloadPage(aid, `测试漫画 ${aid}話`, "dl1.wn01.download"));
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-chrome-same-host-serial");

    const running = batchMessage(env, aids.map((aid) => `album:${aid}`), "selected");
    await waitFor(() => pageGates.size === 3, "外层 3 路并发应同时预取前 3 章下载页");
    assert.equal(peakPageFetches, 3, "下载页预取并发峰值应达到 3");

    // 同时放行前 3 章下载页，验证同主机 dl1.wn01.download 仅启动 1 条活跃 ZIP 下载
    pageGates.get("201").resolve();
    pageGates.get("202").resolve();
    pageGates.get("203").resolve();
    await waitFor(() => env.downloads.size === 1, "同主机只应放行第 1 条 ZIP 下载");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(env.downloads.size, 1, "第 1 条未完成前绝不能启动第 2 条同主机 ZIP 下载");
    let peakActiveDownloads = [...env.downloads.values()].filter((d) => d.state === "in_progress").length;
    assert.equal(peakActiveDownloads, 1);

    // 完成第 1 条 -> 触发 400ms 冷却后启动第 2 条，同时外层补位预取第 4 章下载页
    await finishFloating(env, 901);
    await waitFor(() => env.downloads.size === 2 && pageGates.has("204"), "第 2 条应进入下载且第 4 章下载页提前预取");
    peakActiveDownloads = Math.max(peakActiveDownloads, [...env.downloads.values()].filter((d) => d.state === "in_progress").length);
    assert.equal(peakActiveDownloads, 1);

    pageGates.get("204").resolve();
    await finishFloating(env, 902);
    await waitFor(() => env.downloads.size === 3, "第 3 条应启动下载");
    peakActiveDownloads = Math.max(peakActiveDownloads, [...env.downloads.values()].filter((d) => d.state === "in_progress").length);
    assert.equal(peakActiveDownloads, 1);

    await finishFloating(env, 903);
    await waitFor(() => env.downloads.size === 4, "第 4 条应启动下载");
    await finishFloating(env, 904);

    const res = await running;
    assert.deepEqual(res, { ok: true, succeeded: 4, failed: 0, skipped: 0, hasReplacementNotice: false });
    assert.equal(peakActiveDownloads, 1, "同主机活跃 ZIP 下载峰值必须严格为 1");
    assert.deepEqual(sleeps, [400, 400, 400], "相邻 4 条同主机 ZIP 间应执行 3 次 400ms 冷却");
    assert.equal(env.local.wnacgDirSummaryV1.busy, false);
  } finally {
    setDownloadThrottleTestOverrides(null);
  }
});

test("浮窗 Chrome Downloads 模式：跨两个 Server 2 子域可并行 2 路且进度汇总正确", async () => {
  const aids = [211, 212, 213, 214];
  setDownloadThrottleTestOverrides({ hostCooldownMs: 0 });
  try {
    const env = createEnvironment({
      localState: { watches: [scanWatch], updates: aids.map((aid) => batchRecord(aid)) },
      initialSession: scanSession(),
      scanFetch: async (url) => {
        const match = url.match(/download-index-aid-(\d+)\.html/u);
        if (match) {
          const aid = Number(match[1]);
          const host = aid % 2 === 1 ? "dl1.wn01.download" : "dl2.wn01.download";
          return new Response(downloadPage(String(aid), `测试漫画 ${aid}話`, host));
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-chrome-cross-host-concurrency-2");

    const running = batchMessage(env, aids.map((aid) => `album:${aid}`), "selected");
    await waitFor(() => env.downloads.size === 2, "跨 dl1/dl2 两个子域首批应并发启动 2 项");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(env.downloadCalls, 2, "两个 Server 2 主机各限 1 并发，未释放前活跃下载应严格为 2");
    assert.equal(
      env.local.wnacgStateV1.updates.filter((u) => u.status === "downloading").length,
      3,
      "外层 3 路 worker 应在锁内领取 3 个在途记录"
    );
    assert.match(env.local.wnacgDirSummaryV1.progress.label, /正在下载 3 项（已完成 0\/4）/);

    let peakInFlight = [...env.downloads.values()].filter((d) => d.state === "in_progress").length;
    assert.equal(peakInFlight, 2);

    await finishFloating(env, 901);
    await waitFor(() => env.downloads.size === 3, "完成 1 项后应补位启动第 3 项");
    peakInFlight = Math.max(peakInFlight, [...env.downloads.values()].filter((d) => d.state === "in_progress").length);
    assert.equal(peakInFlight, 2);
    assert.match(env.local.wnacgDirSummaryV1.progress.label, /正在下载 3 项（已完成 1\/4）/);

    await finishFloating(env, 902);
    await waitFor(() => env.downloads.size === 4, "应补位启动第 4 项");
    await finishFloating(env, 903);
    await finishFloating(env, 904);

    const res = await running;
    assert.deepEqual(res, { ok: true, succeeded: 4, failed: 0, skipped: 0, hasReplacementNotice: false });
    assert.equal(env.local.wnacgStateV1.updates.filter((u) => u.status === "downloaded").length, 4);
    assert.equal(env.local.wnacgDirSummaryV1.busy, false);
  } finally {
    setDownloadThrottleTestOverrides(null);
  }
});

test("浮窗 Chrome Downloads 模式：SERVER_FAILED 写前退避重试恢复、3 次失败附带主机名、已写入字节后绝不重试", async () => {
  const sleeps = [];
  setDownloadThrottleTestOverrides({
    hostCooldownMs: 0,
    random: () => 0.5,
    sleep: async (ms) => { sleeps.push(ms); }
  });
  try {
    const env = createEnvironment({
      localState: {
        watches: [scanWatch],
        updates: [batchRecord(221), batchRecord(222), batchRecord(223)]
      },
      initialSession: scanSession()
    });
    await importBackground("floating-chrome-server-failed-retry");

    // 1. 221: 前 2 次 SERVER_FAILED（未写入有效字节），第 3 次成功恢复
    const runRecover = batchMessage(env, ["album:221"], "selected");
    await waitFor(() => env.downloads.has(901), "第 1 次尝试启动");
    await finishFloating(env, 901, "interrupted", "SERVER_FAILED");
    await waitFor(() => env.downloads.has(902), "第 1 次重试应启动");
    await finishFloating(env, 902, "interrupted", "SERVER_FAILED");
    await waitFor(() => env.downloads.has(903), "第 2 次重试应启动");
    await finishFloating(env, 903, "complete", null);
    assert.deepEqual(await runRecover, { ok: true, succeeded: 1, failed: 0, skipped: 0, hasReplacementNotice: false });
    assert.deepEqual(sleeps, [2_250, 5_250], "两次退避应分别为 2s + 250ms 与 5s + 250ms");

    // 2. 222: 连续 3 次 SERVER_FAILED -> 立刻报错并附带主机名，不再尝试第 4 次
    sleeps.length = 0;
    const runFail = batchMessage(env, ["album:222"], "selected");
    await waitFor(() => env.downloads.has(904), "222 第 1 次尝试");
    await finishFloating(env, 904, "interrupted", "SERVER_FAILED");
    await waitFor(() => env.downloads.has(905), "222 第 2 次尝试");
    await finishFloating(env, 905, "interrupted", "SERVER_FAILED");
    await waitFor(() => env.downloads.has(906), "222 第 3 次尝试");
    await finishFloating(env, 906, "interrupted", "SERVER_FAILED");
    assert.deepEqual(await runFail, { ok: true, succeeded: 0, failed: 1, skipped: 0, hasReplacementNotice: false });
    assert.equal(env.downloadCalls, 6, "连续 3 次失败后绝不再尝试第 4 次");
    assert.deepEqual(sleeps, [2_250, 5_250]);
    const rec222 = env.local.wnacgStateV1.updates.find((u) => u.aid === "222");
    assert.equal(rec222.status, "failed");
    assert.match(rec222.error, /dl1\.wn01\.download/);

    // 3. 223: 已收到有效字节 (bytesReceived > 0) 后 SERVER_FAILED -> 绝不重试
    sleeps.length = 0;
    const runPartial = batchMessage(env, ["album:223"], "selected");
    await waitFor(() => env.downloads.has(907), "223 第 1 次尝试");
    env.downloads.get(907).bytesReceived = 65_536;
    await finishFloating(env, 907, "interrupted", "SERVER_FAILED");
    assert.deepEqual(await runPartial, { ok: true, succeeded: 0, failed: 1, skipped: 0, hasReplacementNotice: false });
    assert.equal(env.downloadCalls, 7, "已写入有效字节后中断绝不可重试");
    assert.deepEqual(sleeps, []);
  } finally {
    setDownloadThrottleTestOverrides(null);
  }
});

test("浮窗 Native Host 模式：跨子域峰值并发为 2 且复用活跃会话 ping，同主机严格单并发与 503/429 退避重试", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-native-conc-"));
  const rootDir = path.join(tmpDir, "韩漫");
  fs.mkdirSync(rootDir, { recursive: true });
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  const realConnect = createRealNativeConnector(configPath);
  let connectCount = 0;
  let activePortOpen = false;
  const lockfSimulatedConnect = () => {
    connectCount += 1;
    // 严格模拟 macOS lockf -t 0：已有活跃进程时第二个并发连接立即断开
    if (activePortOpen) {
      const discListeners = new Set();
      return {
        onMessage: { addListener() {}, removeListener() {} },
        onDisconnect: { addListener: (fn) => discListeners.add(fn), removeListener: (fn) => discListeners.delete(fn) },
        postMessage() { queueMicrotask(() => { for (const fn of [...discListeners]) fn(); }); },
        disconnect() {}
      };
    }
    activePortOpen = true;
    const port = realConnect();
    const origDisconnect = port.disconnect.bind(port);
    port.disconnect = () => {
      activePortOpen = false;
      origDisconnect();
    };
    return port;
  };

  const aids = [301, 302, 303, 304];
  const zipByAid = new Map(aids.map((aid) => [String(aid), buildMinimalValidZip(`p-${aid}.jpg`, `zip-body-${aid}`)]));
  let activeFetches = 0;
  let peakFetches = 0;
  const fetchGates = new Map();

  setDownloadThrottleTestOverrides({ hostCooldownMs: 0 });
  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: lockfSimulatedConnect },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: aids.map((aid) => batchRecord(aid)),
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url) => {
        const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
        if (dlMatch) {
          const aid = Number(dlMatch[1]);
          const host = aid % 2 === 1 ? "dl1.wn01.download" : "dl2.wn01.download";
          return new Response(downloadPage(String(aid), `后台漫画 ${aid}話`, host));
        }
        const zipMatch = url.match(/test-(\d+)\.zip/u);
        if (zipMatch) {
          const aid = zipMatch[1];
          activeFetches += 1;
          peakFetches = Math.max(peakFetches, activeFetches);
          const gate = Promise.withResolvers();
          fetchGates.set(aid, gate);
          await gate.promise;
          activeFetches -= 1;
          const bytes = zipByAid.get(aid);
          return new Response(bytes, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(bytes.length) }
          });
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-native-concurrency-2");

    const running = batchMessage(env, aids.map((aid) => `album:${aid}`), "selected");
    await waitFor(() => fetchGates.size === 2, "Native 模式跨子域首批应并发拉取 2 个 ZIP");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activeFetches, 2, "在途跨子域 fetch 数量应严格等于 2");
    assert.equal(peakFetches, 2);
    assert.equal(connectCount, 1, "批量下载只需打开 1 个 Native Host 连接");
    assert.match(env.local.wnacgDirSummaryV1.progress.label, /正在下载 3 项（已完成 0\/4）/);

    // 关键验证：下载期间切标签页触发 syncNativeStatus / GET_SESSION_SCAN_STATUS，必须复用活跃会话且不误报断连
    const midStatus = await env.message({ type: "WNACG_NATIVE_STATUS" }, { id: "test-ext-id", url: "chrome-extension://test-ext-id/app.html" });
    assert.equal(midStatus.ok, true);
    assert.equal(midStatus.connected, true);
    assert.equal(midStatus.mounted, true);
    assert.equal(midStatus.writable, true);
    const sessionStatus = await env.scanMessage("WNACG_GET_SESSION_SCAN_STATUS");
    assert.equal(sessionStatus.ok, true);
    assert.equal(sessionStatus.native.connected, true);
    assert.equal(sessionStatus.native.mounted, true);
    assert.equal(connectCount, 1, "下载期间多次状态查询仍只允许累计调用 1 次 connectNative");

    fetchGates.get("301").resolve();
    fetchGates.get("302").resolve();
    await waitFor(() => fetchGates.has("303") && fetchGates.has("304"), "其余 2 项应补位拉取");
    fetchGates.get("303").resolve();
    fetchGates.get("304").resolve();

    const dlRes = await running;
    assert.deepEqual(dlRes, { ok: true, backend: "native", succeeded: 4, failed: 0, skipped: 0, hasReplacementNotice: false });
    assert.equal(peakFetches, 2);
    assert.equal(connectCount, 1);
    assert.equal(activePortOpen, false, "下载结束后应及时关闭活跃 Native 会话");

    for (const aid of aids) {
      const rec = env.local.wnacgStateV1.updates.find((u) => u.aid === String(aid));
      assert.equal(rec.status, "downloaded");
      assert.equal(rec.downloadMethod, "native-host");
      const savedPath = path.join(rootDir, rec.savedRelativePath);
      assert.deepEqual(fs.readFileSync(savedPath), zipByAid.get(String(aid)));
    }
    const comicFiles = fs.readdirSync(path.join(rootDir, "后台漫画"));
    assert.equal(comicFiles.some((f) => f.endsWith(".part")), false, "落盘完成后不应残留 .part 文件");
  } finally {
    setDownloadThrottleTestOverrides(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("浮窗 Native Host 模式：503/429 写前按 Retry-After 与 2s->5s 退避重试，3 次失败报主机名，流式断流绝不重试", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-native-retry-"));
  const rootDir = path.join(tmpDir, "韩漫");
  fs.mkdirSync(rootDir, { recursive: true });
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  const okZip = buildMinimalValidZip("ok.jpg", "recovered-zip-body");
  const attempts = new Map();
  const sleeps = [];
  let activeSameHost = 0;
  let peakSameHost = 0;

  setDownloadThrottleTestOverrides({
    hostCooldownMs: 0,
    random: () => 0.4,
    sleep: async (ms) => { sleeps.push(ms); }
  });

  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: createRealNativeConnector(configPath) },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: [batchRecord(311), batchRecord(312), batchRecord(313)],
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url) => {
        const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
        if (dlMatch) return new Response(downloadPage(dlMatch[1], `后台漫画 ${dlMatch[1]}話`, "dl1.wn01.download"));
        const zipMatch = url.match(/test-(\d+)\.zip/u);
        if (zipMatch) {
          const aid = zipMatch[1];
          const count = (attempts.get(aid) || 0) + 1;
          attempts.set(aid, count);
          activeSameHost += 1;
          peakSameHost = Math.max(peakSameHost, activeSameHost);
          try {
            if (aid === "311") {
              if (count === 1) return new Response("503", { status: 503, headers: { "retry-after": "3" } });
              if (count === 2) return new Response("429", { status: 429 });
              return new Response(okZip, { status: 200, headers: { "content-type": "application/zip", "content-length": String(okZip.length) } });
            }
            if (aid === "312") {
              return new Response("503", { status: 503 });
            }
            if (aid === "313") {
              // 返回 200 且先吐出合法 PK\x03\x04 头字节后中途断流，验证绝不重试
              const brokenStream = new ReadableStream({
                start(controller) {
                  controller.enqueue(okZip.subarray(0, 12));
                  controller.error(new Error("模拟连接中断"));
                }
              });
              return new Response(brokenStream, {
                status: 200,
                headers: { "content-type": "application/zip", "content-length": String(okZip.length) }
              });
            }
          } finally {
            activeSameHost -= 1;
          }
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-native-retry-503");

    const res = await batchMessage(env, ["album:311", "album:312", "album:313"], "selected");
    assert.deepEqual(res, { ok: true, backend: "native", succeeded: 1, failed: 2, skipped: 0, hasReplacementNotice: false });
    assert.equal(peakSameHost, 1, "同主机 dl1.wn01.download 活跃 ZIP 连接峰值必须严格为 1");
    assert.equal(attempts.get("311"), 3, "311 应在 2 次退避重试后成功");
    assert.equal(attempts.get("312"), 3, "312 连续 3 次 503 后立刻中止");
    assert.equal(attempts.get("313"), 1, "313 已返回 200 开始流式写入后断流绝不重试");
    assert.deepEqual(sleeps, [3_000, 5_200, 2_200, 5_200], "应严格按 Retry-After 与 2s->5s+jitter 退避");

    const rec311 = env.local.wnacgStateV1.updates.find((u) => u.aid === "311");
    const rec312 = env.local.wnacgStateV1.updates.find((u) => u.aid === "312");
    const rec313 = env.local.wnacgStateV1.updates.find((u) => u.aid === "313");
    assert.equal(rec311.status, "downloaded");
    assert.equal(rec312.status, "failed");
    assert.equal(rec312.error, "ZIP 请求失败（HTTP 503，dl1.wn01.download 并发限流）。");
    assert.equal(rec313.status, "failed");
    assert.match(rec313.error, /模拟连接中断/);
  } finally {
    setDownloadThrottleTestOverrides(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("浮窗 Native Host 模式：同漫画名洗版严格串行且每次删旧后失效扫描缓存重扫", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-native-replace-serial-"));
  const rootDir = path.join(tmpDir, "韩漫");
  const comicDir = path.join(rootDir, "后台漫画");
  fs.mkdirSync(comicDir, { recursive: true });
  const old401 = path.join(comicDir, "后台漫画 401話 [中国翻訳].zip");
  const old402 = path.join(comicDir, "后台漫画 402話 [中国翻訳].zip");
  fs.writeFileSync(old401, buildMinimalValidZip("old401.jpg", "old-401"));
  fs.writeFileSync(old402, buildMinimalValidZip("old402.jpg", "old-402"));
  const new401Bytes = buildMinimalValidZip("new401.jpg", "uncensored-401");
  const new402Bytes = buildMinimalValidZip("new402.jpg", "uncensored-402");
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  const realConnect = createRealNativeConnector(configPath);
  let scanArchiveCalls = 0;
  const wrappedConnect = () => {
    const port = realConnect();
    const origPost = port.postMessage.bind(port);
    port.postMessage = (msg) => {
      if (msg?.cmd === "scanArchives") scanArchiveCalls += 1;
      origPost(msg);
    };
    return port;
  };

  let activeReplaceFetches = 0;
  let peakReplaceFetches = 0;
  const gate401 = Promise.withResolvers();
  let started401 = false;
  let started402 = false;

  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: wrappedConnect },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "400", baselineKind: "series" }],
        updates: [
          batchRecord(401, { title: "后台漫画 401話 [無修正] [中国翻訳]", replacement: { relativePath: "后台漫画/后台漫画 401話 [中国翻訳].zip" } }),
          batchRecord(402, { title: "后台漫画 402話 [無修正] [中国翻訳]", replacement: { relativePath: "后台漫画/后台漫画 402話 [中国翻訳].zip" } })
        ],
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url) => {
        const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
        if (dlMatch) return new Response(downloadPage(dlMatch[1], `后台漫画 ${dlMatch[1]}話 [無修正] [中国翻訳]`));
        if (url.includes("test-401.zip")) {
          started401 = true;
          activeReplaceFetches += 1;
          peakReplaceFetches = Math.max(peakReplaceFetches, activeReplaceFetches);
          await gate401.promise;
          activeReplaceFetches -= 1;
          return new Response(new401Bytes, { status: 200, headers: { "content-type": "application/zip", "content-length": String(new401Bytes.length) } });
        }
        if (url.includes("test-402.zip")) {
          started402 = true;
          activeReplaceFetches += 1;
          peakReplaceFetches = Math.max(peakReplaceFetches, activeReplaceFetches);
          activeReplaceFetches -= 1;
          return new Response(new402Bytes, { status: 200, headers: { "content-type": "application/zip", "content-length": String(new402Bytes.length) } });
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-native-replace-serial");

    const running = batchMessage(env, ["album:401", "album:402"], "selected");
    await waitFor(() => started401, "第一条洗版任务应先启动");
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(started402, false, "同一 comicName 的第二条洗版任务必须在第一条完成删旧前排队等待");
    assert.equal(scanArchiveCalls, 1, "第一条洗版任务应触发第 1 次扫描");

    gate401.resolve();
    const res = await running;
    assert.equal(res.ok, true);
    assert.equal(res.succeeded, 2);
    assert.equal(peakReplaceFetches, 1, "同一 comicName 洗版峰值并发必须为 1");
    assert.equal(scanArchiveCalls, 2, "第一条删旧后应失效 nativeScanCache，第二条必须重扫最新目录");
    assert.equal(fs.existsSync(old401), false, "401 旧普通版应已安全删除");
    assert.equal(fs.existsSync(old402), false, "402 旧普通版应已安全删除");
    assert.equal(env.local.wnacgStateV1.updates.every((u) => u.status === "downloaded" && u.replacedFilePath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function server1DownloadPage(aid, title = `后台漫画 ${aid}話`, {
  host = "dl1.wn01.download",
  workerApi = "https://d1.wcdn.date/api/generate-link",
  fileKey = `down/${aid}/${aid}.zip`,
  fileName = `${title}.zip`
} = {}) {
  return `<!doctype html><title>${title}.zip 下載 - 紳士漫畫</title>
    <a class="ads" href="https://${host}/test-${aid}.zip">备用下载</a>
    <script>
      const CONFIG = {
        WORKER_API: ${JSON.stringify(workerApi)},
        FILE_KEY: ${JSON.stringify(fileKey)},
        FILE_NAME: ${JSON.stringify(fileName)}
      };
    </script>`;
}

test("浮窗 Native Host 模式：Server 1 5 项批量下载峰值并发实证为 3 且复用活跃会话 ping", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-native-s1-"));
  const rootDir = path.join(tmpDir, "韩漫");
  fs.mkdirSync(rootDir, { recursive: true });
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  const aids = [501, 502, 503, 504, 505];
  const zipByAid = new Map(aids.map((aid) => [String(aid), buildMinimalValidZip(`s1-${aid}.jpg`, `s1-body-${aid}`)]));
  const s1Gates = new Map();
  let activeS1 = 0;
  let peakS1 = 0;
  let s2Calls = 0;

  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: createRealNativeConnector(configPath) },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: aids.map((aid) => batchRecord(aid)),
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url, init) => {
        const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
        if (dlMatch) return new Response(server1DownloadPage(dlMatch[1], `后台漫画 ${dlMatch[1]}話`));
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
          const key = new URL(url).searchParams.get("key");
          const aid = key.match(/down\/(\d+)\//u)[1];
          activeS1 += 1;
          peakS1 = Math.max(peakS1, activeS1);
          const gate = Promise.withResolvers();
          s1Gates.set(aid, gate);
          await gate.promise;
          activeS1 -= 1;
          const bytes = zipByAid.get(aid);
          return new Response(bytes, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(bytes.length) }
          });
        }
        if (url.includes("wn01.download")) s2Calls += 1;
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-native-s1-concurrency-3");

    const running = batchMessage(env, aids.map((aid) => `album:${aid}`), "selected");
    await waitFor(() => s1Gates.size === 3, "Server 1 首批应并发拉取 3 个 d1.wcdn.date 直链");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activeS1, 3, "d1.wcdn.date 同时活跃下载必须达到 3");
    assert.equal(peakS1, 3);
    assert.match(env.local.wnacgDirSummaryV1.progress.label, /正在下载 3 项（已完成 0\/5）/);

    s1Gates.get("501").resolve();
    await waitFor(() => s1Gates.has("504"), "释放 1 槽位后第 4 项应立即补位");
    s1Gates.get("502").resolve();
    await waitFor(() => s1Gates.has("505"), "释放 1 槽位后第 5 项应立即补位");
    s1Gates.get("503").resolve();
    s1Gates.get("504").resolve();
    s1Gates.get("505").resolve();

    const res = await running;
    assert.deepEqual(res, { ok: true, backend: "native", succeeded: 5, failed: 0, skipped: 0, hasReplacementNotice: false });
    assert.equal(peakS1, 3, "Server 1 峰值并发必须实证为 3");
    assert.equal(s2Calls, 0, "Server 1 全部成功时不应触碰 Server 2");
    for (const aid of aids) {
      const rec = env.local.wnacgStateV1.updates.find((u) => u.aid === String(aid));
      assert.equal(rec.status, "downloaded");
      assert.deepEqual(fs.readFileSync(path.join(rootDir, rec.savedRelativePath)), zipByAid.get(String(aid)));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("浮窗 Chrome Downloads 模式：Server 1 5 项峰值并发实证为 3 且同路径 /download 映射不串名", async () => {
  const aids = [511, 512, 513, 514, 515];
  const env = createEnvironment({
    localState: { watches: [scanWatch], updates: aids.map((aid) => batchRecord(aid)) },
    initialSession: scanSession(),
    scanFetch: async (url, init) => {
      const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
      if (dlMatch) return new Response(server1DownloadPage(dlMatch[1], `测试漫画 ${dlMatch[1]}話`));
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
      return new Response("<html></html>");
    }
  });
  await importBackground("floating-chrome-s1-concurrency-3");

  const running = batchMessage(env, aids.map((aid) => `album:${aid}`), "selected");
  await waitFor(() => env.downloads.size === 3, "Chrome Downloads 路径下 Server 1 首批应并发启动 3 项");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(env.downloadCalls, 3, "第 4 项在首批 3 项完成前不应启动");
  let peakActive = [...env.downloads.values()].filter((d) => d.state === "in_progress").length;
  assert.equal(peakActive, 3);
  assert.ok([...env.downloads.values()].every((d) => d.url.startsWith("https://d1.wcdn.date/download?")));

  // 确认 3 个同 /download 路径任务的文件名映射互不覆盖
  const suggestedPaths = new Set([...env.downloads.values()].map((d) => d.filename));
  assert.equal(suggestedPaths.size, 3, "3 路并发 Server 1 Chrome Downloads 必须映射到各自独立的相对路径");

  await finishFloating(env, 901);
  await waitFor(() => env.downloads.size === 4, "完成 1 项后第 4 项应补位");
  peakActive = Math.max(peakActive, [...env.downloads.values()].filter((d) => d.state === "in_progress").length);
  await finishFloating(env, 902);
  await waitFor(() => env.downloads.size === 5, "完成第 2 项后第 5 项应补位");
  await finishFloating(env, 903);
  await finishFloating(env, 904);
  await finishFloating(env, 905);

  const res = await running;
  assert.deepEqual(res, { ok: true, succeeded: 5, failed: 0, skipped: 0, hasReplacementNotice: false });
  assert.equal(peakActive, 3, "Chrome Downloads 路径 Server 1 峰值并发必须实证为 3");
  assert.equal(env.local.wnacgStateV1.updates.filter((u) => u.status === "downloaded").length, 5);
});

test("浮窗 Native Host 模式：缺 fileKey、permission 拒绝、generate-link 失败、Server 1 写前 503 与非 ZIP 首包均无缝降级 Server 2 且单主机严格限流为 1", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-native-s1-fallback-"));
  const rootDir = path.join(tmpDir, "韩漫");
  fs.mkdirSync(rootDir, { recursive: true });
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  // 521: 缺 fileKey; 522: permission allowed:false; 523: generate-link 失败;
  // 524: Server 1 直链 HTTP 503; 525: Server 1 直链返回非 ZIP 首包
  const aids = [521, 522, 523, 524, 525];
  const zipByAid = new Map(aids.map((aid) => [String(aid), buildMinimalValidZip(`fb-${aid}.jpg`, `fallback-body-${aid}`)]));
  let activeS2 = 0;
  let peakS2 = 0;
  let permissionCalls = 0;
  const s2Fetched = [];
  const sleeps = [];

  setDownloadThrottleTestOverrides({
    sleep: async (ms) => { sleeps.push(ms); }
  });

  try {
    const env = createEnvironment({
      native: { permitted: true, connectNative: createRealNativeConnector(configPath) },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: aids.map((aid) => batchRecord(aid)),
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url, init) => {
        const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
        if (dlMatch) {
          const aid = dlMatch[1];
          if (aid === "521") return new Response(downloadPage(aid, `后台漫画 ${aid}話`, "dl1.wn01.download"));
          return new Response(server1DownloadPage(aid, `后台漫画 ${aid}話`, { host: "dl1.wn01.download" }));
        }
        if (url.includes("act=permission")) {
          permissionCalls += 1;
          // 首次 permission 调用（对应 522）返回 allowed: false，其余返回 allowed: true
          if (permissionCalls === 1) {
            return new Response(JSON.stringify({ allowed: false, msg: "配额不足" }), { status: 200 });
          }
          return new Response(JSON.stringify({ allowed: true, msg: "" }), { status: 200 });
        }
        if (url === "https://d1.wcdn.date/api/generate-link") {
          const body = JSON.parse(init.body);
          const aid = body.file_key.match(/down\/(\d+)\//u)[1];
          if (aid === "523") {
            return new Response(JSON.stringify({ success: false, msg: "签链错误" }), { status: 200 });
          }
          return new Response(JSON.stringify({
            success: true,
            url: `https://d1.wcdn.date/download?key=${encodeURIComponent(body.file_key)}&expiry=999999&sign=sig${aid}`
          }), { status: 200 });
        }
        if (url.startsWith("https://d1.wcdn.date/download?")) {
          const aid = new URL(url).searchParams.get("key").match(/down\/(\d+)\//u)[1];
          if (aid === "524") return new Response("503", { status: 503 });
          if (aid === "525") {
            return new Response(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]), {
              status: 200,
              headers: { "content-type": "application/octet-stream" }
            });
          }
        }
        const s2Match = url.match(/dl1\.wn01\.download\/test-(\d+)\.zip/u);
        if (s2Match) {
          const aid = s2Match[1];
          activeS2 += 1;
          peakS2 = Math.max(peakS2, activeS2);
          s2Fetched.push(aid);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeS2 -= 1;
          const bytes = zipByAid.get(aid);
          return new Response(bytes, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(bytes.length) }
          });
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-native-s1-fallback-all");

    const res = await batchMessage(env, aids.map((aid) => `album:${aid}`), "selected");
    assert.deepEqual(res, { ok: true, backend: "native", succeeded: 5, failed: 0, skipped: 0, hasReplacementNotice: false });
    assert.equal(peakS2, 1, "降级到 dl1.wn01.download 时同主机峰值并发必须严格受限于 1");
    assert.equal(s2Fetched.length, 5, "5 种 Server 1 失败场景均应自动无缝降级到 Server 2 完成");
    assert.ok(sleeps.every((ms) => ms > 0 && ms <= 400), "降级到 Server 2 同主机应保留 400ms 冷却");
    for (const aid of aids) {
      const rec = env.local.wnacgStateV1.updates.find((u) => u.aid === String(aid));
      assert.equal(rec.status, "downloaded");
      assert.deepEqual(fs.readFileSync(path.join(rootDir, rec.savedRelativePath)), zipByAid.get(String(aid)));
    }
  } finally {
    setDownloadThrottleTestOverrides(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("浮窗 Server 1 写中安全护栏：Native Host 写盘中途断流绝不重试不降级并 abort 清 .part；Chrome Downloads 已收字节中断不降级，未收字节中断自动降级 Server 2", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-bg-s1-midwrite-"));
  const rootDir = path.join(tmpDir, "韩漫");
  fs.mkdirSync(rootDir, { recursive: true });
  const configPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: "chrome-extension://test-ext-id/"
  }));

  const okZip = buildMinimalValidZip("m.jpg", "midwrite-payload");
  let s1FetchCount = 0;
  let s2FetchCount = 0;
  const nativeStages = [];
  const realConnect = createRealNativeConnector(configPath);
  const trackedConnect = () => {
    const port = realConnect();
    const origPost = port.postMessage.bind(port);
    port.postMessage = (msg) => {
      if (msg?.cmd === "writeZip") nativeStages.push(msg.stage);
      origPost(msg);
    };
    return port;
  };

  try {
    // 1. Native Host 路径：Server 1 返回 200 并输出有效 PK\x03\x04 后中途断流
    const nativeEnv = createEnvironment({
      native: { permitted: true, connectNative: trackedConnect },
      localState: {
        version: 1,
        watches: [{ id: "w1", prefix: "后台漫画", normalizedPrefix: "后台漫画", enabled: true, baselineAid: "100", baselineKind: "series" }],
        updates: [batchRecord(531)],
        quickDownloads: [],
        activity: [],
        lastScanAt: null
      },
      scanFetch: async (url) => {
        if (url.includes("download-index-aid-531")) return new Response(server1DownloadPage("531", "后台漫画 531話"));
        if (url.includes("act=permission")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
        if (url === "https://d1.wcdn.date/api/generate-link") {
          return new Response(JSON.stringify({ success: true, url: "https://d1.wcdn.date/download?key=down%2F531%2F531.zip&sign=ok" }), { status: 200 });
        }
        if (url.startsWith("https://d1.wcdn.date/download?")) {
          s1FetchCount += 1;
          let sentFirstChunk = false;
          const brokenStream = new ReadableStream({
            pull(controller) {
              if (!sentFirstChunk) {
                sentFirstChunk = true;
                controller.enqueue(okZip.subarray(0, 12));
                return;
              }
              controller.error(new Error("Server 1 写盘中途断流"));
            }
          });
          return new Response(brokenStream, {
            status: 200,
            headers: { "content-type": "application/zip", "content-length": String(okZip.length) }
          });
        }
        if (url.includes("wn01.download")) {
          s2FetchCount += 1;
          return new Response(okZip, { status: 200, headers: { "content-type": "application/zip", "content-length": String(okZip.length) } });
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-native-s1-midwrite-guard");

    const nativeRes = await batchMessage(nativeEnv, ["album:531"], "selected");
    assert.deepEqual(nativeRes, { ok: true, backend: "native", succeeded: 0, failed: 1, skipped: 0, hasReplacementNotice: false });
    assert.equal(s1FetchCount, 1, "Server 1 写盘中途断流绝不可重试");
    assert.equal(s2FetchCount, 0, "Server 1 写盘中途断流绝不可降级到 Server 2 二次落盘");
    assert.ok(nativeStages.includes("begin") && nativeStages.includes("abort"), "应已发送 writeZip.begin 并在断流后执行 abort");
    const comicDir = path.join(rootDir, "后台漫画");
    const leftover = fs.existsSync(comicDir) ? fs.readdirSync(comicDir) : [];
    assert.equal(leftover.length, 0, "abort 后不应残留任何 .part 或目标文件");
    assert.match(nativeEnv.local.wnacgStateV1.updates[0].error, /Server 1 写盘中途断流/);

    // 2. Chrome Downloads 路径：532 未收字节中断 -> 自动降级 Server 2 成功；533 已收字节中断 -> 绝不降级报错
    setDownloadThrottleTestOverrides({ hostCooldownMs: 0 });
    const chromeEnv = createEnvironment({
      localState: {
        watches: [scanWatch],
        updates: [batchRecord(532), batchRecord(533)]
      },
      initialSession: scanSession(),
      scanFetch: async (url, init) => {
        const dlMatch = url.match(/download-index-aid-(\d+)\.html/u);
        if (dlMatch) return new Response(server1DownloadPage(dlMatch[1], `测试漫画 ${dlMatch[1]}話`));
        if (url.includes("act=permission")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
        if (url === "https://d1.wcdn.date/api/generate-link") {
          const body = JSON.parse(init.body);
          const aid = body.file_key.match(/down\/(\d+)\//u)[1];
          return new Response(JSON.stringify({
            success: true,
            url: `https://d1.wcdn.date/download?key=${encodeURIComponent(body.file_key)}&sign=sig${aid}`
          }), { status: 200 });
        }
        return new Response("<html></html>");
      }
    });
    await importBackground("floating-chrome-s1-midwrite-guard");

    // 532: Server 1 在 bytesReceived = 0 时中断 -> 自动降级 Server 2 并完成
    const run532 = batchMessage(chromeEnv, ["album:532"], "selected");
    await waitFor(() => chromeEnv.downloads.has(901), "532 应先走 Server 1");
    assert.ok(chromeEnv.downloads.get(901).url.startsWith("https://d1.wcdn.date/download?"));
    chromeEnv.downloads.get(901).bytesReceived = 0;
    await finishFloating(chromeEnv, 901, "interrupted", "NETWORK_FAILED");
    await waitFor(() => chromeEnv.downloads.has(902), "532 应自动无缝降级到 Server 2");
    assert.ok(chromeEnv.downloads.get(902).url.includes("dl1.wn01.download"));
    await finishFloating(chromeEnv, 902, "complete", null);
    assert.deepEqual(await run532, { ok: true, succeeded: 1, failed: 0, skipped: 0, hasReplacementNotice: false });

    // 533: Server 1 在 bytesReceived > 0 后中断 -> 绝不降级也不重试，直接报错
    const run533 = batchMessage(chromeEnv, ["album:533"], "selected");
    await waitFor(() => chromeEnv.downloads.has(903), "533 应先走 Server 1");
    assert.ok(chromeEnv.downloads.get(903).url.startsWith("https://d1.wcdn.date/download?"));
    chromeEnv.downloads.get(903).bytesReceived = 32_768;
    await finishFloating(chromeEnv, 903, "interrupted", "SERVER_FAILED");
    assert.deepEqual(await run533, { ok: true, succeeded: 0, failed: 1, skipped: 0, hasReplacementNotice: false });
    assert.equal(chromeEnv.downloadCalls, 3, "533 已收到有效字节后中断绝不可降级或重试");
  } finally {
    setDownloadThrottleTestOverrides(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
