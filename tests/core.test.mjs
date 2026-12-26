import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { SimpleDOMParser } from "./helpers/simple-dom-parser.mjs";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const corePath = resolve(testDirectory, "../core.js");
const coreSource = await readFile(corePath, "utf8");
const core = await import(
  `data:text/javascript;base64,${Buffer.from(coreSource).toString("base64")}`
);

const fixture = (name) => readFile(resolve(testDirectory, "fixtures", name), "utf8");

test("normalizeTitle 执行 NFKC、空白折叠和大小写统一", () => {
  assert.equal(core.normalizeTitle("  ＡＰＰ\t第１話\n"), "app 第1話");
  assert.equal(core.normalizeTitle(null), "");
});

test("splitTitleTags 只分段精确匹配的标题标签", () => {
  assert.deepEqual(
    core.splitTitleTags("作品 [中国翻訳][DL版][無修正] 12話"),
    [
      { text: "作品 ", kind: null },
      { text: "[中国翻訳]", kind: "translation" },
      { text: "[DL版]", kind: "dl" },
      { text: "[無修正]", kind: "uncensored" },
      { text: " 12話", kind: null },
    ],
  );
  assert.deepEqual(core.splitTitleTags("[中国翻译] DL版"), [
    { text: "[中国翻译] DL版", kind: null },
  ]);
  assert.deepEqual(core.splitTitleTags('<img onerror="x">[DL版]'), [
    { text: '<img onerror="x">', kind: null },
    { text: "[DL版]", kind: "dl" },
  ]);
  assert.deepEqual(core.splitTitleTags("[無修正品] [無修正]"), [
    { text: "[無修正品] ", kind: null },
    { text: "[無修正]", kind: "uncensored" },
  ]);
});

test("findLongestPrefixMatch 选择最长启用前缀", () => {
  const general = { id: "a", prefix: "獵艷", enabled: true };
  const exact = { id: "b", prefix: "獵艷管理員", enabled: true };
  const disabled = { id: "c", prefix: "獵艷管理員 55", enabled: false };
  assert.equal(
    core.findLongestPrefixMatch("獵艷管理員   55-56話", [general, exact, disabled]),
    exact,
  );
  assert.equal(core.findLongestPrefixMatch("其他漫畫", [general]), null);
});

test("parseAlbumListHtml 从真实页面结构提取并按 aid 去重", async () => {
  const html = `${await fixture("albums.html")}<li class="gallary_item"><a href="/photos-index-aid-384585.html" title="重複"></a></li>`;
  assert.deepEqual(
    core.parseAlbumListHtml(html, { parserCtor: SimpleDOMParser }),
    [
      {
        aid: "384588",
        title: "為民服務App 25-26話",
        url: "https://www.wnacg.com/photos-index-aid-384588.html",
        isCollection: false,
      },
      {
        aid: "384585",
        title: "獵艷管理員 55-56話",
        url: "https://www.wnacg.com/photos-index-aid-384585.html",
        isCollection: false,
      },
      {
        aid: "388288",
        title: "朋友的媽媽 外傳",
        url: "https://www.wnacg.com/photos-index-aid-388288.html",
        isCollection: true,
      },
      {
        aid: "388289",
        title: "普通完結漫畫",
        url: "https://www.wnacg.com/photos-index-aid-388289.html",
        isCollection: false,
      },
    ],
  );
});

test("合集分类与连载或完结状态独立，普通连载仍是单话", () => {
  const html = `<ul>
    <li class="gallary_item"><a href="/photos-index-aid-390059.html" title="连载合集"><span class="sr_ctag">合集</span><span class="sr_stag">連載中</span></a></li>
    <li class="gallary_item"><a href="/photos-index-aid-390060.html" title="完结合集"><span class="sr_ctag">合集</span><span class="sr_stag end">完結</span></a></li>
    <li class="gallary_item"><a href="/photos-index-aid-390061.html" title="普通连载 7話"><span class="sr_stag">連載中</span></a></li>
  </ul>`;
  const albums = core.parseAlbumListHtml(html, { parserCtor: SimpleDOMParser });
  assert.deepEqual(albums.map((album) => album.isCollection), [true, true, false]);
});

test("parseAlbumListHtml 在结构变化或缺少 DOMParser 时明确失败", () => {
  assert.throws(
    () => core.parseAlbumListHtml("<html></html>", { parserCtor: SimpleDOMParser }),
    /页面结构可能已变化/,
  );
  assert.throws(
    () => core.parseAlbumListHtml("<html></html>", { parserCtor: null }),
    /DOMParser/,
  );
});

