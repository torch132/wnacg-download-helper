/**
 * 共享 ZIP 下载主机并发槽位与 503/429/SERVER_FAILED 有限退避调度模块。
 * 供 background.js（浮窗批量下载）与 app.js（侧栏批量下载）共用，单一真源避免策略漂移。
 */

export const DEFAULT_MAX_PER_HOST = 1;
export const DEFAULT_HOST_COOLDOWN_MS = 400;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAYS_MS = Object.freeze([2_000, 5_000]);
export const DEFAULT_RETRY_JITTER_MS = 500;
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
 * 创建按主机隔离的 ZIP 下载调度器：
 * 1. 同主机同一时刻最多允许 maxPerHost（默认 1）条活跃 ZIP 传输，不同主机可并行；
 * 2. 每条传输完成或失败释放槽位后，对该主机强制等待 hostCooldownMs（默认 400ms）再放行下一条；
 * 3. 对标注 retryableBeforeWrite 的错误执行最多 maxRetries（默认 2）次有限退避重试。
 */
export function createHostDownloadScheduler(explicitOptions = {}) {
  const hostStates = new Map();

  const resolveOptions = (runOptions = {}) => ({
    maxPerHost: DEFAULT_MAX_PER_HOST,
    hostCooldownMs: DEFAULT_HOST_COOLDOWN_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    retryBaseDelaysMs: DEFAULT_RETRY_BASE_DELAYS_MS,
    retryJitterMs: DEFAULT_RETRY_JITTER_MS,
    sleep: defaultSleep,
    random: Math.random,
    now: Date.now,
    ...(testOverrides || {}),
    ...explicitOptions,
    ...runOptions
  });

  async function withHostSlot(host, fn, runOptions = {}) {
    const opts = resolveOptions(runOptions);
    const maxPerHost = Math.max(1, Number(opts.maxPerHost) || DEFAULT_MAX_PER_HOST);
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
      return await fn();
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
    return withHostSlot(host, async () => {
      const opts = resolveOptions(runOptions);
      const maxRetries = Math.max(0, Number(opts.maxRetries) || 0);
      let attempt = 0;

      while (true) {
        try {
          return await task({ host, attempt, maxRetries });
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
