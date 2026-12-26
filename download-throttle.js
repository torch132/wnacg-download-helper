import {
  DEFAULT_SERVER1_WORKER_API,
  hasZipLocalFileHeader,
  isAllowedServer1Url,
  isTrustedServer1Host
} from "./core.js";

/**
 * 共享 ZIP 下载主机并发槽位、Server 1 签链与 503/429/SERVER_FAILED 有限退避调度模块。
 * 供 background.js（浮窗批量下载）与 app.js（侧栏批量下载）共用，单一真源避免策略漂移。
 */

export const DEFAULT_MAX_PER_HOST = 1;
export const DEFAULT_HOST_COOLDOWN_MS = 400;
export const SERVER1_MAX_PER_HOST = 3;
export const SERVER1_HOST_COOLDOWN_MS = 0;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAYS_MS = Object.freeze([2_000, 5_000]);
export const DEFAULT_RETRY_JITTER_MS = 500;
export const DEFAULT_SERVER1_SIGN_TIMEOUT_MS = 15_000;
export const DEFAULT_WNACG_ORIGIN = "https://www.wnacg.com";
export const RETRYABLE_HTTP_STATUSES = new Set([429, 503]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let testOverrides = null;

/** 仅供自动化测试覆盖默认冷却与退避参数；传入 null 恢复生产默认值。 */
export function setDownloadThrottleTestOverrides(overrides) {
  testOverrides = overrides ? { ...overrides } : null;
}

export function extractUrlHost(url) {
  try {
    return new URL(String(url || "")).host.toLowerCase();
  } catch {
    return "";
  }
}

export function isRetryableHttpStatus(status) {
  return RETRYABLE_HTTP_STATUSES.has(Number(status));
}

/**
 * 解析 HTTP Retry-After 响应头（支持非负秒数与 HTTP-date），无效或缺失时返回 null。
 */
export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (headerValue === null || headerValue === undefined) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;

  if (/^[+-]?\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1_000);
    }
    return null;
  }

  // RFC 7231 HTTP-date 必含月份/星期字母，先过滤纯数字或异常片段以防 V8 Date.parse 误解析。
  if (!/[a-zA-Z]/u.test(trimmed)) return null;
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  return Math.max(0, targetMs - nowMs);
}

/**
 * 计算下一次退避等待时长：优先遵循 Retry-After，否则使用 2s -> 5s 加 0~500ms 随机抖动。
 */
export function computeRetryDelayMs({
  attempt = 0,
  retryAfter = null,
  retryBaseDelaysMs = DEFAULT_RETRY_BASE_DELAYS_MS,
  retryJitterMs = DEFAULT_RETRY_JITTER_MS,
  random = Math.random,
  now = Date.now
} = {}) {
  const headerDelay = parseRetryAfterMs(retryAfter, now());
  if (headerDelay !== null) return headerDelay;

  const delays = Array.isArray(retryBaseDelaysMs) && retryBaseDelaysMs.length
    ? retryBaseDelaysMs
    : DEFAULT_RETRY_BASE_DELAYS_MS;
  const base = Number(delays[attempt] ?? delays[delays.length - 1]) || 0;
  const rawRand = Number(random());
  const clampedRand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0;
  const jitterCap = Math.max(0, Number(retryJitterMs) || 0);
  const jitter = jitterCap > 0 ? Math.round(clampedRand * jitterCap) : 0;
  return Math.max(0, base + jitter);
}

export function formatZipHttpError(status, host = "") {
  const code = Number(status);
  const safeHost = String(host || "").trim();
  if (code === 503) {
    return safeHost
      ? `ZIP 请求失败（HTTP 503，${safeHost} 并发限流）。`
      : "ZIP 请求失败（HTTP 503）。";
  }
  if (code === 429) {
    return safeHost
      ? `ZIP 请求失败（HTTP 429，${safeHost} 请求过于频繁）。`
      : "ZIP 请求失败（HTTP 429）。";
  }
  return safeHost
    ? `ZIP 请求失败（HTTP ${code}，${safeHost}）。`
    : `ZIP 请求失败（HTTP ${code}）。`;
}

export function formatServerFailedError(host = "", suffix = "") {
  const safeHost = String(host || "").trim();
  const base = safeHost
    ? `下载服务器暂时不可用（可能为 HTTP 503，${safeHost} 并发限流），请稍后重试`
    : "下载服务器暂时不可用（可能为 HTTP 503），请稍后重试";
  return suffix ? `${base}${suffix}` : base;
}

