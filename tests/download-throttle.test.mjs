import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_HOST_COOLDOWN_MS,
  DEFAULT_MAX_PER_HOST,
  DEFAULT_MAX_RETRIES,
  SERVER1_HOST_COOLDOWN_MS,
  SERVER1_MAX_PER_HOST,
  computeRetryDelayMs,
  createHostDownloadScheduler,
  createRetryableZipError,
  extractUrlHost,
  formatServerFailedError,
  formatZipHttpError,
  isPreWriteFallbackError,
  isRetryableBeforeWriteError,
  openValidatedZipStream,
  parseRetryAfterMs,
  requestServer1DownloadUrl,
  resolveHostPolicy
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

test("按主机并发策略：*.wcdn.date 允许 3 路真并发与 0ms 冷却，*.wn01.download 严格保持 1 并发与 400ms 冷却", async () => {
  assert.equal(SERVER1_MAX_PER_HOST, 3);
  assert.equal(SERVER1_HOST_COOLDOWN_MS, 0);
  assert.deepEqual(resolveHostPolicy("d1.wcdn.date"), { isServer1: true, maxPerHost: 3, hostCooldownMs: 0 });
  assert.deepEqual(resolveHostPolicy("dl1.wn01.download"), { isServer1: false, maxPerHost: 1, hostCooldownMs: 400 });

  const sleeps = [];
  const gates = new Map();
  let activeS1 = 0;
  let peakS1 = 0;
  let activeS2 = 0;
  let peakS2 = 0;
  let fakeNow = 20_000;

  const scheduler = createHostDownloadScheduler({
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    }
  });

  // 启动 5 条同主机 d1.wcdn.date 任务，验证首批同时运行 3 路且 0ms 冷却
  const s1Tasks = [1, 2, 3, 4, 5].map((id) =>
    scheduler.run(`https://d1.wcdn.date/download?key=down%2F${id}.zip`, async ({ isServer1 }) => {
      assert.equal(isServer1, true);
      activeS1 += 1;
      peakS1 = Math.max(peakS1, activeS1);
      const gate = Promise.withResolvers();
      gates.set(`s1-${id}`, gate);
      await gate.promise;
      activeS1 -= 1;
      return id;
    })
  );

  await Promise.resolve();
  assert.equal(activeS1, 3, "d1.wcdn.date 首批应放行 3 路并发");
  assert.equal(peakS1, 3);
  assert.equal(gates.has("s1-4"), false, "第 4 路应排队等待槽位释放");

  gates.get("s1-1").resolve();
  await s1Tasks[0];
  await Promise.resolve();
  assert.equal(gates.has("s1-4"), true, "释放 1 槽位后第 4 路应无冷却立即补位");
  assert.equal(peakS1, 3);

  gates.get("s1-2").resolve();
  gates.get("s1-3").resolve();
  await Promise.all([s1Tasks[1], s1Tasks[2]]);
  await Promise.resolve();
  assert.equal(gates.has("s1-5"), true);
  gates.get("s1-4").resolve();
  gates.get("s1-5").resolve();
  assert.deepEqual(await Promise.all(s1Tasks), [1, 2, 3, 4, 5]);
  assert.equal(peakS1, 3);
  assert.deepEqual(sleeps, [], "*.wcdn.date 不应插入 400ms 冷却");

  // 同一调度器下切到 dl1.wn01.download 仍严格 1 并发 + 400ms 冷却
  const s2Tasks = [1, 2].map((id) =>
    scheduler.run(`https://dl1.wn01.download/${id}.zip`, async ({ isServer1 }) => {
      assert.equal(isServer1, false);
      activeS2 += 1;
      peakS2 = Math.max(peakS2, activeS2);
      await Promise.resolve();
      activeS2 -= 1;
      return id;
    })
  );
  assert.deepEqual(await Promise.all(s2Tasks), [1, 2]);
  assert.equal(peakS2, 1);
  assert.deepEqual(sleeps, [400]);
});