test("下载页只接受受信任域名上的 HTTPS ZIP 备用直链", async () => {
  const html = await fixture("download.html");
  const result = core.parseDownloadPageHtml(html, {
    parserCtor: SimpleDOMParser,
  });
  assert.equal(
    result,
    "https://dl1.wn01.download/down/9999/0123456789abcdef0123456789abcdef.zip?n=%E6%B8%AC%E8%A9%A6%E6%BC%AB%E7%95%AB",
  );
  assert.equal(core.parseDownloadPageText(html), result);
  assert.equal(
    core.parseDownloadTitleText("<title>與生巨來 1-9話.zip 下載 - 紳士漫畫</title>"),
    "與生巨來 1-9話",
  );
  assert.equal(
    core.parseDownloadPageText(
      '<a href="https://dl1.wn01.download/file.zip?n=a&amp;x=1" class="primary ads">下载</a>',
    ),
    "https://dl1.wn01.download/file.zip?n=a&x=1",
  );
  assert.equal(
    core.isAllowedDownloadUrl("https://dl2.wn01.download/file.ZIP?x=1"),
    true,
  );
  assert.equal(core.isAllowedDownloadUrl("http://dl1.wn01.download/file.zip"), false);
  assert.equal(core.isAllowedDownloadUrl("https://wn01.download.evil.test/file.zip"), false);
  assert.equal(core.isAllowedDownloadUrl("https://dl1.wn01.download/file.exe"), false);
  assert.equal(core.isAllowedDownloadUrl("https://user:pass@dl1.wn01.download/file.zip"), false);
  assert.equal(core.isAllowedDownloadUrl("https://dl1.wn01.download:8443/file.zip"), false);
  assert.equal(
    core.isAllowedDownloadUrl("https://d1.wcdn.date/download?key=down%2F1.zip&expiry=1&sign=abc"),
    true,
  );
  assert.equal(core.isAllowedServer1Url("https://d1.wcdn.date/api/generate-link"), true);
  assert.equal(core.isAllowedServer1Url("https://d2.wcdn.date/download?key=a"), true);
  assert.equal(core.isAllowedServer1Url("http://d1.wcdn.date/download?key=a"), false);
  assert.equal(core.isAllowedServer1Url("https://user:pass@d1.wcdn.date/download?key=a"), false);
  assert.equal(core.isAllowedServer1Url("https://d1.wcdn.date:8443/download?key=a"), false);
  assert.equal(core.isAllowedServer1Url("https://wcdn.date.evil.test/download?key=a"), false);
  assert.equal(core.isAllowedServer1Url("https://dl1.wn01.download/file.zip"), false);
  assert.equal(core.isAllowedServer1Url("https://d1.wcdn.date/"), false);
  assert.equal(core.isAllowedDownloadUrl("http://d1.wcdn.date/download?key=a"), false);
  assert.equal(core.isAllowedDownloadUrl("https://user:pass@d1.wcdn.date/download?key=a"), false);
  assert.equal(core.isAllowedDownloadUrl("https://wcdn.date.evil.test/download?key=a"), false);
});

test("parseDownloadPageHtml 拒绝仅含不可信链接的页面", () => {
  assert.throws(
    () =>
      core.parseDownloadPageHtml(
        '<a class="ads" href="https://evil.test/file.zip">bad</a>',
        { parserCtor: SimpleDOMParser },
      ),
    /未包含受信任/,
  );
});

test("parseDownloadItemsText 保持普通下载页兼容并生成稳定身份", async () => {
  const html = await fixture("download.html");
  const result = core.parseDownloadItemsText(html, {
    sourceAid: "384585",
    sourceTitle: "獵艷管理員 55-56話",
    pageUrl: "https://www.wnacg.com/download-index-aid-384585.html",
  });
  assert.equal(result.kind, "single");
  assert.equal(result.isCollection, false);
  assert.deepEqual(result.items, [{
    recordKey: "album:384585",
    aid: "384585",
    sourceAid: "384585",
    downloadAid: "384585",
    title: "獵艷管理員 55-56話",
    downloadPageUrl: "https://www.wnacg.com/download-index-aid-384585.html",
    zipUrl: "https://dl1.wn01.download/down/9999/0123456789abcdef0123456789abcdef.zip?n=%E6%B8%AC%E8%A9%A6%E6%BC%AB%E7%95%AB",
    isCollection: false,
    server1WorkerApi: null,
    server1FileKey: null,
    server1FileName: null,
  }]);
  assert.equal(core.parseDownloadPageText(html), result.items[0].zipUrl);
});

test("parseDownloadItemsText 将合集父 aid 展开为可信 ZIP 子章节", async () => {
  const html = await fixture("download-collection.html");
  const result = core.parseDownloadItemsText(html);
  assert.deepEqual(
    {
      kind: result.kind,
      isCollection: result.isCollection,
      sourceAid: result.sourceAid,
      seriesId: result.seriesId,
      total: result.total,
      limit: result.limit,
      page: result.page,
    },
    {
      kind: "collection",
      isCollection: true,
      sourceAid: "388288",
      seriesId: "388288",
      total: 5,
      limit: 30,
      page: 1,
    },
  );
  assert.deepEqual(result.items, [
    {
      recordKey: "bundle:388288:213231",
      aid: "213231",
      sourceAid: "388288",
      downloadAid: "213231",
      title: "朋友的媽媽 外傳1-3話",
      downloadPageUrl: "https://www.wnacg.com/download-index-aid-213231.html?s=388288",
      zipUrl: "https://dl1.wn01.download/down/213231/a.zip?n=a",
      isCollection: true,
      server1WorkerApi: core.DEFAULT_SERVER1_WORKER_API,
      server1FileKey: "down/a.zip",
      server1FileName: "朋友的媽媽 外傳1-3話.zip",
    },
    {
      recordKey: "bundle:388288:215244",
      aid: "215244",
      sourceAid: "388288",
      downloadAid: "215244",
      title: "朋友的媽媽 外傳4-5話",
      downloadPageUrl: "https://www.wnacg.com/download-index-aid-215244.html?s=388288",
      zipUrl: "https://dl2.wn01.download/down/215244/b.zip?n=b&x=1",
      isCollection: true,
      server1WorkerApi: core.DEFAULT_SERVER1_WORKER_API,
      server1FileKey: "down/b.zip",
      server1FileName: "朋友的媽媽 外傳4-5話.zip",
    },
  ]);
});

test("parseDownloadItemsText 不把完结状态误判为合集", () => {
  const html = '<title>普通完結漫畫.zip 下載 - 紳士漫畫</title><a class="ads" href="//dl1.wn01.download/normal.zip">下載</a><span class="sr_stag end">完結</span>';
  const result = core.parseDownloadItemsText(html, { sourceAid: "388289" });
  assert.equal(result.kind, "single");
  assert.equal(result.items[0].recordKey, "album:388289");
});

