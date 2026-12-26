import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_HOST_COOLDOWN_MS,
  DEFAULT_MAX_PER_HOST,
  DEFAULT_MAX_RETRIES,
  computeRetryDelayMs,
  createHostDownloadScheduler,
  createRetryableZipError,
  extractUrlHost,
  formatServerFailedError,
  formatZipHttpError,
  parseRetryAfterMs
} from "../download-throttle.js";

test("parseRetryAfterMs 支持秒数、小数秒、HTTP-date 与无效值回退", () => {
  const nowMs = Date.UTC(2026, 11, 26, 15, 0, 0);
  assert.equal(parseRetryAfterMs("3", nowMs), 3_000);
  assert.equal(parseRetryAfterMs(" 1.5 ", nowMs), 1_500);
  assert.equal(parseRetryAfterMs("0", nowMs), 0);
  assert.equal(parseRetryAfterMs("Sat, 26 Dec 2026 15:00:04 GMT", nowMs), 4_000);
  assert.equal(parseRetryAfterMs("Sat, 26 Dec 2026 14:59:50 GMT", nowMs), 0);
  assert.equal(parseRetryAfterMs("", nowMs), null);
  assert.equal(parseRetryAfterMs("-2", nowMs), null);
  assert.equal(parseRetryAfterMs("not-a-date", nowMs), null);
  assert.equal(parseRetryAfterMs(null, nowMs), null);
});

test("computeRetryDelayMs 优先 Retry-After，缺失时使用 2s -> 5s 加 0~500ms 抖动", () => {
  const now = () => Date.UTC(2026, 11, 26, 15, 0, 0);
  assert.equal(computeRetryDelayMs({ attempt: 0, retryAfter: "7", now, random: () => 0.9 }), 7_000);
  assert.equal(computeRetryDelayMs({ attempt: 0, retryAfter: "Sat, 26 Dec 2026 15:00:03 GMT", now }), 3_000);
  assert.equal(computeRetryDelayMs({ attempt: 0, random: () => 0 }), 2_000);
  assert.equal(computeRetryDelayMs({ attempt: 0, random: () => 0.5 }), 2_250);
  assert.equal(computeRetryDelayMs({ attempt: 0, random: () => 1 }), 2_500);
  assert.equal(computeRetryDelayMs({ attempt: 1, random: () => 0 }), 5_000);
  assert.equal(computeRetryDelayMs({ attempt: 1, random: () => 0.4 }), 5_200);
  assert.equal(computeRetryDelayMs({ attempt: 1, random: () => 1 }), 5_500);
});

test("extractUrlHost 与报错文案附带主机名", () => {
  assert.equal(extractUrlHost("https://DL1.wn01.download/down/1.zip"), "dl1.wn01.download");
  assert.equal(extractUrlHost("not-a-url"), "");
  assert.equal(
    formatZipHttpError(503, "dl1.wn01.download"),
    "ZIP 请求失败（HTTP 503，dl1.wn01.download 并发限流）。"
  );
  assert.equal(
    formatZipHttpError(429, "dl1.wn01.download"),
    "ZIP 请求失败（HTTP 429，dl1.wn01.download 请求过于频繁）。"
  );
  assert.equal(
    formatZipHttpError(500, "dl1.wn01.download"),
    "ZIP 请求失败（HTTP 500，dl1.wn01.download）。"
  );
  assert.match(formatServerFailedError("dl1.wn01.download"), /dl1\.wn01\.download/);
});

test("同主机活跃连接峰值严格为 1 且释放后遵守 400ms 冷却间隔", async () => {
  assert.equal(DEFAULT_MAX_PER_HOST, 1);
  assert.equal(DEFAULT_HOST_COOLDOWN_MS, 400);

  let fakeNow = 10_000;
  const sleeps = [];
  const timeline = [];
  let active = 0;
  let peak = 0;

  const scheduler = createHostDownloadScheduler({
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    }
  });

  const runItem = (id, durationMs) => scheduler.run(`https://dl1.wn01.download/${id}.zip`, async () => {
    active += 1;
    peak = Math.max(peak, active);
    timeline.push({ id, event: "start", at: fakeNow });
    // 模拟流式下载持续耗时
    await Promise.resolve();
    fakeNow += durationMs;
    timeline.push({ id, event: "end", at: fakeNow });
    active -= 1;
    return id;
  });

  const results = await Promise.all([
    runItem(1, 300),
    runItem(2, 200),
    runItem(3, 100)
  ]);

  assert.deepEqual(results, [1, 2, 3]);
  assert.equal(peak, 1, "同主机峰值并发必须严格为 1");
  assert.deepEqual(sleeps, [400, 400], "相邻两次同主机任务间应等待 400ms 冷却");
  assert.deepEqual(timeline, [
    { id: 1, event: "start", at: 10_000 },
    { id: 1, event: "end", at: 10_300 },
    { id: 2, event: "start", at: 10_700 },
    { id: 2, event: "end", at: 10_900 },
    { id: 3, event: "start", at: 11_300 },
    { id: 3, event: "end", at: 11_400 }
  ]);
});

test("不同主机/子域可并行执行且互不阻塞冷却", async () => {
  const gate1 = Promise.withResolvers();
  const gate2 = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  const started = [];

  const scheduler = createHostDownloadScheduler({ hostCooldownMs: 0 });
  const p1 = scheduler.run("https://dl1.wn01.download/1.zip", async ({ host }) => {
    started.push(host);
    active += 1;
    peak = Math.max(peak, active);
    await gate1.promise;
    active -= 1;
    return host;
  });
  const p2 = scheduler.run("https://dl2.wn01.download/2.zip", async ({ host }) => {
    started.push(host);
    active += 1;
    peak = Math.max(peak, active);
    await gate2.promise;
    active -= 1;
    return host;
  });

  await Promise.resolve();
  assert.equal(active, 2, "不同子域应立即并行");
  assert.equal(peak, 2);
  gate1.resolve();
  gate2.resolve();
  assert.deepEqual(await Promise.all([p1, p2]), ["dl1.wn01.download", "dl2.wn01.download"]);
});