/**
 * 标记“尚未写入任何有效数据前”触发的可重试错误（HTTP 503 / 429 / SERVER_FAILED）。
 * 一旦开始流式写入有效数据后发生断流或校验错误，绝不使用此标记，避免半成品脏写。
 */
export function createRetryableZipError({
  message,
  retryAfter = null,
  status = null,
  code = null,
  host = ""
}) {
  return Object.assign(new Error(message), {
    retryableBeforeWrite: true,
    retryAfter,
    status,
    code,
    host
  });
}

export function isRetryableBeforeWriteError(error) {
  return Boolean(error && error.retryableBeforeWrite === true);
}

/**
 * 标记 Server 1 在尚未写入任何有效数据前失败的错误，供调用方自动无缝降级至 Server 2。
 * 一旦开始向本机助手或磁盘写入有效数据后发生断流，绝不使用此标记。
 */
export function createPreWriteFallbackError(message, details = {}) {
  return Object.assign(new Error(message), {
    fallbackToServer2: true,
    ...details
  });
}

export function isPreWriteFallbackError(error) {
  return Boolean(error && error.fallbackToServer2 === true);
}

/**
 * 解析指定主机的默认并发上限与冷却时长：
 * - *.wcdn.date（Server 1）：允许 3 路并发、0ms 冷却；
 * - *.wn01.download 及其他 Server 2 主机：严格保持单主机 1 并发与 400ms 冷却。
 */
export function resolveHostPolicy(host, overrides = {}) {
  const isServer1 = isTrustedServer1Host(host);
  const baseMax = isServer1 ? SERVER1_MAX_PER_HOST : DEFAULT_MAX_PER_HOST;
  const baseCooldown = isServer1 ? SERVER1_HOST_COOLDOWN_MS : DEFAULT_HOST_COOLDOWN_MS;
  const maxPerHost = overrides.maxPerHost !== undefined
    ? Math.max(1, Number(overrides.maxPerHost) || baseMax)
    : baseMax;
  const hostCooldownMs = overrides.hostCooldownMs !== undefined
    ? Math.max(0, Number(overrides.hostCooldownMs) || 0)
    : baseCooldown;
  return { isServer1, maxPerHost, hostCooldownMs };
}

async function fetchJsonWithTimeout(fetchImpl, url, init, timeoutMs, stageLabel) {
  const controller = new AbortController();
  const limit = Number(timeoutMs);
  const timer = Number.isFinite(limit) && limit > 0
    ? setTimeout(() => controller.abort(), limit)
    : null;
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!response || response.status !== 200) {
      await response?.body?.cancel?.().catch(() => {});
      return { ok: false, reason: `${stageLabel}失败（HTTP ${response?.status ?? "未知"}）。` };
    }
    let data;
    try {
      data = await response.json();
    } catch {
      return { ok: false, reason: `${stageLabel}返回非有效 JSON。` };
    }
    return { ok: true, data };
  } catch (error) {
    if (error?.name === "AbortError") {
      return { ok: false, reason: `${stageLabel}超时。` };
    }
    return { ok: false, reason: `${stageLabel}异常：${error?.message || String(error)}` };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * 共享 Server 1 签链辅助函数（供 background.js 与 app.js 复用）：
 * 1. 校验 server1FileKey 非空且 server1WorkerApi 为受信任 https://*.wcdn.date/* 地址；
 * 2. GET ${origin}/?ctl=download&act=permission 确认 HTTP 200 且 allowed === true；
 * 3. POST ${workerApi} 确认 HTTP 200、success === true 且返回受信任 https://*.wcdn.date/... 直链；
 * 任一步骤失败均返回 { ok: false, stage, reason }，供调用方自动无缝降级到 Server 2。
 */
export async function requestServer1DownloadUrl({
  fileKey,
  fileName = "",
  workerApi,
  origin = DEFAULT_WNACG_ORIGIN,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_SERVER1_SIGN_TIMEOUT_MS
} = {}) {
  const cleanKey = String(fileKey ?? "").trim();
  if (!cleanKey) {
    return { ok: false, stage: "validate", reason: "缺少 Server 1 file_key。" };
  }
  const rawApi = workerApi === undefined || workerApi === null ? "" : String(workerApi).trim();
  const resolvedApi = rawApi || DEFAULT_SERVER1_WORKER_API;
  if (!isAllowedServer1Url(resolvedApi)) {
    return { ok: false, stage: "validate", reason: "Server 1 签链接口地址不受信任。" };
  }
  let originUrl;
  try {
    originUrl = new URL(String(origin || DEFAULT_WNACG_ORIGIN));
  } catch {
    originUrl = null;
  }
  if (!originUrl || originUrl.protocol !== "https:") {
    return { ok: false, stage: "validate", reason: "Server 1 权限接口 origin 无效。" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, stage: "validate", reason: "当前环境缺少 fetch 实现。" };
  }

  const permUrl = `${originUrl.origin}/?ctl=download&act=permission`;
  const permResult = await fetchJsonWithTimeout(
    fetchImpl,
    permUrl,
    { method: "GET", cache: "no-store", credentials: "include" },
    timeoutMs,
    "Server 1 权限校验"
  );
  if (!permResult.ok) {
    return { ok: false, stage: "permission", reason: permResult.reason };
  }
  if (!permResult.data || typeof permResult.data !== "object" || permResult.data.allowed !== true) {
    const msg = String(permResult.data?.msg || "").trim();
    return {
      ok: false,
      stage: "permission",
      reason: msg ? `Server 1 权限校验未通过：${msg}` : "Server 1 权限校验未通过（allowed !== true）。"
    };
  }

  const cleanName = String(fileName ?? "").trim() || "download.zip";
  const genResult = await fetchJsonWithTimeout(
    fetchImpl,
    resolvedApi,
    {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_key: cleanKey, file_name: cleanName })
    },
    timeoutMs,
    "Server 1 签链请求"
  );
  if (!genResult.ok) {
    return { ok: false, stage: "generate-link", reason: genResult.reason };
  }
  if (!genResult.data || typeof genResult.data !== "object" || genResult.data.success !== true) {
    const msg = String(genResult.data?.msg || "").trim();
    return {
      ok: false,
      stage: "generate-link",
      reason: msg ? `Server 1 签链失败：${msg}` : "Server 1 签链失败（success !== true）。"
    };
  }
  const signedUrl = String(genResult.data.url ?? "").trim();
  if (!isAllowedServer1Url(signedUrl)) {
    return { ok: false, stage: "generate-link", reason: "Server 1 返回了不受信任的下载链接。" };
  }
  return { ok: true, url: signedUrl, workerApi: resolvedApi };
}