test("合集 HTML 与分页 JSON 都拒绝不可信或非 ZIP 链接", async () => {
  const html = (await fixture("download-collection.html"))
    .replace("https://dl2.wn01.download/down/215244/b.zip", "https://evil.test/b.zip");
  assert.throws(() => core.parseDownloadItemsText(html), /未包含受信任/);
  assert.throws(
    () => core.parseCollectionChapterPage({
      code: 0,
      list: [{ id: 1, name: "章节", dl2: "https://dl1.wn01.download/file.exe" }],
    }, { sourceAid: "388288" }),
    /未包含受信任/,
  );
});

test("parseCollectionChapterPage 解析超过首屏的合集章节分页", () => {
  const result = core.parseCollectionChapterPage(JSON.stringify({
    code: 0,
    list: [
      {
        id: 300031,
        idx: 31,
        name: "第31話 朋友的媽媽 外傳61-62話",
        pages: 42,
        key: "down/300031/c.zip",
        dl2: "//dl3.wn01.download/down/300031/c.zip?n=c&amp;x=1",
      },
    ],
    total: 35,
    page: 2,
    limit: 30,
  }), { sourceAid: "388288" });

  assert.equal(result.page, 2);
  assert.equal(result.total, 35);
  assert.deepEqual(result.items[0], {
    recordKey: "bundle:388288:300031",
    aid: "300031",
    sourceAid: "388288",
    downloadAid: "300031",
    title: "朋友的媽媽 外傳61-62話",
    downloadPageUrl: "https://www.wnacg.com/download-index-aid-300031.html?s=388288",
    zipUrl: "https://dl3.wn01.download/down/300031/c.zip?n=c&x=1",
    isCollection: true,
    server1WorkerApi: core.DEFAULT_SERVER1_WORKER_API,
    server1FileKey: "down/300031/c.zip",
    server1FileName: "朋友的媽媽 外傳61-62話.zip",
  });
  assert.deepEqual(
    core.parseCollectionChapterPage({ code: 0, list: [], total: 35, page: 3, limit: 30 }, { sourceAid: "388288" }).items,
    [],
  );
  assert.throws(
    () => core.parseCollectionChapterPage("not-json", { sourceAid: "388288" }),
    /不是有效 JSON/,
  );
});

test("sanitizeFileName 保留中文并替换路径非法字符", () => {
  assert.equal(
    core.sanitizeFileName(' 獵艷管理員: 55/56話? "完". '),
    "獵艷管理員_ 55_56話_ _完_",
  );
  assert.equal(core.sanitizeFileName("\u0000 ... ", "未命名"), "未命名");
  assert.equal(core.sanitizeFileName("标题\u2028分隔\u2029符"), "标题分隔符");
  assert.equal(core.sanitizeFileName("", "备选/名称?"), "备选_名称_");
});

test("deriveComicName 从常见话数后缀推断漫画目录名", () => {
  assert.equal(core.deriveComicName("與生巨來 1-9話"), "與生巨來");
  assert.equal(core.deriveComicName("人妻獵人 133-134话"), "人妻獵人");
  assert.equal(core.deriveComicName("漫畫 第12巻"), "漫畫");
  assert.equal(
    core.deriveComicName("中了傳教士的美人計 34-35話 [無修正] [DL版]"),
    "中了傳教士的美人計",
  );
  assert.equal(
    core.deriveComicName("[陸の孤島亭 (しゃよー)] 桜春女学院の男優 1~6 [中国翻訳] [無修正] [DL版]"),
    "[陸の孤島亭 (しゃよー)] 桜春女学院の男優",
  );
  assert.equal(core.deriveComicName("作品名稱 [中国翻訳]"), "作品名稱");
  assert.equal(core.deriveComicName("Single Volume [DL版]"), "Single Volume");
  assert.equal(core.deriveComicName("Room 101"), "Room 101");
  assert.equal(core.deriveComicName(""), "一键下载");
  assert.equal(new TextEncoder().encode(core.truncateUtf8("漫画".repeat(100), 120)).byteLength, 120);
  assert.equal(core.truncateUtf8("abc. ", 20), "abc");
});

test("extractChapterLabel 只提取完整标题末尾的话数标签", () => {
  assert.equal(core.extractChapterLabel("中了傳教士的美人計 34-35話"), "34-35話");
  assert.equal(core.extractChapterLabel("人妻獵人 第 133 至 134 话"), "第133至134话");
  assert.equal(core.extractChapterLabel("作品 全 12 回（完）"), "全12回");
  assert.equal(core.extractChapterLabel("Comic Chapter 7 - 8"), "Chapter 7-8");
  assert.equal(core.extractChapterLabel("Comic EP. 12-13"), "EP. 12-13");
  assert.equal(core.extractChapterLabel("漫畫 第１２巻"), "第12巻");
  assert.equal(
    core.extractChapterLabel("漫畫 特別篇 2", { seriesPrefix: "漫畫 特別篇" }),
    "2",
  );
  assert.equal(core.extractChapterLabel("Single Volume [DL版]"), null);
  assert.equal(core.extractChapterLabel("作品 2026 年版"), null);
  assert.equal(core.extractChapterLabel("Room 101"), null);
});

