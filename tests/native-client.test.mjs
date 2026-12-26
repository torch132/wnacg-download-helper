import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NATIVE_CHUNK_BYTES,
  NATIVE_HOST_NAME,
  bytesToBase64,
  hasNativeMessagingPermission,
  pingNativeHost,
  scanArchivesViaNative,
  streamZipToNative
} from "../native-client.js";

function mockNativeChrome({ permitted = true, onRequest, disconnectOnConnect = false, lastError = "" } = {}) {
  const sent = [];
  let connectedHost = null;
  let disconnectCount = 0;

  globalThis.chrome = {
    permissions: {
      async contains({ permissions }) {
        return permitted && permissions.includes("nativeMessaging");
      }
    },
    runtime: {
      lastError: null,
      connectNative(hostName) {
        connectedHost = hostName;
        const msgListeners = new Set();
        const discListeners = new Set();
        const port = {
          onMessage: {
            addListener: (fn) => msgListeners.add(fn),
            removeListener: (fn) => msgListeners.delete(fn)
          },
          onDisconnect: {
            addListener: (fn) => discListeners.add(fn),
            removeListener: (fn) => discListeners.delete(fn)
          },
          postMessage(msg) {
            sent.push(msg);
            if (disconnectOnConnect) {
              queueMicrotask(() => {
                globalThis.chrome.runtime.lastError = lastError ? { message: lastError } : null;
                for (const fn of [...discListeners]) fn();
                globalThis.chrome.runtime.lastError = null;
              });
              return;
            }
            queueMicrotask(() => {
              const reply = onRequest?.(msg, { emitDisconnect: () => { for (const fn of [...discListeners]) fn(); } });
              if (reply) {
                for (const fn of [...msgListeners]) fn(reply);
              }
            });
          },
          disconnect() {
            disconnectCount += 1;
          }
        };
        return port;
      }
    }
  };
  return {
    sent,
    get connectedHost() { return connectedHost; },
    get disconnectCount() { return disconnectCount; }
  };
}

test("hasNativeMessagingPermission 与 pingNativeHost 正确区分未授权、已挂载、未挂载与未安装", async () => {
  mockNativeChrome({ permitted: false });
  assert.equal(await hasNativeMessagingPermission(), false);
  const noPerm = await pingNativeHost();
  assert.equal(noPerm.permitted, false);
  assert.equal(noPerm.connected, false);

  const envOk = mockNativeChrome({
    permitted: true,
    onRequest: (msg) => ({
      v: 1, id: msg.id, ok: true, version: "1.0.0",
      libraryDir: "/Volumes/media/comic/R18+/韩漫",
      saveDir: "/Volumes/media/comic/R18+/韩漫",
      mounted: true, writable: true
    })
  });
  const okRes = await pingNativeHost();
  assert.equal(envOk.connectedHost, NATIVE_HOST_NAME);
  assert.equal(okRes.connected, true);
  assert.equal(okRes.mounted, true);
  assert.equal(okRes.writable, true);
  assert.equal(envOk.disconnectCount, 1);

  // 传入活跃共享会话时直接复用该会话发送 ping，不新建也不关闭连接
  let sharedRequests = 0;
  let sharedClosed = false;
  const sharedSession = {
    get closed() { return sharedClosed; },
    async request(payload) {
      sharedRequests += 1;
      assert.equal(payload.cmd, "ping");
      return {
        v: 1, id: "shared-ping", ok: true, version: "1.0.0",
        libraryDir: "/Volumes/media/comic/R18+/韩漫",
        saveDir: "/Volumes/media/comic/R18+/韩漫",
        mounted: true, writable: true
      };
    },
    close() { sharedClosed = true; }
  };
  const sharedRes = await pingNativeHost({ session: sharedSession });
  assert.equal(sharedRes.connected, true);
  assert.equal(sharedRes.mounted, true);
  assert.equal(sharedRequests, 1);
  assert.equal(sharedClosed, false);
  assert.equal(envOk.disconnectCount, 1);

  mockNativeChrome({
    permitted: true,
    onRequest: (msg) => ({
      v: 1, id: msg.id, ok: true, version: "1.0.0",
      libraryDir: "/Volumes/media/comic/R18+/韩漫",
      saveDir: "/Volumes/media/comic/R18+/韩漫",
      mounted: false, writable: false, mountError: "外置盘未挂载，请先连接 /Volumes/media。"
    })
  });
  const unmounted = await pingNativeHost();
  assert.equal(unmounted.connected, true);
  assert.equal(unmounted.mounted, false);
  assert.match(unmounted.error, /外置盘未挂载/);

  mockNativeChrome({
    permitted: true,
    disconnectOnConnect: true,
    lastError: "Specified native messaging host not found."
  });
  const notInstalled = await pingNativeHost();
  assert.equal(notInstalled.permitted, true);
  assert.equal(notInstalled.connected, false);
  assert.match(notInstalled.error, /not found/);
});

