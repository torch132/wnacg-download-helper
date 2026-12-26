export const NATIVE_HOST_NAME = "com.torch132.wnacg_helper";
export const NATIVE_CHUNK_BYTES = 256 * 1024;

const DEFAULT_FIRST_RESPONSE_MS = 25_000;
const DEFAULT_CHUNK_ACK_MS = 30_000;
const DEFAULT_COMMIT_TIMEOUT_MS = 90_000;

/** 检测用户是否已授予可选的 nativeMessaging 权限。 */
export async function hasNativeMessagingPermission() {
  try {
    if (!globalThis.chrome?.permissions?.contains) return false;
    return Boolean(await chrome.permissions.contains({ permissions: ["nativeMessaging"] }));
  } catch {
    return false;
  }
}

/** 将二进制字节块安全编码为标准 Base64（分片拼接，避免大数组展开溢出调用栈）。 */
export function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const sliceSize = 32_768;
  for (let offset = 0; offset < view.byteLength; offset += sliceSize) {
    const end = Math.min(offset + sliceSize, view.byteLength);
    let part = "";
    for (let i = offset; i < end; i += 1) part += String.fromCharCode(view[i]);
    binary += part;
  }
  return btoa(binary);
}

/** 建立单个 Native Messaging 端口会话，支持请求-响应关联、独立超时与断线清理。 */
export function openNativeSession({ hostName = NATIVE_HOST_NAME } = {}) {
  if (!globalThis.chrome?.runtime?.connectNative) {
    throw Object.assign(new Error("当前环境不支持 Native Messaging。"), { code: "UNSUPPORTED" });
  }
  const port = chrome.runtime.connectNative(hostName);
  const pending = new Map();
  let closed = false;
  let seq = 0;

  const failAll = (reason) => {
    const error = Object.assign(new Error(reason), { code: "DISCONNECTED" });
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const onMessage = (message) => {
    const entry = message && typeof message.id === "string" ? pending.get(message.id) : null;
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok) {
      entry.resolve(message);
    } else {
      entry.reject(Object.assign(
        new Error(message.message || "本机助手返回错误。"),
        { code: message.code || "HOST_ERROR" }
      ));
    }
  };

  const onDisconnect = () => {
    closed = true;
    const runtimeError = chrome.runtime?.lastError?.message;
    failAll(runtimeError ? `本机助手连接已断开：${runtimeError}` : "本机助手连接已断开。");
  };

  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(onDisconnect);

  return {
    get closed() { return closed; },
    request(payload, timeoutMs = DEFAULT_FIRST_RESPONSE_MS) {
      if (closed) {
        return Promise.reject(Object.assign(new Error("本机助手连接已关闭。"), { code: "DISCONNECTED" }));
      }
      seq += 1;
      const id = `req-${Date.now()}-${seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error("等待本机助手响应超时。"), { code: "TIMEOUT" }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          port.postMessage({ v: 1, id, ...payload });
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      failAll("本机助手连接已主动关闭。");
      try { port.onMessage.removeListener(onMessage); } catch {}
      try { port.onDisconnect.removeListener(onDisconnect); } catch {}
      try { port.disconnect(); } catch {}
    }
  };
}

/** 探测本机助手连接与外置盘挂载状态；未授权或未安装时返回结构化状态而非抛错。 */
export async function pingNativeHost({ session: sharedSession, timeoutMs = DEFAULT_FIRST_RESPONSE_MS } = {}) {
  const permitted = await hasNativeMessagingPermission();
  if (!permitted) {
    return {
      permitted: false,
      connected: false,
      mounted: false,
      writable: false,
      libraryDir: "",
      saveDir: "",
      error: ""
    };
  }
  const ownSession = !sharedSession || sharedSession.closed;
  let session;
  try {
    session = ownSession ? openNativeSession() : sharedSession;
    const res = await session.request({ cmd: "ping" }, timeoutMs);
    return {
      permitted: true,
      connected: true,
      version: res.version || "",
      mounted: Boolean(res.mounted),
      writable: Boolean(res.mounted && res.writable),
      libraryDir: res.libraryDir || "",
      saveDir: res.saveDir || "",
      error: res.mounted ? "" : (res.mountError || "外置盘未挂载，请先连接目标磁盘。")
    };
  } catch (error) {
    return {
      permitted: true,
      connected: false,
      mounted: false,
      writable: false,
      libraryDir: "",
      saveDir: "",
      error: error?.message || "无法连接本机写入助手。"
    };
  } finally {
    if (ownSession) session?.close();
  }
}

/** 分页汇总本机助手扫描结果，返回与 scanLocalArchiveIndex() 完全一致的 Map<prefix, archives[]>。 */
export async function scanArchivesViaNative(prefixes, { session: sharedSession, timeoutMs = DEFAULT_FIRST_RESPONSE_MS } = {}) {
  const ownSession = !sharedSession;
  const session = sharedSession || openNativeSession();
  const merged = new Map();
  try {
    let cursor = null;
    do {
      const payload = cursor
        ? { cmd: "scanArchives", cursor }
        : { cmd: "scanArchives", prefixes: [...prefixes] };
      const res = await session.request(payload, timeoutMs);
      for (const [prefix, archives] of res.entries || []) {
        if (!merged.has(prefix)) merged.set(prefix, []);
        merged.get(prefix).push(...archives);
      }
      cursor = res.nextCursor || null;
    } while (cursor);
    return merged;
  } finally {
    if (ownSession) session.close();
  }
}

/**
 * 将浏览器 ReadableStreamReader 的 ZIP 字节流按 256 KiB 分块背压写入 Native Host 并提交校验。
 * 任一环节失败时自动尝试 abort 清理未提交的 .part 文件。
 */
export async function streamZipToNative(job, streamReader, onProgress, {
  session: sharedSession,
  firstTimeoutMs = DEFAULT_FIRST_RESPONSE_MS,
  chunkTimeoutMs = DEFAULT_CHUNK_ACK_MS,
  commitTimeoutMs = DEFAULT_COMMIT_TIMEOUT_MS
} = {}) {
  const ownSession = !sharedSession;
  const session = sharedSession || openNativeSession();
  const jobId = job.jobId || `job-${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  let begun = false;
  let seq = 0;
  let written = 0;
  const total = Number.isSafeInteger(job.expectedBytes) && job.expectedBytes > 0 ? job.expectedBytes : 0;

  const sendChunk = async (bytes) => {
    const ack = await session.request({
      cmd: "writeZip",
      stage: "chunk",
      jobId,
      seq,
      data: bytesToBase64(bytes)
    }, chunkTimeoutMs);
    seq = ack.nextSeq;
    written = ack.bytesWritten;
    onProgress?.({ written, total });
  };

  const pushBytes = async (buf) => {
    for (let off = 0; off < buf.byteLength; off += NATIVE_CHUNK_BYTES) {
      await sendChunk(buf.subarray(off, Math.min(off + NATIVE_CHUNK_BYTES, buf.byteLength)));
    }
  };

  try {
    await session.request({
      cmd: "writeZip",
      stage: "begin",
      jobId,
      comicName: job.comicName,
      title: job.title,
      aid: String(job.aid),
      ...(total ? { expectedBytes: total } : {}),
      ...(job.replacement ? { replacement: job.replacement } : {})
    }, firstTimeoutMs);
    begun = true;

    let pending = new Uint8Array(0);
    const feed = async (chunk) => {
      if (!chunk?.byteLength) return;
      if (!pending.byteLength && chunk.byteLength >= NATIVE_CHUNK_BYTES) {
        const full = chunk.byteLength - (chunk.byteLength % NATIVE_CHUNK_BYTES);
        await pushBytes(chunk.subarray(0, full));
        pending = chunk.subarray(full);
        return;
      }
      const combined = new Uint8Array(pending.byteLength + chunk.byteLength);
      combined.set(pending, 0);
      combined.set(chunk, pending.byteLength);
      if (combined.byteLength >= NATIVE_CHUNK_BYTES) {
        const full = combined.byteLength - (combined.byteLength % NATIVE_CHUNK_BYTES);
        await pushBytes(combined.subarray(0, full));
        pending = combined.subarray(full);
      } else {
        pending = combined;
      }
    };

    for (const initial of job.initialChunks || []) {
      await feed(initial instanceof Uint8Array ? initial : new Uint8Array(initial));
    }
    while (true) {
      const { done, value } = await streamReader.read();
      if (done) break;
      await feed(value instanceof Uint8Array ? value : new Uint8Array(value));
    }
    if (pending.byteLength) {
      await pushBytes(pending);
      pending = new Uint8Array(0);
    }
    if (total && written !== total) {
      throw new Error(`ZIP 下载不完整：预期 ${total} 字节，实际 ${written} 字节。`);
    }

    const committed = await session.request({
      cmd: "writeZip",
      stage: "commit",
      jobId,
      bytesWritten: written
    }, commitTimeoutMs);
    begun = false;
    return {
      fileName: committed.fileName,
      relativePath: committed.relativePath,
      bytesWritten: committed.bytesWritten,
      replacedFilePath: committed.replacedFilePath || null,
      replacementCleanupError: committed.replacementCleanupError || null
    };
  } catch (error) {
    if (begun && !session.closed) {
      await session.request({ cmd: "writeZip", stage: "abort", jobId }, 5_000).catch(() => {});
    }
    throw error;
  } finally {
    try { streamReader?.releaseLock?.(); } catch {}
    if (ownSession) session.close();
  }
}