test("formatBaselineLabel 只显示系列话数并让全局边界回退为 aid", () => {
  assert.equal(core.formatBaselineLabel({
    prefix: "中了傳教士的美人計",
    baselineTitle: "中了傳教士的美人計 34-35話",
    baselineAid: "123",
    baselineKind: "series",
  }), "34-35話");
  assert.equal(core.formatBaselineLabel({
    prefix: "未找到",
    baselineTitle: "其他漫畫 55話",
    baselineAid: "456",
    baselineKind: "global",
  }), "aid 456");
  assert.equal(core.formatBaselineLabel({ baselineTitle: "无话数", baselineAid: "789" }), "aid 789");
});

test("createUpdateCandidates 按 aid 去重、最长前缀归属并初始化 pending", () => {
  const detectedAt = "2026-09-19T00:00:00.000Z";
  const existing = [{ aid: "100", status: "downloaded" }];
  const result = core.createUpdateCandidates({
    albums: [
      { aid: "100", title: "漫畫 特別篇", url: "old" },
      { aid: "101", title: "漫畫 特別篇 2", url: "new" },
      { aid: "101", title: "漫畫 特別篇 2（重複）", url: "duplicate" },
      { aid: "102", title: "未關注", url: "other" },
    ],
    watchItems: [
      { id: "general", titlePrefix: "漫畫", comicName: "漫畫" },
      { id: "special", titlePrefix: "漫畫 特別篇", comicName: "漫畫 特別篇" },
    ],
    existingRecords: existing,
    detectedAt,
  });

  assert.deepEqual(result.records[0], {
    aid: "100",
    status: "downloaded",
    title: "漫畫 特別篇",
    sourceUrl: "old",
    downloadPageUrl: undefined,
    zipUrl: null,
  });
  assert.deepEqual(result.added, [
    {
      aid: "101",
      recordKey: "album:101",
      sourceAid: "101",
      downloadAid: "101",
      isCollection: false,
      watchId: "special",
      comicName: "漫畫 特別篇",
      title: "漫畫 特別篇 2",
      sourceUrl: "new",
      downloadPageUrl: "https://www.wnacg.com/download-index-aid-101.html",
      zipUrl: null,
      status: "pending",
      selected: true,
      detectedAt,
      error: null,
    },
  ]);
});

test("合集子章节按父子 recordKey 去重，并允许父 aid 等于基线时发现新增话", () => {
  const watch = {
    id: "collection",
    prefix: "朋友的媽媽 外傳",
    baselineAid: "388288",
    collectionBaselineAid: "213231",
    enabled: true,
  };
  const albums = [
    {
      aid: "213231",
      sourceAid: "388288",
      downloadAid: "213231",
      recordKey: "bundle:388288:213231",
      title: "朋友的媽媽 外傳1-3話",
      isCollection: true,
      zipUrl: "https://dl1.wn01.download/a.zip",
    },
    {
      aid: "300031",
      sourceAid: "388288",
      downloadAid: "300031",
      recordKey: "bundle:388288:300031",
      title: "朋友的媽媽 外傳12-13話",
      isCollection: true,
      zipUrl: "https://dl1.wn01.download/b.zip",
    },
  ];
  const eligible = core.filterAlbumsAfterBaselines(albums, [watch]);
  assert.deepEqual(eligible.map((item) => item.downloadAid), ["300031"]);
  const result = core.createUpdateCandidates({
    albums: eligible,
    watchItems: [watch],
    existingRecords: [{
      aid: "213231",
      recordKey: "bundle:388288:213231",
      status: "downloaded",
    }],
  });
  assert.deepEqual(result.added.map((item) => item.recordKey), [
    "bundle:388288:300031",
  ]);
  assert.equal(result.added[0].zipUrl, "https://dl1.wn01.download/b.zip");
});

test("旧独立话与合集子话合并为同一进度并保留成功文件", () => {
  const old = {
    aid: "388404", recordKey: "album:388404", watchId: "comic",
    comicName: "砲友滿屋", title: "砲友滿屋 18-19話",
    status: "downloaded", selected: false,
    detectedAt: "2026-09-28T17:05:00Z",
    filePath: "砲友滿屋/砲友滿屋 18-19話.zip"
  };
  const bundle = {
    aid: "388404", downloadAid: "388404", sourceAid: "390062",
    recordKey: "bundle:390062:388404", isCollection: true,
    watchId: "comic", comicName: "砲友滿屋",
    title: "砲友滿屋 18-19話", status: "failed", selected: true,
    detectedAt: "2026-09-29T19:47:00Z", error: "ZIP 请求失败（HTTP 503）。",
    zipUrl: "https://dl1.wn01.download/388404.zip"
  };
  const [merged] = core.reconcileEquivalentChapterUpdates([old, bundle]);
  assert.equal(core.reconcileEquivalentChapterUpdates([old, bundle]).length, 1);
  assert.equal(merged.recordKey, bundle.recordKey);
  assert.equal(merged.status, "downloaded");
  assert.equal(merged.selected, false);
  assert.equal(merged.error, null);
  assert.equal(merged.filePath, old.filePath);
  assert.equal(merged.zipUrl, bundle.zipUrl);
  assert.deepEqual(core.reconcileEquivalentChapterUpdates([merged]), [merged],
    "重复加载状态不得再次改变已合并记录");

  const reverse = core.reconcileEquivalentChapterUpdates([
    { ...old, status: "failed", filePath: null, error: "HTTP 503" },
    { ...bundle, status: "downloaded", filePath: "合集/18-19話.zip", error: null }
  ]);
  assert.equal(reverse.length, 1);
  assert.equal(reverse[0].status, "downloaded");
  assert.equal(reverse[0].filePath, "合集/18-19話.zip");

  const watch = { id: "comic", prefix: "砲友滿屋", enabled: true };
  const scanned = core.createUpdateCandidates({
    albums: [{ ...bundle, title: bundle.title }],
    watchItems: [watch],
    existingRecords: [old],
    findLocalArchive: () => ({ relativePath: "砲友滿屋/砲友滿屋 18-19話.zip" })
  });
  assert.equal(scanned.records.length, 2, "旧独立记录必须原样保留");
  assert.equal(scanned.added.length, 0);
  assert.deepEqual(scanned.records[0], old);
  assert.equal(scanned.records[1].status, "downloaded");
  assert.equal(core.reconcileEquivalentChapterUpdates(scanned.records).length, 1);

  const missing = core.createUpdateCandidates({
    albums: [{ ...bundle, title: bundle.title }],
    watchItems: [watch],
    existingRecords: [old],
    findLocalArchive: () => null
  });
  assert.equal(missing.records.length, 2);
  assert.equal(missing.records[0].status, "downloaded", "原始历史状态不得被改写");
  assert.equal(missing.added.length, 1);
  assert.equal(core.reconcileEquivalentChapterUpdates(missing.records)[0].status, "pending",
    "本地文件确实缺失时，应以已核查的新合集记录为准");

  const unrelated = { ...old, watchId: "other", comicName: "另一部漫画" };
  assert.equal(core.reconcileEquivalentChapterUpdates([unrelated, bundle]).length, 2);
  assert.equal(core.reconcileEquivalentChapterUpdates([
    { ...old, comicName: "另一部漫画" }, bundle
  ]).length, 2, "关注项改名后不能仅凭 watchId 合并不同漫画");

  const samePage = core.createUpdateCandidates({
    albums: [{ ...old, status: undefined }, { ...bundle, status: undefined }],
    watchItems: [watch],
    existingRecords: []
  });
  assert.equal(samePage.records.length, 1,
    "旧独立话与合集子话同一轮出现时也只能入队一次");
  assert.equal(samePage.records[0].recordKey, bundle.recordKey);
});

