const WNACG_ORIGIN = "https://www.wnacg.com";
const DEFAULT_DOWNLOAD_HOST = "wn01.download";

export const UPDATE_STATUS = Object.freeze({
  PENDING: "pending",
  DOWNLOADING: "downloading",
  DOWNLOADED: "downloaded",
  IGNORED: "ignored",
  FAILED: "failed",
});

const STATUS_TRANSITIONS = Object.freeze({
  [UPDATE_STATUS.PENDING]: new Set([
    UPDATE_STATUS.DOWNLOADING,
    UPDATE_STATUS.IGNORED,
  ]),
  [UPDATE_STATUS.DOWNLOADING]: new Set([
    UPDATE_STATUS.PENDING,
    UPDATE_STATUS.DOWNLOADED,
    UPDATE_STATUS.FAILED,
  ]),
  [UPDATE_STATUS.FAILED]: new Set([
    UPDATE_STATUS.DOWNLOADING,
    UPDATE_STATUS.IGNORED,
  ]),
  [UPDATE_STATUS.DOWNLOADED]: new Set(),
  [UPDATE_STATUS.IGNORED]: new Set(),
});

export class WnacgParseError extends Error {
  constructor(message) {
    super(message);
    this.name = "WnacgParseError";
  }
}

export function normalizeTitle(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("zh-Hans-CN");
}

const UNCENSORED_MARKER_PATTERN = /\[\s*[无無]修正(?:版)?\s*\]|(?<=^|\s|話|话)[无無]修正(?:版)?(?=\s|$)/gu;

export function parseUncensoredVersion(title, comicName = "") {
  const normalized = normalizeTitle(title);
  const prefix = normalizeTitle(comicName);
  const chapterText = prefix && normalized.startsWith(prefix)
    ? normalized.slice(prefix.length).trim() : normalized;
  return {
    uncensored: Boolean(chapterText.match(UNCENSORED_MARKER_PATTERN)),
    text: chapterText.replace(UNCENSORED_MARKER_PATTERN, " ").replace(/\s+/gu, " ").trim()
  };
}

const TITLE_TAG_PATTERN = /(\[中国翻訳\]|\[DL版\]|\[無修正\])/gu;

export function splitTitleTags(value) {
  return String(value ?? "")
    .split(TITLE_TAG_PATTERN)
    .filter(Boolean)
    .map((text) => ({
      text,
      kind:
        text === "[中国翻訳]"
          ? "translation"
          : text === "[DL版]"
            ? "dl"
            : text === "[無修正]"
              ? "uncensored"
              : null
    }));
}

function watchPrefix(watchItem) {
  return (
    watchItem?.normalizedPrefix ||
    watchItem?.titlePrefix ||
    watchItem?.prefix ||
    watchItem?.name ||
    watchItem?.title ||
    ""
  );
}

export function findLongestPrefixMatch(title, watchItems = []) {
  const normalizedTitle = normalizeTitle(title);
  let bestMatch = null;
  let bestLength = -1;

  for (const watchItem of watchItems) {
    if (!watchItem || watchItem.enabled === false) continue;

    const normalizedPrefix = normalizeTitle(watchPrefix(watchItem));
    if (
      normalizedPrefix &&
      normalizedTitle.startsWith(normalizedPrefix) &&
      normalizedPrefix.length > bestLength
    ) {
      bestMatch = watchItem;
      bestLength = normalizedPrefix.length;
    }
  }

  return bestMatch;
}

export function extractAid(value) {
  const match = String(value ?? "").match(
    /(?:photos|download)-index-aid-(\d+)\.html(?:[?#]|$)/i,
  );
  return match ? match[1] : null;
}

export function parseTagListingUrl(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "www.wnacg.com") return null;

  const match = url.pathname.match(
    /^\/albums-index-(?:page-(\d+)-)?tag-(.+)\.html$/i,
  );
  if (!match) return null;
  const page = Number(match[1] || 1);
  if (!Number.isSafeInteger(page) || page < 1) return null;
  return { page, tagPath: match[2] };
}

export function buildTagPageScanPlan(
  currentUrl,
  maxPages = 15,
) {
  const current = parseTagListingUrl(currentUrl);
  const cap = Math.floor(Number(maxPages));
  if (!current || !Number.isSafeInteger(cap) || cap < 1) return [];

  return Array.from({ length: cap }, (_, index) => {
    const page = index + 1;
    return {
      page,
      url: `${WNACG_ORIGIN}/albums-index-page-${page}-tag-${current.tagPath}.html`,
    };
  });
}

function documentFromHtml(html, parserCtor) {
  const Parser = parserCtor ?? globalThis.DOMParser;
  if (typeof Parser !== "function") {
    throw new WnacgParseError(
      "当前环境不支持 DOMParser；在 Node 中请注入兼容的 parserCtor。",
    );
  }

  const document = new Parser().parseFromString(String(html ?? ""), "text/html");
  if (!document || typeof document.querySelectorAll !== "function") {
    throw new WnacgParseError("HTML 解析器未返回有效文档。");
  }
  return document;
}

function absoluteUrl(href, baseUrl) {
  try {
    return new URL(href, baseUrl).href;
  } catch {
    return null;
  }
}

export function parseAlbumListHtml(
  html,
  { parserCtor, baseUrl = WNACG_ORIGIN } = {},
) {
  const document = documentFromHtml(html, parserCtor);
  const itemNodes = [...document.querySelectorAll(".gallary_item")];
  if (itemNodes.length === 0) {
    throw new WnacgParseError("栏目页面中未找到 .gallary_item，页面结构可能已变化。");
  }

  const albums = [];
  const seenAids = new Set();
  for (const item of itemNodes) {
    const link =
      item.querySelector('.title a[href*="photos-index-aid-"]') ||
      item.querySelector('a[href*="photos-index-aid-"]');
    if (!link) continue;

    const href = link.getAttribute("href") || "";
    const aid = extractAid(href);
    const title = String(
      link.getAttribute("title") || link.textContent || "",
    ).trim();
    const url = absoluteUrl(href, baseUrl);
    if (!aid || !title || !url || seenAids.has(aid)) continue;

    const isCollection = [...item.querySelectorAll(".sr_ctag")]
      .some((node) => String(node.textContent || "").trim() === "合集");

    seenAids.add(aid);
    albums.push({ aid, title, url, isCollection });
  }

  if (albums.length === 0) {
    throw new WnacgParseError("栏目页面包含条目，但未解析出有效漫画链接。");
  }
  return albums;
}

export function isAllowedDownloadUrl(
  value,
  { allowedHost = DEFAULT_DOWNLOAD_HOST } = {},
) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    return false;
  }

  const hostname = url.hostname.toLowerCase();
  const expectedHost = String(allowedHost).toLowerCase();
  if (!expectedHost) return false;
  const hostAllowed =
    hostname === expectedHost || hostname.endsWith(`.${expectedHost}`);
  return (
    url.protocol === "https:" &&
    hostAllowed &&
    url.pathname.toLowerCase().endsWith(".zip")
  );
}