/**
 * 打开 ZIP 下载流并在写入任何本地数据前完成 HTTP 状态、Content-Type 与 4 字节 PK\x03\x04 魔数校验。
 * - allowFallback=true（Server 1）：任意写前失败抛 fallbackToServer2 错误，供调用方自动降级 Server 2；
 * - allowRetry=true（Server 2）：写前 503/429 抛 retryableBeforeWrite 错误，由调度器退避重试。
 */
export async function openValidatedZipStream(url, {
  host = extractUrlHost(url),
  allowFallback = false,
  allowRetry = true,
  fetchImpl = globalThis.fetch
} = {}) {
  const failBeforeWrite = (message, extra = {}) => {
    if (allowFallback) return createPreWriteFallbackError(message, { host, ...extra });
    if (allowRetry && extra.retryable) {
      return createRetryableZipError({ message, host, ...extra });
    }
    return new Error(message);
  };

  let response;
  try {
    response = await fetchImpl(url, {
      cache: "no-store",
      credentials: "omit"
    });
  } catch (error) {
    if (allowFallback) {
      throw createPreWriteFallbackError(error?.message || "ZIP 网络请求失败。", { host, cause: error });
    }
    throw error;
  }

  if (!response.ok) {
    const retryAfter = response.headers?.get?.("retry-after") ?? null;
    await response.body?.cancel?.().catch(() => {});
    const message = formatZipHttpError(response.status, host);
    throw failBeforeWrite(message, {
      retryable: isRetryableHttpStatus(response.status),
      retryAfter,
      status: response.status
    });
  }

  const contentType = (response.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType && !/(zip|octet-stream)/u.test(contentType)) {
    await response.body?.cancel?.().catch(() => {});
    throw failBeforeWrite(`下载响应不是 ZIP 文件（${contentType}）。`);
  }
  if (!response.body) {
    throw failBeforeWrite("浏览器未提供可读取的下载数据流。");
  }

  const reader = response.body.getReader();
  const initialChunks = [];
  let initialBytes = 0;
  try {
    while (initialBytes < 4) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        initialChunks.push(bytes);
        initialBytes += bytes.byteLength;
      }
    }
  } catch (error) {
    try { reader.releaseLock(); } catch {}
    await response.body?.cancel?.().catch(() => {});
    if (allowFallback) {
      throw createPreWriteFallbackError(error?.message || "读取 ZIP 响应头失败。", { host, cause: error });
    }
    throw error;
  }

  const header = new Uint8Array(Math.min(initialBytes, 4));
  let offset = 0;
  for (const chunk of initialChunks) {
    const take = Math.min(chunk.byteLength, 4 - offset);
    header.set(chunk.subarray(0, take), offset);
    offset += take;
    if (offset >= 4) break;
  }
  if (header.byteLength < 4 || !hasZipLocalFileHeader(header)) {
    try { reader.releaseLock(); } catch {}
    await response.body?.cancel?.().catch(() => {});
    throw failBeforeWrite("下载内容缺少有效 ZIP 文件头，已停止写入。");
  }

  return { response, reader, initialChunks };
}