test("同 aid 无修正版可重新入队，旧独立话历史仍保留", () => {
  const watch = { id: "comic", prefix: "作品", baselineAid: "500", enabled: true };
  const replacement = {
    fileName: "作品 33-55話.zip", relativePath: "作品/作品 33-55話.zip",
    size: 5, source: "library"
  };
  const album = {
    aid: "500", recordKey: "bundle:600:500", downloadAid: "500",
    sourceAid: "600", isCollection: true, title: "作品 33-55話 [無修正]"
  };
  const old = {
    aid: "500", recordKey: "album:500", watchId: "comic",
    comicName: "作品", title: "作品 33-55話", status: "downloaded",
    filePath: replacement.relativePath
  };
  const result = core.createUpdateCandidates({
    albums: [album], watchItems: [watch], existingRecords: [old],
    findLocalArchive: () => null,
    findLocalReplacement: () => replacement
  });
  assert.equal(result.records.length, 2);
  assert.deepEqual(result.records[0], old, "原下载记录不可删除或改写");
  assert.equal(result.added[0].status, "pending");
  assert.equal(result.added[0].replacement.relativePath, replacement.relativePath);
  assert.equal(core.reconcileEquivalentChapterUpdates(result.records)[0].status, "pending",
    "旧普通版历史不能把无修正版更新隐藏为已下载");
  const oldBundle = { ...old, recordKey: "bundle:600:500", isCollection: true };
  const newAlbum = { ...album, recordKey: "album:500", isCollection: false,
    zipUrl: "https://dl1.wn01.download/new.zip" };
  const reversed = core.createUpdateCandidates({
    albums: [newAlbum], watchItems: [watch], existingRecords: [oldBundle],
    findLocalArchive: () => null,
    findLocalReplacement: () => replacement
  });
  const [reversedVisible] = core.reconcileEquivalentChapterUpdates(reversed.records);
  assert.equal(reversedVisible.recordKey, "album:500",
    "无修正版出现在独立话时必须选中其自身的下载记录");
  assert.equal(reversedVisible.zipUrl, newAlbum.zipUrl);
  assert.equal(reversedVisible.status, "pending");
  const bothUncensored = core.reconcileEquivalentChapterUpdates([
    { ...newAlbum, comicName: "作品", watchId: "comic", status: "downloaded",
      localCheckedAt: "2026-10-04", localFilePresent: true,
      filePath: "作品/作品 33-55話 [無修正].zip" },
    { ...album, comicName: "作品", watchId: "comic", status: "pending",
      localCheckedAt: "2026-10-04", localFilePresent: false }
  ]);
  assert.equal(bothUncensored[0].status, "downloaded",
    "两条都是无修正版时仍应优先相信已核验的本地 ZIP");
  const existing = core.createUpdateCandidates({
    albums: [{ ...album, recordKey: "album:500" }],
    watchItems: [watch], existingRecords: [old],
    findLocalArchive: () => null,
    findLocalReplacement: () => replacement
  });
  assert.equal(existing.records.length, 1);
  assert.equal(existing.records[0].status, "pending");
  assert.equal(existing.records[0].previousFilePath, replacement.relativePath);
  assert.deepEqual(core.filterAlbumsAfterBaselines(
    [{ aid: "500", title: album.title }], [watch], () => true
  ).map((item) => item.aid), ["500"], "基线 aid 相同时仍应让明确的洗版候选进入队列");
});