function decodeHtmlAttribute(value) {
  const named = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
  return String(value ?? "").replace(
    /&(?:#(\d+)|#x([\da-f]+)|(amp|quot|apos|lt|gt));/gi,
    (entity, decimal, hexadecimal, name) => {
      if (decimal) return String.fromCodePoint(Number(decimal));
      if (hexadecimal) return String.fromCodePoint(Number.parseInt(hexadecimal, 16));
      return named[name.toLowerCase()] ?? entity;
    },
  );
}

function quotedAttribute(tag, name) {
  const match = String(tag).match(
    new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"),
  );
  return match ? decodeHtmlAttribute(match[1] ?? match[2] ?? "") : null;
}

export function parseDownloadPageText(
  html,
  {
    baseUrl = WNACG_ORIGIN,
    allowedHost = DEFAULT_DOWNLOAD_HOST,
  } = {},
) {
  let linkCount = 0;
  for (const match of String(html ?? "").matchAll(/<a\b[^>]*>/gi)) {
    const tag = match[0];
    const className = quotedAttribute(tag, "class");
    if (!className?.split(/\s+/u).includes("ads")) continue;
    linkCount += 1;
    const href = quotedAttribute(tag, "href");
    const resolved = href ? absoluteUrl(href, baseUrl) : null;
    if (resolved && isAllowedDownloadUrl(resolved, { allowedHost })) {
      return resolved;
    }
  }

  throw new WnacgParseError(
    linkCount === 0
      ? "下载页面中未找到备用下载链接。"
      : "下载页面未包含受信任的 HTTPS ZIP 链接。",
  );
}

export function parseDownloadTitleText(html) {
  const match = String(html ?? "").match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const title = decodeHtmlAttribute(match[1].replace(/<[^>]*>/gu, ""))
    .replace(/\.zip\s+下載(?:\s*-\s*.*)?$/u, "")
    .trim();
  return title || null;
}

export function parseDownloadPageHtml(
  html,
  {
    parserCtor,
    baseUrl = WNACG_ORIGIN,
    allowedHost = DEFAULT_DOWNLOAD_HOST,
  } = {},
) {
  const document = documentFromHtml(html, parserCtor);
  const links = [...document.querySelectorAll("a.ads[href]")];

  for (const link of links) {
    const resolved = absoluteUrl(link.getAttribute("href") || "", baseUrl);
    if (resolved && isAllowedDownloadUrl(resolved, { allowedHost })) {
      return resolved;
    }
  }

  throw new WnacgParseError(
    links.length === 0
      ? "下载页面中未找到备用下载链接。"
      : "下载页面未包含受信任的 HTTPS ZIP 链接。",
  );
}

function textFromHtml(value) {
  return decodeHtmlAttribute(String(value ?? "").replace(/<[^>]*>/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
}

function classNamesFromTag(tag) {
  return (quotedAttribute(tag, "class") || "").split(/\s+/u).filter(Boolean);
}

function firstTagWithClass(html, tagName, className) {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>`, "gi");
  for (const match of String(html ?? "").matchAll(pattern)) {
    if (classNamesFromTag(match[0]).includes(className)) return match[0];
  }
  return null;
}

function firstElementTextWithClass(html, tagName, className) {
  const pattern = new RegExp(
    `<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`,
    "gi",
  );
  for (const match of String(html ?? "").matchAll(pattern)) {
    const tag = `<${tagName}${match[1]}>`;
    if (classNamesFromTag(tag).includes(className)) return textFromHtml(match[2]);
  }
  return null;
}

function collectionRowFragments(html) {
  const source = String(html ?? "");
  const starts = [];
  for (const match of source.matchAll(/<div\b[^>]*>/gi)) {
    if (classNamesFromTag(match[0]).includes("ch-row")) starts.push(match.index);
  }
  return starts.map((start, index) =>
    source.slice(start, starts[index + 1] ?? source.length),
  );
}

function buildDownloadItem({ sourceAid, downloadAid, title, downloadPageUrl, zipUrl, isCollection }) {
  const source = String(sourceAid ?? "").trim();
  const download = String(downloadAid ?? "").trim();
  if (!source || !download) {
    throw new WnacgParseError("下载项目缺少有效 aid。");
  }
  return {
    recordKey: isCollection
      ? `bundle:${source}:${download}`
      : `album:${download}`,
    aid: download,
    sourceAid: source,
    downloadAid: download,
    title: String(title ?? "").trim(),
    downloadPageUrl,
    zipUrl,
    isCollection: Boolean(isCollection),
  };
}

/**
 * 剥离合集接口常见的“第N話 ”前缀；若整段标题本身就是“第N話”则保留原文避免清空报错。
 */
function stripLeadingEpisodePrefix(value) {
  const trimmed = String(value ?? "").trim();
  const stripped = trimmed.replace(/^第\s*\d+\s*話\s*/u, "").trim();
  return stripped || trimmed;
}

function parseCollectionRow(row, options) {
  const { sourceAid, baseUrl, allowedHost } = options;
  const infoTag = firstTagWithClass(row, "a", "ch-info");
  const downloadTag = firstTagWithClass(row, "a", "ch-dl2");
  const infoHref = infoTag ? quotedAttribute(infoTag, "href") : null;
  const downloadAid = extractAid(infoHref);
  const downloadPageUrl = infoHref ? absoluteUrl(infoHref, baseUrl) : null;
  const rawTitle =
    firstElementTextWithClass(row, "span", "ch-name") ||
    textFromHtml(infoTag ? quotedAttribute(infoTag, "title") : "");
  const title = stripLeadingEpisodePrefix(rawTitle);
  const href = downloadTag ? quotedAttribute(downloadTag, "href") : null;
  const zipUrl = href ? absoluteUrl(href, baseUrl) : null;

  let childPage;
  try {
    childPage = new URL(downloadPageUrl);
  } catch {
    childPage = null;
  }
  if (
    !downloadAid ||
    !downloadPageUrl ||
    !title ||
    childPage?.origin !== WNACG_ORIGIN ||
    childPage.searchParams.get("s") !== String(sourceAid)
  ) {
    throw new WnacgParseError("合集章节缺少有效的 aid、标题或下载页链接。");
  }
  if (!zipUrl || !isAllowedDownloadUrl(zipUrl, { allowedHost })) {
    throw new WnacgParseError(`合集章节 ${downloadAid} 未包含受信任的 HTTPS ZIP 链接。`);
  }
  return buildDownloadItem({
    sourceAid,
    downloadAid,
    title,
    downloadPageUrl,
    zipUrl,
    isCollection: true,
  });
}

/**
 * 将普通下载页和合集下载页统一解析为下载清单。
 * 普通页仍使用原有 a.ads 规则；只有 #ch-wrap/.ch-row 会进入合集分支。
 */
export function parseDownloadItemsText(
  html,
  {
    sourceAid,
    sourceTitle = "",
    pageUrl,
    baseUrl = WNACG_ORIGIN,
    allowedHost = DEFAULT_DOWNLOAD_HOST,
  } = {},
) {
  const source = String(html ?? "");
  const wrapTag = [...source.matchAll(/<div\b[^>]*>/gi)]
    .map((match) => match[0])
    .find((tag) => quotedAttribute(tag, "id") === "ch-wrap");

  if (wrapTag) {
    const declaredSeriesId = String(quotedAttribute(wrapTag, "data-sid") || "").trim();
    const requestedSeriesId = String(sourceAid || "").trim();
    if (requestedSeriesId && declaredSeriesId && requestedSeriesId !== declaredSeriesId) {
      throw new WnacgParseError("合集下载页的父 aid 与请求不一致。");
    }
    const seriesId = requestedSeriesId || declaredSeriesId;
    if (!seriesId) throw new WnacgParseError("合集下载页缺少 data-sid。");
    const rows = collectionRowFragments(source);
    const items = rows.map((row) =>
      parseCollectionRow(row, { sourceAid: seriesId, baseUrl, allowedHost }),
    );
    const uniqueItems = [];
    const seen = new Set();
    for (const item of items) {
      if (seen.has(item.recordKey)) continue;
      seen.add(item.recordKey);
      uniqueItems.push(item);
    }
    const total = Number(quotedAttribute(wrapTag, "data-total")) || uniqueItems.length;
    if (uniqueItems.length > total) {
      throw new WnacgParseError("合集下载页的章节总数与列表不一致。");
    }
    return {
      kind: "collection",
      isCollection: true,
      sourceAid: seriesId,
      seriesId,
      total,
      limit: Number(quotedAttribute(wrapTag, "data-limit")) || 30,
      page: 1,
      items: uniqueItems,
    };
  }

  const aid = String(sourceAid || extractAid(pageUrl) || "").trim();
  if (!aid) throw new WnacgParseError("普通下载页缺少有效 aid。");
  const zipUrl = parseDownloadPageText(source, { baseUrl, allowedHost });
  const title = String(sourceTitle || parseDownloadTitleText(source) || `aid-${aid}`).trim();
  const downloadPageUrl = pageUrl
    ? absoluteUrl(pageUrl, baseUrl)
    : `${WNACG_ORIGIN}/download-index-aid-${aid}.html`;
  return {
    kind: "single",
    isCollection: false,
    sourceAid: aid,
    seriesId: null,
    total: 1,
    limit: 1,
    page: 1,
    items: [buildDownloadItem({
      sourceAid: aid,
      downloadAid: aid,
      title,
      downloadPageUrl,
      zipUrl,
      isCollection: false,
    })],
  };
}

/** 解析合集章节分页接口的 JSON 响应。 */
export function parseCollectionChapterPage(
  payload,
  {
    sourceAid,
    baseUrl = WNACG_ORIGIN,
    allowedHost = DEFAULT_DOWNLOAD_HOST,
  } = {},
) {
  let data = payload;
  if (typeof payload === "string") {
    try {
      data = JSON.parse(payload);
    } catch {
      throw new WnacgParseError("合集章节分页响应不是有效 JSON。");
    }
  }
  if (!data || typeof data !== "object" || data.code !== 0 || !Array.isArray(data.list)) {
    throw new WnacgParseError("合集章节分页响应格式无效。");
  }
  const seriesId = String(sourceAid ?? data.sid ?? "").trim();
  if (!seriesId) throw new WnacgParseError("合集章节分页响应缺少父 aid。");
  if (sourceAid && data.sid && String(sourceAid) !== String(data.sid)) {
    throw new WnacgParseError("合集章节分页响应的父 aid 与请求不一致。");
  }

  const items = data.list.map((entry) => {
    const downloadAid = String(entry?.id ?? entry?.aid ?? "").trim();
    const title = stripLeadingEpisodePrefix(entry?.name);
    const zipUrl = absoluteUrl(decodeHtmlAttribute(entry?.dl2 || ""), baseUrl);
    if (!downloadAid || !title) {
      throw new WnacgParseError("合集章节分页项目缺少有效的 aid 或标题。");
    }
    if (!zipUrl || !isAllowedDownloadUrl(zipUrl, { allowedHost })) {
      throw new WnacgParseError(`合集章节 ${downloadAid} 未包含受信任的 HTTPS ZIP 链接。`);
    }
    return buildDownloadItem({
      sourceAid: seriesId,
      downloadAid,
      title,
      downloadPageUrl: `${WNACG_ORIGIN}/download-index-aid-${downloadAid}.html?s=${seriesId}`,
      zipUrl,
      isCollection: true,
    });
  });

  return {
    kind: "collection",
    isCollection: true,
    sourceAid: seriesId,
    seriesId,
    total: Number(data.total) || items.length,
    limit: Number(data.limit) || 30,
    page: Number(data.page) || 1,
    items,
  };
}

/** 构造合集子章节分页接口 URL。 */
export function collectionChapterPageUrl(sourceAid, page) {
  const url = new URL(`${WNACG_ORIGIN}/`);
  url.search = new URLSearchParams({
    ctl: "download",
    act: "chapters",
    sid: String(sourceAid),
    page: String(page),
  });
  return url.href;
}

/**
 * 统一的下载页与合集章节清单解析器（供侧栏与后台共享，由调用方注入 fetchText）。
 * - 已知合集在下载页缺少 #ch-wrap 容器时，回退到 act=chapters 章节接口，防止误下父 aid 单 ZIP；
 * - 超过首屏或首屏行数不全时自动按分页补齐，并强制校验清单数量完整性。
 */
export async function resolveDownloadItemsManifest({
  aid,
  sourceAid,
  title = "",
  downloadPageUrl,
  isCollection = false,
  fetchText,
  baseUrl,
  allowedHost = DEFAULT_DOWNLOAD_HOST,
} = {}) {
  const resolvedAid = String(sourceAid || aid || "").trim();
  if (!resolvedAid) {
    throw new WnacgParseError("下载项目缺少有效 aid。");
  }
  if (typeof fetchText !== "function") {
    throw new TypeError("resolveDownloadItemsManifest 需要提供 fetchText 函数。");
  }
  const pageUrl =
    downloadPageUrl || `${WNACG_ORIGIN}/download-index-aid-${resolvedAid}.html`;
  const resolvedBaseUrl = baseUrl || pageUrl;
  const html = await fetchText(pageUrl);
  const officialTitle = parseDownloadTitleText(html) || String(title || "").trim();

  let manifest;
  try {
    manifest = parseDownloadItemsText(html, {
      sourceAid: resolvedAid,
      sourceTitle: title,
      pageUrl,
      baseUrl: resolvedBaseUrl,
      allowedHost,
    });
  } catch (error) {
    // 卡片或关注项已明确标为合集时，下载页缺容器/备用链接的解析错误应交给章节接口回退处理。
    if (!isCollection || !(error instanceof WnacgParseError)) throw error;
  }

  let items = manifest ? [...manifest.items] : [];
  let firstApiPage =
    manifest?.isCollection && items.length < Math.min(manifest.total, manifest.limit)
      ? 1
      : 2;

  if (isCollection && !manifest?.isCollection) {
    // 卡片明确标为合集时，不能因下载页缺少 #ch-wrap 而退化为父 aid 的单个 ZIP。
    manifest = parseCollectionChapterPage(
      await fetchText(collectionChapterPageUrl(resolvedAid, 1)),
      { sourceAid: resolvedAid, baseUrl: WNACG_ORIGIN, allowedHost },
    );
    items = [...manifest.items];
    firstApiPage = 2;
  }

  if (manifest.isCollection) {
    const pageCount = Math.ceil(manifest.total / Math.max(1, manifest.limit));
    for (let page = firstApiPage; page <= pageCount; page += 1) {
      const result = parseCollectionChapterPage(
        await fetchText(collectionChapterPageUrl(manifest.sourceAid, page)),
        { sourceAid: manifest.sourceAid, baseUrl: WNACG_ORIGIN, allowedHost },
      );
      items.push(...result.items);
    }
  }

  const uniqueItems = [];
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.recordKey)) continue;
    seen.add(item.recordKey);
    uniqueItems.push(item);
  }
  if (uniqueItems.length === 0) {
    throw new WnacgParseError("下载页没有可下载的章节。");
  }
  if (manifest.isCollection && uniqueItems.length < manifest.total) {
    throw new WnacgParseError(
      `合集章节清单不完整：页面标注 ${manifest.total} 话，仅解析到 ${uniqueItems.length} 话。`,
    );
  }
  return {
    ...manifest,
    officialTitle,
    total: Math.max(manifest.total, uniqueItems.length),
    items: uniqueItems,
  };
}

export function sanitizeFileName(value, fallback = "untitled") {
  const clean = (input) => String(input ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, "")
    .replace(/[\\/:*?"<>|]/gu, "_")
    .replace(/\s+/gu, " ")
    .replace(/[. ]+$/u, "")
    .trim();
  const sanitized = clean(value);
  const safeFallback = clean(fallback) || "untitled";
  return sanitized || safeFallback;
}

export function truncateUtf8(value, maxBytes = 180) {
  const limit = Math.max(1, Math.floor(Number(maxBytes) || 0));
  const encoder = new TextEncoder();
  let result = "";
  let length = 0;
  for (const character of String(value ?? "")) {
    const size = encoder.encode(character).byteLength;
    if (length + size > limit) break;
    result += character;
    length += size;
  }
  return result.replace(/[. ]+$/u, "").trim();
}

const CHAPTER_SUFFIX_PATTERN = /(?:^|\s)((?:全\s*)?(?:第\s*)?\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?\s*(?:話|话|回|章|卷|巻)|(?:ch(?:apter)?|ep(?:isode)?)\.?\s*\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?)(?:\s*[\[(（]?(?:完|完結|完结)[\])）]?)?$/iu;
const CHAPTER_REMAINDER_PATTERN = /^((?:(?:全\s*)?(?:第\s*)?\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?\s*(?:話|话|回|章|卷|巻)?|(?:ch(?:apter)?|ep(?:isode)?)\.?\s*\d+(?:\.\d+)?(?:\s*[-–—~至]\s*\d+(?:\.\d+)?)?|(?:番外篇|外傳|外传|特別篇|特别篇|序章|終章|终章|後記|后记)(?:\s*\d+)?))(?:\s*[\[(（]?(?:完|完結|完结)[\])）]?)?$/iu;
const BARE_CHAPTER_SUFFIX_PATTERN = /\s+(?:第\s*)?\d+(?:\.\d+)?\s*[-–—~至]\s*\d+(?:\.\d+)?\s*$/u;

function compactChapterLabel(value) {
  return value
    .replace(/\s*([-–—~至])\s*/gu, "$1")
    .replace(/^(全|第)\s+/u, "$1")
    .replace(/\s+(?=[話话回章卷巻]$)/u, "")
    .trim();
}

export function extractChapterLabel(title, { seriesPrefix = "" } = {}) {
  const value = String(title ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const prefix = String(seriesPrefix ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();

  if (prefix && value.startsWith(prefix)) {
    let remainder = value.slice(prefix.length).replace(/^[\s\-/_:：#]+/u, "").trim();
    const wrapped = remainder.match(/^[\[(（](.*)[\])）]$/u);
    if (wrapped) remainder = wrapped[1].trim();
    const remainderMatch = remainder.match(CHAPTER_REMAINDER_PATTERN);
    if (remainderMatch) return compactChapterLabel(remainderMatch[1]);
  }

  const match = value.match(CHAPTER_SUFFIX_PATTERN);
  return match ? compactChapterLabel(match[1]) : null;
}

export function buildBaselineFromDownloadItems(album, items = []) {
  if (!items[0]?.isCollection) {
    return { aid: album.aid, title: album.title, kind: "series" };
  }
  const chapterIds = [...new Set(items.map((item) => String(item.downloadAid)))];
  const newest = [...items].sort(
    (left, right) => Number(right.downloadAid) - Number(left.downloadAid)
  )[0];
  return {
    aid: album.aid,
    title: newest.title,
    kind: "series",
    isCollection: true,
    collectionBaselineAid: newest.downloadAid,
    collectionBaselineChapterIds: chapterIds
  };
}

export function formatBaselineLabel(watch = {}) {
  const aid = String(watch.baselineAid ?? "").trim() || "未知";
  if (watch.baselineKind === "global") return `aid ${aid}`;
  if (watch.isCollection && Array.isArray(watch.collectionBaselineChapterIds)) {
    return `已记录 ${watch.collectionBaselineChapterIds.length} 話`;
  }
  return extractChapterLabel(watch.baselineTitle, {
    seriesPrefix: watch.prefix || watch.titlePrefix || ""
  }) || `aid ${aid}`;
}

export function deriveComicName(title) {
  const value = String(title ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const withoutTags = value.replace(/(?:\s*\[[^\]\r\n]{1,80}\])+\s*$/gu, "").trim();
  const withoutChapter = withoutTags
    .replace(CHAPTER_SUFFIX_PATTERN, "")
    .replace(BARE_CHAPTER_SUFFIX_PATTERN, "")
    .trim();
  return withoutChapter || withoutTags || value || "一键下载";
}

function comicNameFor(watchItem) {
  return String(
    watchItem?.comicName ||
      watchItem?.name ||
      watchItem?.titlePrefix ||
      watchItem?.prefix ||
      "",
  ).trim();
}

function chapterRecordKind(record) {
  const aid = String(record?.downloadAid || record?.aid || "");
  if (!/^\d+$/u.test(aid)) return null;
  const key = String(record?.recordKey || `album:${aid}`);
  if (key === `album:${aid}`) return "album";
  return /^bundle:\d+:\d+$/u.test(key) && key.endsWith(`:${aid}`)
    ? "bundle" : null;
}

export function isSameChapterAcrossCollections(first, second) {
  // 旧独立话并入合集后，子 aid 不变；仅在同一漫画内跨两种记录键归并。
  const kinds = [chapterRecordKind(first), chapterRecordKind(second)];
  if (!kinds.includes("album") || !kinds.includes("bundle")) return false;
  if (String(first?.downloadAid || first?.aid) !== String(second?.downloadAid || second?.aid)) {
    return false;
  }
  const firstComic = normalizeTitle(first?.comicName);
  const secondComic = normalizeTitle(second?.comicName);
  if (firstComic && secondComic) return firstComic === secondComic;
  return Boolean(first?.watchId && first.watchId === second?.watchId);
}

/**
 * 判断两条更新记录是否属于“同版本等价章节组”。
 * 仅在同一漫画、同一章节 aid 且无修正版本属性一致时返回 true，
 * 避免对无修正洗版候选的操作误改旧普通版历史记录。
 */
export function isSameVersionEquivalentUpdate(first, second) {
  if (!first || !second) return false;
  const firstKey = String(first.recordKey || `album:${first.aid || ""}`);
  const secondKey = String(second.recordKey || `album:${second.aid || ""}`);
  if (firstKey === secondKey) return true;
  if (!isSameChapterAcrossCollections(first, second)) {
    // 若两条均为不同合集下的同一子话（同 downloadAid、同漫画），也视为同组。
    const firstKind = chapterRecordKind(first);
    const secondKind = chapterRecordKind(second);
    if (firstKind !== "bundle" || secondKind !== "bundle") return false;
    if (String(first.downloadAid || first.aid) !== String(second.downloadAid || second.aid)) {
      return false;
    }
    const firstComic = normalizeTitle(first.comicName);
    const secondComic = normalizeTitle(second.comicName);
    const sameComic = firstComic && secondComic
      ? firstComic === secondComic
      : Boolean(first.watchId && first.watchId === second.watchId);
    if (!sameComic) return false;
  }
  return (
    parseUncensoredVersion(first.title, first.comicName).uncensored ===
    parseUncensoredVersion(second.title, second.comicName).uncensored
  );
}

const UPDATE_STATUS_PRIORITY = Object.freeze({
  downloaded: 5,
  downloading: 4,
  ignored: 3,
  failed: 2,
  pending: 1
});

function mergeEquivalentChapterUpdates(first, second) {
  const bundle = chapterRecordKind(first) === "bundle" ? first : second;
  const firstPriority = UPDATE_STATUS_PRIORITY[first.status] || 0;
  const secondPriority = UPDATE_STATUS_PRIORITY[second.status] || 0;
  const checked = [first, second].filter((item) => item.localCheckedAt);
  const found = checked.find((item) => item.localFilePresent);
  const firstUncensored = parseUncensoredVersion(first.title, first.comicName).uncensored;
  const secondUncensored = parseUncensoredVersion(second.title, second.comicName).uncensored;
  const upgraded = firstUncensored === secondUncensored ? null
    : firstUncensored ? first : second;
  const preferred = upgraded || found || (checked.length === 2 ? bundle : checked[0]) ||
    (firstPriority > secondPriority ? first
      : secondPriority > firstPriority ? second : bundle);
  const identity = upgraded || bundle;
  const merged = {
    ...first,
    ...second,
    ...identity,
    status: preferred.status,
    selected: [UPDATE_STATUS.DOWNLOADED, UPDATE_STATUS.IGNORED].includes(preferred.status)
      ? false : Boolean(preferred.selected),
    detectedAt: preferred.detectedAt || bundle.detectedAt || first.detectedAt,
    error: preferred.status === UPDATE_STATUS.DOWNLOADED ? null : preferred.error || null,
    filePath: preferred.filePath || null,
    downloadMethod: preferred.downloadMethod || null,
    replacement: preferred.replacement || null
  };
  for (const field of ["filePath", "downloadedAt", "bytesWritten", "downloadMethod"]) {
    if (preferred[field] != null) merged[field] = preferred[field];
  }
  return merged;
}

export function reconcileEquivalentChapterUpdates(records = []) {
  const result = [];
  // 按 downloadAid 分桶定位等价候选，将归并复杂度从 O(N^2) 降至近似 O(N)，保持原有配对规则与输出顺序。
  const bucketsByAid = new Map();
  for (const record of records) {
    const aid = String(record?.downloadAid || record?.aid || "");
    const bucket = aid ? bucketsByAid.get(aid) : null;
    let matchIndex = -1;
    if (bucket) {
      for (const index of bucket) {
        if (isSameChapterAcrossCollections(result[index], record)) {
          matchIndex = index;
          break;
        }
      }
    }
    if (matchIndex === -1) {
      const nextIndex = result.length;
      result.push({ ...record });
      if (aid) {
        if (!bucket) bucketsByAid.set(aid, [nextIndex]);
        else bucket.push(nextIndex);
      }
    } else {
      result[matchIndex] = mergeEquivalentChapterUpdates(result[matchIndex], record);
    }
  }
  return result;
}

export function createUpdateCandidates({
  albums = [],
  watchItems = [],
  existingRecords = [],
  findLocalArchive = null,
  findLocalReplacement = null,
  findRecordedDownload = null,
  detectedAt = new Date().toISOString(),
} = {}) {
  function applyRecordedDownload(record) {
    const saved = findRecordedDownload?.(record.comicName, record.title, record.downloadAid || record.aid);
    if (!saved) return false;
    const { savedRelativePath, savedFileName } = saved;
    Object.assign(record, { status: UPDATE_STATUS.DOWNLOADED, selected: false, error: null,
      filePath: savedRelativePath, downloadMethod: "floating-chrome", savedRelativePath, savedFileName });
    return true;
  }
  // 原始历史记录不做合并或裁剪；重复只在界面投影中折叠。
  const records = existingRecords.map((record) => ({ ...record }));
  const existingByKey = new Map(
    records.map((record, index) => [
      String(record?.recordKey || `album:${record?.aid ?? ""}`),
      index,
    ]),
  );
  const addedKeys = new Set();
  const added = [];

  for (const album of albums) {
    const aid = String(album?.aid ?? extractAid(album?.url) ?? "");
    const recordKey = String(album?.recordKey || `album:${aid}`);
    if (!aid || addedKeys.has(recordKey)) continue;

    const watchItem =
      watchItems.find((item) => item?.id && item.id === album?.watchId) ||
      findLongestPrefixMatch(album?.title, watchItems);
    if (!watchItem) continue;

    if (existingByKey.has(recordKey)) {
      const index = existingByKey.get(recordKey);
      const updated = {
        ...records[index],
        title: String(album.title ?? records[index].title ?? "").trim(),
        sourceUrl: album.url || album.sourceUrl || records[index].sourceUrl,
        downloadPageUrl: album.downloadPageUrl || records[index].downloadPageUrl,
        zipUrl: album.zipUrl || records[index].zipUrl || null,
      };
      const recorded = updated.status !== UPDATE_STATUS.IGNORED && applyRecordedDownload(updated);
      if (!recorded && findLocalArchive) {
        const archive = findLocalArchive(updated.comicName, updated.title, aid);
        updated.localCheckedAt = detectedAt;
        updated.localFilePresent = Boolean(archive);
        if (archive) {
          updated.status = UPDATE_STATUS.DOWNLOADED;
          updated.selected = false;
          updated.filePath = archive.relativePath;
          updated.downloadMethod = "local";
          updated.error = null;
          updated.replacement = null;
        } else if (findLocalReplacement) {
          const replacement = findLocalReplacement(updated.comicName, updated.title);
          if (replacement) {
            updated.replacement = replacement;
            // 用户明确忽略的洗版章节不得在后续扫描中自动复活；
            // 已处于待处理态时保留用户当前的勾选布尔值。
            if (updated.status !== UPDATE_STATUS.IGNORED) {
              if (updated.status === UPDATE_STATUS.DOWNLOADED && !updated.previousFilePath) {
                updated.previousFilePath = updated.filePath || null;
              }
              const keepSelected = updated.status === UPDATE_STATUS.PENDING
                ? Boolean(updated.selected)
                : true;
              updated.status = UPDATE_STATUS.PENDING;
              updated.selected = keepSelected;
              updated.error = null;
            }
          }
        }
      }
      records[index] = updated;
      continue;
    }

    const candidate = {
      aid,
      recordKey,
      sourceAid: String(album?.sourceAid || aid),
      downloadAid: String(album?.downloadAid || aid),
      isCollection: Boolean(album?.isCollection),
      watchId: watchItem.id ?? null,
      comicName: comicNameFor(watchItem),
      title: String(album.title ?? "").trim(),
      sourceUrl:
        album.url || `${WNACG_ORIGIN}/photos-index-aid-${aid}.html`,
      downloadPageUrl:
        album.downloadPageUrl || `${WNACG_ORIGIN}/download-index-aid-${aid}.html`,
      zipUrl: album.zipUrl || null,
      status: UPDATE_STATUS.PENDING,
      selected: true,
      detectedAt,
      error: null,
    };
    if (!applyRecordedDownload(candidate) && findLocalArchive) {
      const archive = findLocalArchive(candidate.comicName, candidate.title, candidate.downloadAid);
      candidate.localCheckedAt = detectedAt;
      candidate.localFilePresent = Boolean(archive);
      if (archive) {
        candidate.status = UPDATE_STATUS.DOWNLOADED;
        candidate.selected = false;
        candidate.filePath = archive.relativePath;
        candidate.downloadMethod = "local";
      } else if (findLocalReplacement) {
        candidate.replacement = findLocalReplacement(candidate.comicName, candidate.title);
      }
    }
    const pendingIndex = added.findIndex((record) =>
      isSameChapterAcrossCollections(record, candidate)
    );
    if (pendingIndex !== -1) {
      added[pendingIndex] = mergeEquivalentChapterUpdates(added[pendingIndex], candidate);
      addedKeys.add(recordKey);
      continue;
    }
    addedKeys.add(recordKey);
    added.push(candidate);
  }

  return {
    records: [...records, ...added],
    added: added.filter((record) => record.status === UPDATE_STATUS.PENDING),
  };
}

export function filterAlbumsAfterBaselines(albums = [], watchItems = [], includeOlder = null) {
  return albums.filter((album) => {
    const watchItem =
      watchItems.find((item) => item?.id && item.id === album?.watchId) ||
      findLongestPrefixMatch(album?.title, watchItems);
    if (!watchItem) return false;
    const aid = Number(
      album?.isCollection ? album?.sourceAid : album?.aid ?? extractAid(album?.url),
    );
    const baselineAid = Number(watchItem?.baselineAid);
    if (!Number.isFinite(aid) || !Number.isFinite(baselineAid)) return false;
    if (!album?.isCollection) {
      return aid > baselineAid || Boolean(includeOlder?.(album, watchItem));
    }
    if (aid !== baselineAid) {
      return aid > baselineAid || Boolean(includeOlder?.(album, watchItem));
    }
    if (includeOlder?.(album, watchItem)) return true;
    if (Array.isArray(watchItem.collectionBaselineChapterIds)) {
      const knownIds = new Set(watchItem.collectionBaselineChapterIds.map(String));
      return !knownIds.has(String(album?.downloadAid || album?.aid));
    }
    // 旧版关注项只保存最新子 aid，升级后首次扫描仍按原边界判断。
    const childAid = Number(album?.downloadAid || album?.aid);
    const childBaseline = Number(watchItem?.collectionBaselineAid);
    return !Number.isFinite(childBaseline) || childAid > childBaseline;
  });
}

export function shouldInspectCollection(album, watchItem) {
  if (!watchItem) return false;
  if (album?.isCollection) return true;
  const sourceAid = String(album?.sourceAid || album?.aid || "");
  const baselineAid = String(watchItem?.baselineAid || "");
  return Boolean(
    (watchItem?.isCollection && sourceAid && sourceAid === baselineAid) ||
    normalizeTitle(album?.title) === normalizeTitle(watchItem?.prefix)
  );
}

export function findReachedBaselineIds(albums = [], watchItems = []) {
  const reached = new Set();
  for (const watchItem of watchItems) {
    const baselineAid = Number(watchItem?.baselineAid);
    if (!Number.isFinite(baselineAid)) continue;
    // global 基线表示全栏目时间边界，不按漫画标题过滤，页面任意条目 aid <= baselineAid 即已越过基线。
    const sourceAlbums = watchItem?.baselineKind === "global"
      ? albums
      : albums.filter((album) => findLongestPrefixMatch(album?.title, [watchItem]) === watchItem);
    const matchingAids = sourceAlbums
      .map((album) => Number(album?.sourceAid || album?.aid))
      .filter(Number.isFinite);
    if (matchingAids.some((aid) => aid <= baselineAid)) reached.add(watchItem.id);
  }
  return reached;
}

export function hasZipSignature(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value ?? []);
  return bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

export const MAX_FOLDER_BYTES = 80;
export const MAX_FILE_BASE_BYTES = 180;
const ARCHIVE_UTF8_ENCODER = new TextEncoder();

export function normalizedArchiveStem(fileName) {
  return normalizeTitle(String(fileName).replace(/\.zip$/iu, ""))
    .replace(/ \(\d+\)$/u, "");
}

function normalizeChapterIdentity(label) {
  return normalizeTitle(label).replace(/^第/u, "").replace(/話/gu, "话").replace(/巻/gu, "卷");
}

export function chapterIdentity(title, comicName) {
  const { text: withoutMarker, uncensored } = parseUncensoredVersion(title, comicName);
  // 除无修正外，其他版本标签仍必须逐字一致。
  const tags = withoutMarker.match(/(?:\s*\[[^\]]+\])+$/u)?.[0] || "";
  const withoutTags = tags ? withoutMarker.slice(0, -tags.length).trim() : withoutMarker;
  return {
    label: normalizeChapterIdentity(
      extractChapterLabel(withoutTags, { seriesPrefix: comicName }) || ""
    ),
    tags: tags.replace(/\s+/gu, ""),
    uncensored
  };
}

export function aidFromArchiveStem(stem) {
  return stem.match(/(?:^wnacg-|\[aid-)(\d+)(?:-\d+)?\]?$/iu)?.[1] || null;
}

/** 构造与 scanLocalArchiveIndex() 完全一致的本地 ZIP 归档元数据条目。 */
export function buildArchiveEntry({
  fileName,
  relativePath,
  size,
  lastModified,
  source = "library",
  comicName
}) {
  const stem = normalizedArchiveStem(fileName);
  return {
    fileName,
    relativePath,
    size,
    lastModified,
    source,
    stem,
    aid: aidFromArchiveStem(stem),
    chapter: chapterIdentity(stem, comicName)
  };
}

/** 按 UTF-8 字节预算截断文件基名（上限 180B），避免触发单组件 255B 限制。 */
export function truncatedFileBase(title, aid, suffix = "") {
  const fallback = `wnacg-${aid}`;
  const rawBase = sanitizeFileName(title).replace(/\.zip$/iu, "") || fallback;
  const suffixBytes = ARCHIVE_UTF8_ENCODER.encode(suffix).byteLength;
  const budget = Math.max(16, MAX_FILE_BASE_BYTES - suffixBytes);
  return truncateUtf8(rawBase, budget) || truncateUtf8(fallback, budget) || "wnacg";
}

/** 精确标题优先（兼容完整标题与 180B 截断标题），随后是文件名中的 aid，最后才使用唯一且版本一致的话数。 */
export function findLocalArchive(index, comicName, title, aid) {
  const archives = index?.get?.(String(comicName).trim()) || [];
  const sanitizedTitle = sanitizeFileName(title).replace(/\.zip$/iu, "");
  const titleStems = new Set([
    normalizedArchiveStem(sanitizedTitle),
    normalizedArchiveStem(truncateUtf8(sanitizedTitle, MAX_FILE_BASE_BYTES))
  ]);
  const exact = archives.find((archive) => titleStems.has(archive.stem));
  if (exact) return { ...exact, matchKind: "title" };

  const strongAid = String(aid ?? "").trim();
  const chapter = chapterIdentity(title, comicName);
  if (/^\d+$/u.test(strongAid)) {
    const aidMatch = archives.find((archive) => archive.aid === strongAid &&
      (!chapter.uncensored || archive.chapter.uncensored));
    if (aidMatch) return { ...aidMatch, matchKind: "aid" };
  }

  if (!chapter.label) return null;
  const matches = archives.filter((archive) =>
    archive.chapter.label === chapter.label && archive.chapter.tags === chapter.tags &&
    archive.chapter.uncensored === chapter.uncensored
  );
  return matches.length === 1 ? { ...matches[0], matchKind: "chapter" } : null;
}

export function findUncensoredReplacement(index, comicName, title) {
  const target = chapterIdentity(title, comicName);
  if (!target.uncensored || !target.label) return null;
  const matches = (index?.get?.(String(comicName).trim()) || []).filter((archive) =>
    archive.chapter.label === target.label && archive.chapter.tags === target.tags &&
    !archive.chapter.uncensored && !archive.aid
  );
  return matches.length === 1 ? { ...matches[0], matchKind: "replacement" } : null;
}

/** 校验 ZIP 本地文件头 4 字节签名（PK\x03\x04）。 */
export function hasZipLocalFileHeader(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value ?? []);
  return (
    hasZipSignature(bytes) &&
    bytes.length >= 4 &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

const ZIP_EOCD_MIN_SIZE = 22;
const ZIP_ZIP64_LOCATOR_SIZE = 20;
const ZIP_ZIP64_EOCD_MIN_SIZE = 56;
const ZIP_CD_HEADER_MIN_SIZE = 46;

/**
 * 从文件尾部字节中定位并解析 End of Central Directory (EOCD) 记录。
 * 若字段使用 ZIP64 哨兵值，会返回 zip64EocdOffset 供调用方继续读取 ZIP64 EOCD。
 */
export function parseZipEndOfCentralDirectory(tailValue, tailOffset, totalSize) {
  const tail = tailValue instanceof Uint8Array ? tailValue : new Uint8Array(tailValue ?? []);
  if (tail.byteLength < ZIP_EOCD_MIN_SIZE || totalSize < ZIP_EOCD_MIN_SIZE) {
    throw new Error("文件长度不足，缺少 ZIP 中央目录结束记录（EOCD）。");
  }
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  // 从后向前查找合法的 EOCD 签名（0x06054b50），并确认注释长度正好延伸至文件末尾。
  let eocdPos = -1;
  for (let pos = tail.byteLength - ZIP_EOCD_MIN_SIZE; pos >= 0; pos -= 1) {
    if (view.getUint32(pos, true) !== 0x06054b50) continue;
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + ZIP_EOCD_MIN_SIZE + commentLength === tail.byteLength) {
      eocdPos = pos;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new Error("未找到有效的 ZIP 中央目录结束记录（EOCD）。");
  }

  const diskNumber = view.getUint16(eocdPos + 4, true);
  const cdDiskNumber = view.getUint16(eocdPos + 6, true);
  const entriesOnDisk = view.getUint16(eocdPos + 8, true);
  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  const eocdAbsOffset = tailOffset + eocdPos;

  const isZip64 =
    diskNumber === 0xffff ||
    cdDiskNumber === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff;

  if (isZip64) {
    const locatorPos = eocdPos - ZIP_ZIP64_LOCATOR_SIZE;
    if (locatorPos < 0 || view.getUint32(locatorPos, true) !== 0x07064b50) {
      throw new Error("ZIP64 归档缺少中央目录定位器。");
    }
    const zip64EocdOffset = Number(view.getBigUint64(locatorPos + 8, true));
    if (!Number.isSafeInteger(zip64EocdOffset) || zip64EocdOffset < 0 || zip64EocdOffset >= eocdAbsOffset) {
      throw new Error("ZIP64 中央目录结束记录偏移无效。");
    }
    return { isZip64: true, eocdAbsOffset, zip64EocdOffset };
  }

  if (diskNumber !== 0 || cdDiskNumber !== 0) {
    throw new Error("不支持多分卷 ZIP 归档的自动替换校验。");
  }
  if (entriesOnDisk !== totalEntries) {
    throw new Error("ZIP 中央目录条目计数不一致。");
  }
  return {
    isZip64: false,
    eocdAbsOffset,
    totalEntries,
    cdSize,
    cdOffset,
  };
}

/** 解析 ZIP64 End of Central Directory 记录。 */
export function parseZip64EndOfCentralDirectory(recordValue, zip64EocdOffset) {
  const bytes = recordValue instanceof Uint8Array ? recordValue : new Uint8Array(recordValue ?? []);
  if (bytes.byteLength < ZIP_ZIP64_EOCD_MIN_SIZE) {
    throw new Error("ZIP64 中央目录结束记录长度不足。");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x06064b50) {
    throw new Error("ZIP64 中央目录结束记录签名无效。");
  }
  const diskNumber = view.getUint32(16, true);
  const cdDiskNumber = view.getUint32(20, true);
  if (diskNumber !== 0 || cdDiskNumber !== 0) {
    throw new Error("不支持多分卷 ZIP64 归档的自动替换校验。");
  }
  const entriesOnDisk = Number(view.getBigUint64(24, true));
  const totalEntries = Number(view.getBigUint64(32, true));
  const cdSize = Number(view.getBigUint64(40, true));
  const cdOffset = Number(view.getBigUint64(48, true));
  if (
    !Number.isSafeInteger(totalEntries) ||
    !Number.isSafeInteger(cdSize) ||
    !Number.isSafeInteger(cdOffset) ||
    entriesOnDisk !== totalEntries
  ) {
    throw new Error("ZIP64 中央目录元数据无效。");
  }
  return {
    eocdAbsOffset: zip64EocdOffset,
    totalEntries,
    cdSize,
    cdOffset,
  };
}

/**
 * 校验 ZIP 中央目录字节流的条目完整性，确认全部条目边界合法且至少包含 1 个有效文件条目。
 * 返回解析得到的有效文件数与首个非 ZIP64 哨兵本地头偏移，便于抽检本地文件头签名。
 */
export function validateZipCentralDirectory(cdValue, expectedEntries, cdOffset) {
  const bytes = cdValue instanceof Uint8Array ? cdValue : new Uint8Array(cdValue ?? []);
  if (!Number.isSafeInteger(expectedEntries) || expectedEntries < 1) {
    throw new Error("ZIP 归档中不包含任何条目。");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let cursor = 0;
  let parsedEntries = 0;
  let validFileEntries = 0;
  let firstLocalHeaderOffset = null;

  while (cursor < bytes.byteLength && parsedEntries < expectedEntries) {
    if (cursor + ZIP_CD_HEADER_MIN_SIZE > bytes.byteLength) {
      throw new Error("ZIP 中央目录条目被截断。");
    }
    if (view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("ZIP 中央目录条目签名无效。");
    }
    const fileNameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const entryEnd = cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLen + extraLen + commentLen;
    if (entryEnd > bytes.byteLength) {
      throw new Error("ZIP 中央目录条目长度越界。");
    }
    if (localHeaderOffset !== 0xffffffff) {
      if (localHeaderOffset >= cdOffset) {
        throw new Error("ZIP 条目本地文件头偏移超出中央目录边界。");
      }
      if (firstLocalHeaderOffset === null) {
        firstLocalHeaderOffset = localHeaderOffset;
      }
    }
    if (fileNameLen > 0) {
      const name = decoder.decode(
        bytes.subarray(cursor + ZIP_CD_HEADER_MIN_SIZE, cursor + ZIP_CD_HEADER_MIN_SIZE + fileNameLen),
      );
      if (name && !name.endsWith("/")) {
        validFileEntries += 1;
      }
    }
    cursor = entryEnd;
    parsedEntries += 1;
  }

  if (parsedEntries !== expectedEntries || cursor !== bytes.byteLength) {
    throw new Error("ZIP 中央目录条目数量与结构边界不匹配。");
  }
  if (validFileEntries < 1) {
    throw new Error("ZIP 归档中没有有效的文件条目。");
  }
  return { parsedEntries, validFileEntries, firstLocalHeaderOffset };
}

export function transitionUpdate(record, nextStatus, patch = {}) {
  if (!record || typeof record !== "object") {
    throw new TypeError("更新记录必须是对象。");
  }
  if (!Object.values(UPDATE_STATUS).includes(nextStatus)) {
    throw new TypeError(`未知更新状态：${nextStatus}`);
  }

  const currentStatus = record.status ?? UPDATE_STATUS.PENDING;
  if (currentStatus === nextStatus) return { ...record, ...patch };
  if (!STATUS_TRANSITIONS[currentStatus]?.has(nextStatus)) {
    throw new Error(`不允许从 ${currentStatus} 切换到 ${nextStatus}。`);
  }

  const nextRecord = { ...record, ...patch, status: nextStatus };
  if (
    nextStatus === UPDATE_STATUS.DOWNLOADING ||
    nextStatus === UPDATE_STATUS.DOWNLOADED
  ) {
    nextRecord.error = null;
  }
  if (
    nextStatus === UPDATE_STATUS.DOWNLOADING ||
    nextStatus === UPDATE_STATUS.DOWNLOADED ||
    nextStatus === UPDATE_STATUS.IGNORED
  ) {
    nextRecord.selected = false;
  }
  if (nextStatus === UPDATE_STATUS.FAILED) {
    nextRecord.selected = true;
  }
  return nextRecord;
}