/**
 * 创建按主机隔离的 ZIP 下载调度器：
 * 1. 按主机策略放行并发：*.wcdn.date 默认 3 路并发/0ms 冷却；*.wn01.download 等默认 1 路并发/400ms 冷却；
 * 2. 槽位释放时将所有权直接移交队首等待者，避免微任务间隙插队击穿并发上限；
 * 3. 对标注 retryableBeforeWrite 的错误执行最多 maxRetries（默认 2）次有限退避重试。
 */
export function createHostDownloadScheduler(explicitOptions = {}) {
  const hostStates = new Map();

  const resolveOptions = (host, runOptions = {}) => {
    const mergedOverrides = {
      ...(testOverrides || {}),
      ...explicitOptions,
      ...runOptions
    };
    const policy = resolveHostPolicy(host, mergedOverrides);
    return {
      maxRetries: DEFAULT_MAX_RETRIES,
      retryBaseDelaysMs: DEFAULT_RETRY_BASE_DELAYS_MS,
      retryJitterMs: DEFAULT_RETRY_JITTER_MS,
      sleep: defaultSleep,
      random: Math.random,
      now: Date.now,
      ...mergedOverrides,
      maxPerHost: policy.maxPerHost,
      hostCooldownMs: policy.hostCooldownMs,
      isServer1: policy.isServer1
    };
  };

  async function withHostSlot(host, fn, runOptions = {}) {
    const opts = resolveOptions(host, runOptions);
    const maxPerHost = opts.maxPerHost;
    let state = hostStates.get(host);
    if (!state) {
      state = { active: 0, queue: [], nextAvailableAt: 0 };
      hostStates.set(host, state);
    }

    if (state.active < maxPerHost) {
      state.active += 1;
    } else {
      await new Promise((resolve) => state.queue.push(resolve));
    }

    try {
      const waitMs = state.nextAvailableAt - opts.now();
      if (waitMs > 0) {
        await opts.sleep(waitMs);
      }
      return await fn(opts);
    } finally {
      const cooldownMs = Math.max(0, Number(opts.hostCooldownMs) || 0);
      if (cooldownMs > 0) {
        const candidateNext = opts.now() + cooldownMs;
        if (candidateNext > state.nextAvailableAt) {
          state.nextAvailableAt = candidateNext;
        }
      }
      const nextWake = state.queue.shift();
      if (nextWake) {
        // 直接把槽位所有权移交队首等待者，保持 active 不变，避免新请求插队击穿 maxPerHost。
        nextWake();
      } else {
        state.active -= 1;
      }
    }
  }

  async function run(url, task, runOptions = {}) {
    const host = extractUrlHost(url) || "unknown";
    return withHostSlot(host, async (opts) => {
      const maxRetries = Math.max(0, Number(opts.maxRetries) || 0);
      let attempt = 0;

      while (true) {
        try {
          return await task({ host, attempt, maxRetries, isServer1: opts.isServer1 });
        } catch (error) {
          if (!isRetryableBeforeWriteError(error) || attempt >= maxRetries) {
            throw error;
          }
          const delayMs = computeRetryDelayMs({
            attempt,
            retryAfter: error.retryAfter ?? null,
            retryBaseDelaysMs: opts.retryBaseDelaysMs,
            retryJitterMs: opts.retryJitterMs,
            random: opts.random,
            now: opts.now
          });
          opts.onRetry?.({
            host,
            attempt: attempt + 1,
            maxRetries,
            delayMs,
            error
          });
          attempt += 1;
          if (delayMs > 0) {
            await opts.sleep(delayMs);
          }
        }
      }
    }, runOptions);
  }

  return { run };
}