test("连载合集以现有全部七话为基线，并按子 aid 集合找新增话", () => {
  const album = { aid: "390059", title: "连载合集" };
  const items = Array.from({ length: 7 }, (_, index) => ({
    downloadAid: String(390101 + index),
    title: `连载合集 ${index + 1}話`,
    isCollection: true
  }));
  const baseline = core.buildBaselineFromDownloadItems(album, items);
  assert.deepEqual(baseline.collectionBaselineChapterIds, items.map((item) => item.downloadAid));
  assert.equal(core.formatBaselineLabel({ ...baseline, baselineAid: baseline.aid }), "已记录 7 話");
  const watch = { id: "serial", prefix: "连载合集", enabled: true,
    baselineAid: baseline.aid, isCollection: true,
    collectionBaselineChapterIds: baseline.collectionBaselineChapterIds };
  const chapters = [
    ...items.map((item) => ({ ...item, aid: item.downloadAid, sourceAid: album.aid, watchId: watch.id })),
    { aid: "390099", downloadAid: "390099", sourceAid: album.aid,
      title: "连载合集 特别篇", isCollection: true, watchId: watch.id }
  ];
  assert.deepEqual(
    core.filterAlbumsAfterBaselines(chapters, [watch]).map((item) => item.downloadAid),
    ["390099"],
    "新子章节即使 aid 小于先前最大 aid，也不能漏检"
  );
  assert.equal(core.shouldInspectCollection({ ...album, title: "连载合集 外传" }, watch), true,
    "卡片漏掉合集标签时仍须复查已知父 aid");
  assert.equal(core.shouldInspectCollection(album, { prefix: album.title }), true,
    "首次关注时应检查与系列名完全相同的卡片");
  assert.equal(core.shouldInspectCollection({ aid: "390061", title: "普通连载 7話" }, watch), false);
});

test("transitionUpdate 强制合法状态流并维护选择/错误状态", () => {
  const pending = { aid: "101", status: "pending", selected: true, error: "旧错误" };
  const downloading = core.transitionUpdate(pending, "downloading");
  assert.deepEqual(downloading, {
    aid: "101",
    status: "downloading",
    selected: false,
    error: null,
  });
  const failed = core.transitionUpdate(downloading, "failed", { error: "网络失败" });
  assert.equal(failed.selected, true);
  assert.equal(failed.error, "网络失败");
  assert.equal(core.transitionUpdate(failed, "downloading").error, null);
  assert.throws(() => core.transitionUpdate(pending, "downloaded"), /不允许/);
  assert.throws(() => core.transitionUpdate(pending, "unknown"), /未知更新状态/);
});

test("extractAid 同时识别相册页和下载页", () => {
  assert.equal(core.extractAid("/photos-index-aid-384585.html"), "384585");
  assert.equal(core.extractAid("https://www.wnacg.com/download-index-aid-42.html?q=1"), "42");
  assert.equal(core.extractAid("/albums-index-cate-20.html"), null);
});

test("标签分页计划从第 1 页开始并严格限制为最多 15 页", () => {
  const current =
    "https://www.wnacg.com/albums-index-page-1-tag-%E4%BA%BA%E5%A6%BB%E7%8D%B5%E4%BA%BA.html";
  const page4 =
    "https://www.wnacg.com/albums-index-page-4-tag-%E4%BA%BA%E5%A6%BB%E7%8D%B5%E4%BA%BA.html";
  assert.deepEqual(core.parseTagListingUrl(current), {
    page: 1,
    tagPath: "%E4%BA%BA%E5%A6%BB%E7%8D%B5%E4%BA%BA",
  });
  const capped = core.buildTagPageScanPlan(current, 15);
  assert.equal(capped.length, 15);
  assert.equal(capped[0].page, 1);
  assert.equal(capped[3].url, page4);
  assert.equal(capped.at(-1).page, 15);
  assert.deepEqual(core.buildTagPageScanPlan("https://evil.test/albums-index-tag-x.html"), []);
  assert.deepEqual(core.buildTagPageScanPlan("https://www.wnacg.com/albums.html"), []);
});

test("基线过滤使用最长前缀，并在页面越过 aid 边界后停止", () => {
  const watches = [
    { id: "general", prefix: "漫画", baselineAid: "105" },
    { id: "special", prefix: "漫画 特别篇", baselineAid: "108" },
  ];
  const albums = [
    { aid: "110", title: "漫画 特别篇 3" },
    { aid: "107", title: "漫画 普通篇" },
    { aid: "104", title: "其他作品" },
  ];

  assert.deepEqual(core.filterAlbumsAfterBaselines(albums, watches), [albums[0], albums[1]]);
  assert.deepEqual([...core.findReachedBaselineIds(albums, watches)], []);
  assert.deepEqual(
    [...core.findReachedBaselineIds([
      ...albums,
      { aid: "105", title: "漫画 5話" },
      { aid: "108", title: "漫画 特别篇 8話" },
    ], watches)].sort(),
    ["general", "special"],
  );
});

test("ZIP 文件头校验接受 PK 并拒绝 HTML", () => {
  assert.equal(core.hasZipSignature(new Uint8Array([0x50, 0x4b, 3, 4])), true);
  assert.equal(core.hasZipSignature(new TextEncoder().encode("<html>")), false);
});

test("系列标签页的全部话数都能进入首次候选队列", () => {
  const watch = { id: "love", prefix: "戀愛版本更新中", enabled: true };
  const albums = [
    ["384357", "23-24話"],
    ["380872", "21-22話"],
    ["377353", "19-20話"],
    ["374681", "17-18話"],
    ["372058", "15-16話"],
    ["369028", "13-14話"],
    ["366212", "11-12話"],
    ["363885", "9-10話"],
    ["361803", "7-8話"],
    ["359705", "1-6話"],
  ].map(([aid, chapter]) => ({
    aid,
    title: `戀愛版本更新中 ${chapter}`,
    url: `https://www.wnacg.com/photos-index-aid-${aid}.html`,
  }));
  const result = core.createUpdateCandidates({ albums, watchItems: [watch] });
  assert.equal(result.added.length, 10);
  assert.deepEqual(result.added.map((item) => item.aid), albums.map((item) => item.aid));
});