test("scanArchivesViaNative 自动汇总全部 cursor 分页并合并跨页同一前缀", async () => {
  mockNativeChrome({
    permitted: true,
    onRequest(msg) {
      if (!msg.cursor) {
        return {
          v: 1, id: msg.id, ok: true,
          entries: [["漫画A", [{ fileName: "1.zip" }]], ["漫画B", [{ fileName: "b1.zip" }]]],
          nextCursor: "page-2"
        };
      }
      assert.equal(msg.cursor, "page-2");
      return {
        v: 1, id: msg.id, ok: true,
        entries: [["漫画B", [{ fileName: "b2.zip" }]], ["漫画C", []]],
        nextCursor: null
      };
    }
  });
  const index = await scanArchivesViaNative(["漫画A", "漫画B", "漫画C"]);
  assert.deepEqual(index.get("漫画A").map((a) => a.fileName), ["1.zip"]);
  assert.deepEqual(index.get("漫画B").map((a) => a.fileName), ["b1.zip", "b2.zip"]);
  assert.deepEqual(index.get("漫画C"), []);
});

test("streamZipToNative 按 256 KiB 分块背压写入并支持进度与失败自动 abort", async () => {
  const payload = new Uint8Array(NATIVE_CHUNK_BYTES + 120);
  payload.set([0x50, 0x4b, 0x03, 0x04], 0);
  for (let i = 4; i < payload.length; i += 1) payload[i] = i & 0xff;

  const receivedChunks = [];
  let bytesWritten = 0;
  mockNativeChrome({
    permitted: true,
    onRequest(msg) {
      if (msg.stage === "begin") return { v: 1, id: msg.id, ok: true, jobId: msg.jobId, nextSeq: 0 };
      if (msg.stage === "chunk") {
        const raw = Buffer.from(msg.data, "base64");
        assert.ok(raw.length <= NATIVE_CHUNK_BYTES);
        receivedChunks.push(raw);
        bytesWritten += raw.length;
        return { v: 1, id: msg.id, ok: true, jobId: msg.jobId, nextSeq: msg.seq + 1, bytesWritten };
      }
      if (msg.stage === "commit") {
        return {
          v: 1, id: msg.id, ok: true, jobId: msg.jobId,
          fileName: "漫画A 第1话 [無修正].zip",
          relativePath: "漫画A/漫画A 第1话 [無修正].zip",
          bytesWritten,
          replacedFilePath: "漫画A/漫画A 第1话.zip",
          replacementCleanupError: null
        };
      }
      return { v: 1, id: msg.id, ok: true };
    }
  });

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(payload.subarray(4, 50_000));
      controller.enqueue(payload.subarray(50_000));
      controller.close();
    }
  });
  const progress = [];
  const res = await streamZipToNative({
    comicName: "漫画A",
    title: "漫画A 第1话 [無修正]",
    aid: "555",
    expectedBytes: payload.length,
    initialChunks: [payload.subarray(0, 4)]
  }, stream.getReader(), (p) => progress.push(p));

  assert.equal(receivedChunks.length, 2);
  assert.deepEqual(Buffer.concat(receivedChunks), Buffer.from(payload));
  assert.equal(progress.at(-1).written, payload.length);
  assert.equal(res.replacedFilePath, "漫画A/漫画A 第1话.zip");
  assert.equal(bytesToBase64(Uint8Array.from([0x50, 0x4b, 0x03, 0x04])), "UEsDBA==");

  // 中途流错误时必须发送 abort 清理 .part
  const stages = [];
  mockNativeChrome({
    permitted: true,
    onRequest(msg) {
      stages.push(msg.stage);
      return { v: 1, id: msg.id, ok: true, jobId: msg.jobId, nextSeq: (msg.seq ?? -1) + 1, bytesWritten: 4 };
    }
  });
  const brokenReader = {
    async read() { throw new Error("network reset"); },
    releaseLock() {}
  };
  await assert.rejects(() => streamZipToNative({
    comicName: "漫画A", title: "漫画A 第2话", aid: "556", initialChunks: [Uint8Array.from([0x50, 0x4b, 0x03, 0x04])]
  }, brokenReader), /network reset/);
  assert.deepEqual(stages, ["begin", "abort"]);
});