test("requestServer1DownloadUrl 正常签链与各类失败均返回结构化降级原因", async () => {
  // 1. 缺 fileKey
  const noKey = await requestServer1DownloadUrl({ fileKey: "  " });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.stage, "validate");

  // 2. 不受信任的 workerApi（外域 / HTTP / 带凭据）
  for (const badApi of [
    "https://evil.test/api/generate-link",
    "http://d1.wcdn.date/api/generate-link",
    "https://user:pass@d1.wcdn.date/api/generate-link"
  ]) {
    const bad = await requestServer1DownloadUrl({ fileKey: "down/a.zip", workerApi: badApi });
    assert.equal(bad.ok, false);
    assert.equal(bad.stage, "validate");
  }

  // 3. 完整签链成功（含缺省 workerApi 回退默认 d1.wcdn.date）
  const calls = [];
  const signed = await requestServer1DownloadUrl({
    fileKey: "down/1/a.zip",
    fileName: "测试 1話.zip",
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, credentials: init.credentials, body: init.body });
      if (url.includes("act=permission")) {
        return new Response(JSON.stringify({ allowed: true, msg: "" }), { status: 200 });
      }
      return new Response(JSON.stringify({
        success: true,
        url: "https://d1.wcdn.date/download?key=down%2F1%2Fa.zip&expiry=999&sign=abcd"
      }), { status: 200 });
    }
  });
  assert.equal(signed.ok, true);
  assert.equal(signed.url, "https://d1.wcdn.date/download?key=down%2F1%2Fa.zip&expiry=999&sign=abcd");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://www.wnacg.com/?ctl=download&act=permission");
  assert.equal(calls[0].credentials, "include");
  assert.equal(calls[1].url, "https://d1.wcdn.date/api/generate-link");
  assert.equal(calls[1].method, "POST");
  assert.equal(calls[1].credentials, "omit");
  assert.deepEqual(JSON.parse(calls[1].body), { file_key: "down/1/a.zip", file_name: "测试 1話.zip" });

  // 4. permission 返回 allowed: false
  const denied = await requestServer1DownloadUrl({
    fileKey: "down/1/a.zip",
    fetchImpl: async () => new Response(JSON.stringify({ allowed: false, msg: "今日额度已满" }), { status: 200 })
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.stage, "permission");
  assert.match(denied.reason, /今日额度已满/);

  // 5. permission 非 200 或异常
  const perm500 = await requestServer1DownloadUrl({
    fileKey: "down/1/a.zip",
    fetchImpl: async () => new Response("err", { status: 503 })
  });
  assert.equal(perm500.ok, false);
  assert.equal(perm500.stage, "permission");

  // 6. generate-link 返回不受信任 URL 或 success: false
  const badUrl = await requestServer1DownloadUrl({
    fileKey: "down/1/a.zip",
    fetchImpl: async (url) => {
      if (url.includes("act=permission")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
      return new Response(JSON.stringify({ success: true, url: "https://evil.test/download?key=a" }), { status: 200 });
    }
  });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.stage, "generate-link");
  assert.match(badUrl.reason, /不受信任/);

  const genFail = await requestServer1DownloadUrl({
    fileKey: "down/1/a.zip",
    fetchImpl: async (url) => {
      if (url.includes("act=permission")) return new Response(JSON.stringify({ allowed: true }), { status: 200 });
      return new Response(JSON.stringify({ success: false, msg: "签名失败" }), { status: 200 });
    }
  });
  assert.equal(genFail.ok, false);
  assert.equal(genFail.stage, "generate-link");
  assert.match(genFail.reason, /签名失败/);
});

test("openValidatedZipStream 区分 Server 1 写前可降级错误与 Server 2 可退避重试错误", async () => {
  // Server 1 HTTP 503 -> 写前可降级（不走 Server 2 重试标记）
  await assert.rejects(
    () => openValidatedZipStream("https://d1.wcdn.date/download?key=a", {
      allowFallback: true,
      allowRetry: false,
      fetchImpl: async () => new Response("503", { status: 503 })
    }),
    (err) => isPreWriteFallbackError(err) && !isRetryableBeforeWriteError(err)
  );

  // Server 1 非 ZIP 魔数首包 -> 写前可降级
  await assert.rejects(
    () => openValidatedZipStream("https://d1.wcdn.date/download?key=a", {
      allowFallback: true,
      allowRetry: false,
      fetchImpl: async () => new Response(new Uint8Array([0x3c, 0x68, 0x74, 0x6d]), {
        status: 200,
        headers: { "content-type": "application/octet-stream" }
      })
    }),
    (err) => isPreWriteFallbackError(err)
  );

  // Server 2 HTTP 503 -> 写前可重试（不标记 fallback）
  await assert.rejects(
    () => openValidatedZipStream("https://dl1.wn01.download/a.zip", {
      allowFallback: false,
      allowRetry: true,
      fetchImpl: async () => new Response("503", { status: 503, headers: { "retry-after": "2" } })
    }),
    (err) => isRetryableBeforeWriteError(err) && !isPreWriteFallbackError(err) && err.retryAfter === "2"
  );
});