test("无修正洗版被忽略后扫描不复活，已有待处理项保留原勾选状态", () => {
  const watch = { id: "w-unc", prefix: "作品", enabled: true };
  const replacement = {
    fileName: "作品 33-55話.zip",
    relativePath: "作品/作品 33-55話.zip",
    size: 100,
    source: "library",
  };
  const ignored = {
    aid: "500",
    recordKey: "album:500",
    watchId: "w-unc",
    comicName: "作品",
    title: "作品 33-55話 [無修正]",
    status: core.UPDATE_STATUS.IGNORED,
    selected: false,
    ignoredAt: "2026-10-05T00:00:00.000Z",
  };
  const uncheckedPending = {
    aid: "501",
    recordKey: "album:501",
    watchId: "w-unc",
    comicName: "作品",
    title: "作品 34-35話 [無修正]",
    status: core.UPDATE_STATUS.PENDING,
    selected: false,
  };
  const res = core.createUpdateCandidates({
    albums: [
      { aid: "500", title: "作品 33-55話 [無修正]", url: "https://www.wnacg.com/photos-index-aid-500.html" },
      { aid: "501", title: "作品 34-35話 [無修正]", url: "https://www.wnacg.com/photos-index-aid-501.html" },
    ],
    watchItems: [watch],
    existingRecords: [ignored, uncheckedPending],
    findLocalArchive: () => null,
    findLocalReplacement: () => replacement,
  });
  assert.equal(res.records[0].status, core.UPDATE_STATUS.IGNORED);
  assert.equal(res.records[0].selected, false);
  assert.equal(res.records[1].status, core.UPDATE_STATUS.PENDING);
  assert.equal(res.records[1].selected, false, "已有待处理项应保留用户取消勾选的状态");
});

test("isSameVersionEquivalentUpdate 按同漫画同版本归组，不混同普通版与无修正版", () => {
  const albumNormal = {
    aid: "388404",
    recordKey: "album:388404",
    comicName: "砲友滿屋",
    title: "砲友滿屋 18-19話",
  };
  const bundleNormal = {
    aid: "388404",
    downloadAid: "388404",
    sourceAid: "390062",
    recordKey: "bundle:390062:388404",
    comicName: "砲友滿屋",
    title: "砲友滿屋 18-19話",
  };
  const bundleUncensored = {
    ...bundleNormal,
    title: "砲友滿屋 18-19話 [無修正]",
  };
  assert.equal(core.isSameVersionEquivalentUpdate(albumNormal, bundleNormal), true);
  assert.equal(core.isSameVersionEquivalentUpdate(albumNormal, bundleUncensored), false);
});

test("findReachedBaselineIds 对 global 基线不按标题过滤，越过 aid 即到达边界", () => {
  const watch = {
    id: "rare-comic",
    prefix: "稀有漫画",
    enabled: true,
    baselineAid: "384588",
    baselineKind: "global",
    baselineTitle: "為民服務App 25-26話",
  };
  const page1 = [
    { aid: "385000", title: "稀有漫画 1話" },
    { aid: "384588", title: "為民服務App 25-26話" },
    { aid: "384500", title: "其他漫画 10話" },
  ];
  assert.deepEqual([...core.findReachedBaselineIds(page1, [watch])], ["rare-comic"]);
  assert.deepEqual(
    [...core.findReachedBaselineIds([{ aid: "385000", title: "稀有漫画 1話" }], [watch])],
    [],
  );
});

test("resolveDownloadItemsManifest 在已知合集缺少 #ch-wrap 时回退章节接口并校验完整性", async () => {
  const visited = [];
  const fetchText = async (url) => {
    visited.push(url);
    if (url.includes("download-index")) {
      return '<title>动态合集</title><a class="ads" href="https://dl1.wn01.download/parent.zip">dl</a>';
    }
    if (url.includes("page=1")) {
      return JSON.stringify({
        code: 0,
        sid: "900",
        total: 2,
        limit: 1,
        page: 1,
        list: [{ id: "901", name: "动态合集 1話", dl2: "https://dl1.wn01.download/901.zip" }],
      });
    }
    return JSON.stringify({
      code: 0,
      sid: "900",
      total: 2,
      limit: 1,
      page: 2,
      list: [{ id: "902", name: "动态合集 2話", dl2: "https://dl1.wn01.download/902.zip" }],
    });
  };
  const manifest = await core.resolveDownloadItemsManifest({
    aid: "900",
    title: "动态合集",
    isCollection: true,
    fetchText,
  });
  assert.equal(manifest.isCollection, true);
  assert.deepEqual(manifest.items.map((item) => item.recordKey), ["bundle:900:901", "bundle:900:902"]);
  assert.equal(visited.length, 3);
});

test("仅含“第N話”的合集子话标题不会被清空抛错", () => {
  const html = `<div id="ch-wrap" data-sid="950" data-total="1" data-limit="30">
    <div class="ch-row">
      <a class="ch-info" href="/download-index-aid-951.html?s=950"><span class="ch-name">第1話</span></a>
      <a class="ch-dl2" href="https://dl1.wn01.download/951.zip">下载</a>
    </div>
  </div>`;
  const fromHtml = core.parseDownloadItemsText(html);
  assert.equal(fromHtml.items[0].title, "第1話");

  const fromApi = core.parseCollectionChapterPage({
    code: 0,
    sid: "950",
    total: 1,
    page: 1,
    limit: 30,
    list: [{ id: "952", name: "第2話", dl2: "https://dl1.wn01.download/952.zip" }],
  }, { sourceAid: "950" });
  assert.equal(fromApi.items[0].title, "第2話");
});