test("503 / 429 写前错误按 2s -> 5s + jitter 最多重试 2 次并支持 Retry-After，连续 3 次失败后中止", async () => {
  assert.equal(DEFAULT_MAX_RETRIES, 2);

  // 1. 第 1、2 次 503/429，第 3 次成功恢复
  const sleeps1 = [];
  let fakeNow = 50_000;
  let attempts1 = 0;
  const scheduler1 = createHostDownloadScheduler({
    hostCooldownMs: 0,
    now: () => fakeNow,
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps1.push(ms);
      fakeNow += ms;
    }
  });
  const okRes = await scheduler1.run("https://dl1.wn01.download/recover.zip", async ({ host }) => {
    attempts1 += 1;
    if (attempts1 === 1) {
      throw createRetryableZipError({ message: formatZipHttpError(503, host), status: 503, host });
    }
    if (attempts1 === 2) {
      throw createRetryableZipError({ message: formatZipHttpError(429, host), status: 429, host });
    }
    return "ok";
  });
  assert.equal(okRes, "ok");
  assert.equal(attempts1, 3);
  assert.deepEqual(sleeps1, [2_250, 5_250]);

  // 2. 优先遵守 Retry-After
  const sleeps2 = [];
  let attempts2 = 0;
  const scheduler2 = createHostDownloadScheduler({
    hostCooldownMs: 0,
    now: () => Date.UTC(2026, 11, 26, 15, 0, 0),
    sleep: async (ms) => { sleeps2.push(ms); }
  });
  await scheduler2.run("https://dl1.wn01.download/ra.zip", async ({ host }) => {
    attempts2 += 1;
    if (attempts2 === 1) {
      throw createRetryableZipError({ message: formatZipHttpError(503, host), status: 503, host, retryAfter: "3" });
    }
    if (attempts2 === 2) {
      throw createRetryableZipError({
        message: formatZipHttpError(429, host),
        status: 429,
        host,
        retryAfter: "Sat, 26 Dec 2026 15:00:06 GMT"
      });
    }
    return "ok";
  });
  assert.deepEqual(sleeps2, [3_000, 6_000]);

  // 3. 连续 3 次 503 仍失败 -> 立刻报错并附带主机名，不再尝试第 4 次
  const sleeps3 = [];
  let attempts3 = 0;
  const scheduler3 = createHostDownloadScheduler({
    hostCooldownMs: 0,
    random: () => 0,
    sleep: async (ms) => { sleeps3.push(ms); }
  });
  await assert.rejects(
    () => scheduler3.run("https://dl1.wn01.download/fail.zip", async ({ host }) => {
      attempts3 += 1;
      throw createRetryableZipError({ message: formatZipHttpError(503, host), status: 503, host });
    }),
    /ZIP 请求失败（HTTP 503，dl1\.wn01\.download 并发限流）。/
  );
  assert.equal(attempts3, 3, "最多总共尝试 3 次（首次 + 2 次重试）");
  assert.deepEqual(sleeps3, [2_000, 5_000]);
});

test("已开始写入有效数据后的中途断流错误（未标记 retryableBeforeWrite）绝不重试", async () => {
  let attempts = 0;
  const sleeps = [];
  const scheduler = createHostDownloadScheduler({
    hostCooldownMs: 0,
    sleep: async (ms) => { sleeps.push(ms); }
  });
  await assert.rejects(
    () => scheduler.run("https://dl1.wn01.download/partial.zip", async () => {
      attempts += 1;
      throw new Error("ZIP 下载不完整：预期 1000 字节，实际 512 字节。");
    }),
    /ZIP 下载不完整/
  );
  assert.equal(attempts, 1, "写盘中途断流绝不可重试");
  assert.deepEqual(sleeps, []);
});

test("槽位所有权移交防插队：唤醒队首期间同步到达的新任务不得击穿 maxPerHost = 1", async () => {
  const gate1 = Promise.withResolvers();
  const gate2 = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  const order = [];
  const scheduler = createHostDownloadScheduler({ hostCooldownMs: 0 });

  const p1 = scheduler.run("https://dl1.wn01.download/a.zip", async () => {
    active += 1;
    peak = Math.max(peak, active);
    order.push("start-1");
    await gate1.promise;
    order.push("end-1");
    active -= 1;
  });
  const p2 = scheduler.run("https://dl1.wn01.download/b.zip", async () => {
    active += 1;
    peak = Math.max(peak, active);
    order.push("start-2");
    await gate2.promise;
    order.push("end-2");
    active -= 1;
  });

  await Promise.resolve();
  // 释放 p1 的同一微任务里立即追加 p3，验证 p3 不会插队与 p2 并发
  gate1.resolve();
  const p3 = scheduler.run("https://dl1.wn01.download/c.zip", async () => {
    active += 1;
    peak = Math.max(peak, active);
    order.push("start-3");
    order.push("end-3");
    active -= 1;
  });

  await p1;
  await Promise.resolve();
  assert.equal(peak, 1, "即使在移交间隙追加任务，同主机并发峰值仍必须严格为 1");
  gate2.resolve();
  await Promise.all([p2, p3]);
  assert.equal(peak, 1);
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
});