test("reconcileEquivalentChapterUpdates 使用 Map 分桶后与复杂归并规则保持严格等价", () => {
  const records = [
    { aid: "1", recordKey: "album:1", watchId: "w1", comicName: "", title: "无名漫画 1話", status: "downloaded" },
    { aid: "1", downloadAid: "1", sourceAid: "90", recordKey: "bundle:90:1", watchId: "w1", comicName: "", title: "无名漫画 1話", status: "pending", selected: true },
    { aid: "2", downloadAid: "2", sourceAid: "91", recordKey: "bundle:91:2", comicName: "双合集", title: "双合集 2話", status: "pending", selected: true },
    { aid: "2", downloadAid: "2", sourceAid: "92", recordKey: "bundle:92:2", comicName: "双合集", title: "双合集 2話", status: "failed", selected: true },
    { aid: "2", recordKey: "album:2", comicName: "双合集", title: "双合集 2話", status: "downloaded" },
  ];
  const merged = core.reconcileEquivalentChapterUpdates(records);
  assert.equal(merged.length, 3, "缺 comicName 同 watchId 应归并，双合集各自独立但首个合集与 album 归并");
  assert.equal(merged[0].recordKey, "bundle:90:1");
  assert.equal(merged[0].status, "downloaded");
  assert.equal(merged[1].recordKey, "bundle:91:2");
  assert.equal(merged[1].status, "downloaded");
  assert.equal(merged[2].recordKey, "bundle:92:2");
});

test("parseServer1ConfigText 与 parseDownloadItemsText 安全解析单话 CONFIG（含转义、单双引号与花括号）", () => {
  const html = `<!doctype html><html><head><title>測試漫畫 1話.zip 下載 - 紳士漫畫</title></head><body>
    <a class="ads" href="//dl1.wn01.download/down/418875/test.zip?n=1">備用下載</a>
    <script>
      const CONFIG = {
        /* 注释里的 } 不应截断 */
        WORKER_API: "https:\\/\\/d1.wcdn.date\\/api\\/generate-link",
        'FILE_KEY': 'down\\/2026\\/abc_123.zip',
        "FILE_NAME": "測試 \\"引號\\" '單引號' {花括號} \\u4e2d\\u6587.zip",
        EXTRA: { nested: 1 }
      };
    </script>
  </body></html>`;

  const parsedConfig = core.parseServer1ConfigText(html);
  assert.deepEqual(parsedConfig, {
    server1WorkerApi: "https://d1.wcdn.date/api/generate-link",
    server1FileKey: "down/2026/abc_123.zip",
    server1FileName: "測試 \"引號\" '單引號' {花括號} 中文.zip",
  });

  const manifest = core.parseDownloadItemsText(html, {
    sourceAid: "418875",
    pageUrl: "https://www.wnacg.com/download-index-aid-418875.html",
  });
  assert.equal(manifest.items[0].zipUrl, "https://dl1.wn01.download/down/418875/test.zip?n=1");
  assert.equal(manifest.items[0].server1WorkerApi, "https://d1.wcdn.date/api/generate-link");
  assert.equal(manifest.items[0].server1FileKey, "down/2026/abc_123.zip");
  assert.equal(manifest.items[0].server1FileName, "測試 \"引號\" '單引號' {花括號} 中文.zip");

  // 畸形 CONFIG 不应抛错，仍可安全回退 Server 2
  const brokenHtml = `<a class="ads" href="https://dl1.wn01.download/down/1/a.zip">dl</a><script>const CONFIG = { FILE_KEY: "unterminated</script>`;
  const brokenManifest = core.parseDownloadItemsText(brokenHtml, { sourceAid: "1" });
  assert.equal(brokenManifest.items[0].zipUrl, "https://dl1.wn01.download/down/1/a.zip");
  assert.equal(brokenManifest.items[0].server1FileKey, null);
  assert.equal(brokenManifest.items[0].server1WorkerApi, null);
});

test("resolveDownloadItemsManifest 将合集页 WORKER_API 传递给章节分页解析", async () => {
  const manifest = await core.resolveDownloadItemsManifest({
    aid: "980",
    title: "跨页合集",
    isCollection: true,
    fetchText: async (url) => {
      if (url.includes("download-index")) {
        return `<div id="ch-wrap" data-sid="980" data-total="2" data-limit="1">
          <div class="ch-row" data-key="down/980/1.zip">
            <a class="ch-info" href="/download-index-aid-981.html?s=980"><span class="ch-name">跨页合集 1話</span></a>
            <a class="ch-dl2" href="https://dl1.wn01.download/981.zip">dl2</a>
          </div>
        </div><script>const WORKER_API = 'https://d2.wcdn.date/api/generate-link';</script>`;
      }
      return JSON.stringify({
        code: 0,
        sid: "980",
        total: 2,
        limit: 1,
        page: 2,
        list: [{ id: "982", name: "第2話 跨页合集 2話", key: "down/980/2.zip", dl2: "https://dl1.wn01.download/982.zip" }],
      });
    },
  });
  assert.equal(manifest.items.length, 2);
  assert.equal(manifest.items[0].server1WorkerApi, "https://d2.wcdn.date/api/generate-link");
  assert.equal(manifest.items[0].server1FileKey, "down/980/1.zip");
  assert.equal(manifest.items[1].server1WorkerApi, "https://d2.wcdn.date/api/generate-link");
  assert.equal(manifest.items[1].server1FileKey, "down/980/2.zip");
  assert.equal(manifest.items[1].server1FileName, "跨页合集 2話.zip");
});
