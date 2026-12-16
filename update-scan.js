import {
  WnacgParseError, buildBaselineFromDownloadItems, buildTagPageScanPlan,
  createUpdateCandidates, filterAlbumsAfterBaselines, findReachedBaselineIds,
  findLongestPrefixMatch, normalizeTitle, parseAlbumListHtml, parseTagListingUrl,
  resolveDownloadItemsManifest, shouldInspectCollection
} from "./core.js";
import { findLocalArchive, findUncensoredReplacement } from "./file-system.js";
import { addActivity, updateAppState } from "./storage.js";

const CATEGORY_URL = "https://www.wnacg.com/albums-index-cate-20.html";
export const MAX_SCAN_PAGES = 20;
export const MAX_TAG_SCAN_PAGES = 15;
const REQUEST_TIMEOUT_MS = 20_000;

export async function readPageSnapshot(targetTabId) {
  if (!targetTabId || !globalThis.chrome?.scripting?.executeScript) return null;

  const [execution] = await chrome.scripting.executeScript({
    target: { tabId: targetTabId },
    func: () => {
      if (location.hostname !== "www.wnacg.com") return null;
      const detailAid = location.pathname.match(/^\/photos-index-aid-(\d+)\.html$/i)?.[1];
      if (detailAid) {
        const title = document.querySelector('meta[property="og:title"]')?.content || document.title;
        return { url: location.href, title, albums: [], detailAid };
      }
      if (
        location.pathname !== "/" &&
        !location.pathname.startsWith("/albums") &&
        !location.pathname.startsWith("/search/")
      ) return null;
      const seenAids = new Set();
      const albums = [];
      for (const item of document.querySelectorAll(".gallary_item")) {
        const link =
          item.querySelector('.title a[href*="photos-index-aid-"]') ||
          item.querySelector('a[href*="photos-index-aid-"]');
        if (!link) continue;
        const href = link.getAttribute("href") || "";
        const aid = href.match(/photos-index-aid-(\d+)\.html/i)?.[1];
        const title = String(link.getAttribute("title") || link.textContent || "").trim();
        if (!aid || !title || seenAids.has(aid)) continue;
        seenAids.add(aid);
        const isCollection = [...item.querySelectorAll(".sr_ctag")]
          .some((node) => String(node.textContent || "").trim() === "合集");
        albums.push({
          aid,
          title,
          url: new URL(href, location.href).href,
          isCollection
        });
      }
      return { url: location.href, title: document.title, albums };
    }
  });
  const snapshot = execution?.result;
  return snapshot?.detailAid || snapshot?.albums?.length ? snapshot : null;
}

function pageUrl(page) {
  return page === 1
    ? CATEGORY_URL
    : `https://www.wnacg.com/albums-index-page-${page}-cate-20.html`;
}

export async function fetchText(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      // wnACG 会根据当前浏览器会话返回下载页；省略 Cookie 时会伪装成 404。
      credentials: "include",
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`请求失败（HTTP ${response.status}）：${url}`);
    }
    return await response.text();
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`请求超时：${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function resolveDownloadManifest(album) {
  const sourceAid = String(album?.sourceAid || album?.aid || "");
  return resolveDownloadItemsManifest({
    sourceAid,
    title: album?.title,
    downloadPageUrl: album?.downloadPageUrl,
    isCollection: Boolean(album?.isCollection),
    fetchText
  });
}

export async function resolveDownloadItems(album) {
  return (await resolveDownloadManifest(album)).items;
}

export async function expandMatchedCollections(albums, watches, cache = new Map()) {
  const expanded = [];
  for (const album of albums) {
    const watch = findLongestPrefixMatch(album?.title, watches);
    if (!shouldInspectCollection(album, watch)) {
      expanded.push(album);
      continue;
    }
    const sourceAid = String(album.aid);
    const knownCollection = Boolean(
      album.isCollection || (watch?.isCollection && sourceAid === String(watch.baselineAid || ""))
    );
    if (!cache.has(sourceAid)) {
      cache.set(sourceAid, resolveDownloadItems({
        ...album,
        isCollection: knownCollection
      }));
    }
    const items = await cache.get(sourceAid);
    if (!items[0]?.isCollection) {
      expanded.push(album);
      continue;
    }
    for (const item of items) {
      expanded.push({
        ...item,
        title: item.title,
        url: `https://www.wnacg.com/photos-index-aid-${item.downloadAid}.html`,
        sourceUrl: `https://www.wnacg.com/photos-index-aid-${item.downloadAid}.html`,
        collectionTitle: album.title,
        watchId: watch.id,
        isCollection: true
      });
    }
  }
  return expanded;
}

export async function loadAlbumPage(page, parseAlbums = parseAlbumListHtml) {
  const url = pageUrl(page);
  const html = await fetchText(url);
  return parseAlbums(html, { baseUrl: url });
}

export async function collectCurrentPageMatches(snapshot, watches, {
  includeCurrentPage = false,
  collectionCache = new Map(),
  hasLocalReplacement,
  parseAlbums = parseAlbumListHtml,
  parsedPages = new Map(),
  report = () => {},
  scanTagPages = true
} = {}) {
  const plan = buildTagPageScanPlan(snapshot?.url, MAX_TAG_SCAN_PAGES);
  if (!plan.length || !scanTagPages) {
    if (!snapshot?.albums?.length || !watches.length) return { albums: [], pagesScanned: 0 };
    const expanded = await expandMatchedCollections(snapshot.albums, watches, collectionCache);
    const albums = plan.length || includeCurrentPage ? expanded :
      filterAlbumsAfterBaselines(expanded, watches, hasLocalReplacement);
    return { albums, pagesScanned: 0 };
  }

  const collectedAlbums = [];
  const seenPageSignatures = new Set();
  // 比较页码，兼容第 1 页没有 page-1 前缀的标签 URL。
  const currentPage = parseTagListingUrl(snapshot.url)?.page;
  for (const entry of plan) {
    await report(entry.page, plan.length, "正在读取当前标签历史章节");
    let albums;
    if (entry.page === currentPage) {
      albums = snapshot.albums;
    } else if (parsedPages.has(entry.url)) {
      albums = parsedPages.get(entry.url);
    } else {
      try {
        albums = await parseAlbums(await fetchText(entry.url), { baseUrl: entry.url });
      } catch (error) {
        if (error instanceof WnacgParseError && /未找到 \.gallary_item/.test(error.message)) break;
        throw error;
      }
    }
    if (!albums.length) break;
    const signature = albums.map((album) => album.aid).join(",");
    if (seenPageSignatures.has(signature)) break;
    seenPageSignatures.add(signature);
    collectedAlbums.push(...await expandMatchedCollections(albums, watches, collectionCache));
  }
  return { albums: collectedAlbums, pagesScanned: seenPageSignatures.size };
}

export function requireNewWatchPrefix(watches, prefix, editingId) {
  if (watches.some((watch) => watch.id !== editingId && normalizeTitle(watch.prefix) === normalizeTitle(prefix))) {
    throw new Error("该标题前缀已在关注列表中。");
  }
}

export async function prepareWatch({ prefix, snapshot, previous, parseAlbums = parseAlbumListHtml, report = () => {} }) {
  const collectionCache = new Map();
  const parsedPages = new Map();
  const now = new Date().toISOString();
  const watch = {
    id: previous?.id || crypto.randomUUID(), prefix, normalizedPrefix: normalizeTitle(prefix),
    enabled: previous?.enabled ?? true, createdAt: previous?.createdAt || now, updatedAt: now
  };
  const baselineWatch = { ...watch, enabled: true };
  const match = ({ title }) => Boolean(findLongestPrefixMatch(title, [baselineWatch]));
  const detail = snapshot?.detailAid && normalizeTitle(snapshot.title).includes(watch.normalizedPrefix)
    ? { aid: snapshot.detailAid, title: snapshot.title || prefix, url: snapshot.url } : null;
  let baselineAlbum = detail;
  let newestGlobal;
  if (!baselineAlbum) {
    let baselineAlbums = snapshot?.albums || [];
    const firstTagPage = buildTagPageScanPlan(snapshot?.url, MAX_TAG_SCAN_PAGES)[0];
    if (firstTagPage && parseTagListingUrl(snapshot.url)?.page !== 1) {
      baselineAlbums = await parseAlbums(await fetchText(firstTagPage.url), { baseUrl: firstTagPage.url });
      parsedPages.set(firstTagPage.url, baselineAlbums);
    }
    baselineAlbum = baselineAlbums.filter(match).sort((a, b) => Number(b.aid) - Number(a.aid))[0];
    for (let page = 1; !baselineAlbum && page <= MAX_SCAN_PAGES; page += 1) {
      await report(page, MAX_SCAN_PAGES, `正在查找“${prefix}”的当前章节`);
      const albums = await loadAlbumPage(page, parseAlbums);
      newestGlobal ||= albums[0];
      baselineAlbum = albums.find(match);
    }
  }
  let baseline;
  if (baselineAlbum) {
    const items = await resolveDownloadItems(baselineAlbum);
    collectionCache.set(String(baselineAlbum.aid), Promise.resolve(items));
    baseline = buildBaselineFromDownloadItems(baselineAlbum, items);
  } else if (newestGlobal) {
    baseline = { ...newestGlobal, kind: "global" };
  } else {
    throw new Error("栏目中没有可用的漫画条目。");
  }

  Object.assign(watch, {
    baselineAid: baseline.aid, baselineKind: baseline.kind, baselineTitle: baseline.title,
    isCollection: Boolean(baseline.isCollection), collectionBaselineAid: baseline.collectionBaselineAid || null,
    collectionBaselineChapterIds: baseline.collectionBaselineChapterIds || null
  });
  // 基线和当前页导入共享父合集清单与标签首页，提交前先收齐候选。
  const { albums, pagesScanned } = await collectCurrentPageMatches(detail ? { ...snapshot, albums: [detail] } : snapshot, [watch], {
    includeCurrentPage: true, collectionCache, report, parseAlbums, parsedPages
  });
  return { watch, albums, pagesScanned };
}

export function applyPreparedWatch(state, { watch, albums, pagesScanned }, { editingId, ...archiveLookups } = {}) {
  requireNewWatchPrefix(state.watches, watch.prefix, editingId);
  if (editingId) {
    state.watches = state.watches.map((item) => item.id === editingId ? watch : item);
    addActivity(state, "info", `已更新关注“${watch.prefix}”并重新建立基线；原进度记录已保留。`);
  } else {
    state.watches.push(watch);
    addActivity(state, "info", `已添加关注“${watch.prefix}”。`);
  }
  if (!albums.length) return 0;
  const { records, added } = createUpdateCandidates({
    albums, watchItems: [watch], existingRecords: state.updates, ...archiveLookups
  });
  state.updates = records;
  if (added.length) addActivity(state, "success", `已从当前页面 ${pagesScanned || 1} 页加入 ${added.length} 个章节。`);
  return added.length;
}

// 快照只供候选识别；扫描收齐结果后一次提交，避免中断时推进半轮基线。
export async function runUpdateScan({
  watches, sourceTabId, archiveIndex, parseAlbums = parseAlbumListHtml,
  report = () => {}, commit = updateAppState, findRecordedDownload
}) {
  const localArchive = (comicName, title, aid) => findLocalArchive(archiveIndex, comicName, title, aid);
  const localReplacement = (comicName, title) => findUncensoredReplacement(archiveIndex, comicName, title);
  const hasLocalReplacement = (album, watch) => Boolean(localReplacement(watch.prefix, album.title));
  const reachedBoundary = new Map(watches.map((watch) => [watch.id, false]));
  const newestMatches = new Map();
  const newestCollectionMatches = new Map();
  // 单次手动检查全程共享同一份父合集清单缓存，避免当前页导入与合集复查重复抓取同一下载页。
  const collectionCache = new Map();
  const collectionErrors = [];
  let directCollectionsScanned = 0;
  let pagesScanned = 0;
  const candidateBatches = [];
  const watchPatches = new Map();
  const failedCollections = new Set();

  const snapshot = await readPageSnapshot(sourceTabId).catch(() => null);
  const tagImport = await collectCurrentPageMatches(snapshot, watches, { collectionCache, hasLocalReplacement, parseAlbums, report });
  const tagPagesScanned = tagImport.pagesScanned;
  candidateBatches.push({ albums: tagImport.albums, watches });
  for (const watch of watches) {
    if (!watch.isCollection || !watch.baselineAid) continue;
    await report(0, MAX_SCAN_PAGES, `正在复查合集“${watch.prefix}”`);
    const sourceAid = String(watch.baselineAid);
    try {
      if (!collectionCache.has(sourceAid)) {
        collectionCache.set(sourceAid, resolveDownloadItems({
          aid: sourceAid,
          title: watch.prefix,
          isCollection: true
        }));
      }
      const items = await collectionCache.get(sourceAid);
      const albums = items.map((item) => ({
        ...item,
        watchId: watch.id,
        url: `https://www.wnacg.com/photos-index-aid-${item.downloadAid}.html`
      }));
      candidateBatches.push({ albums, watches: [watch] });
      const baseline = buildBaselineFromDownloadItems({ aid: sourceAid, title: watch.prefix }, items);
      watchPatches.set(watch.id, {
        collectionBaselineAid: baseline.collectionBaselineAid,
        collectionBaselineChapterIds: [...new Set([
          ...(watch.collectionBaselineChapterIds || []).map(String),
          ...baseline.collectionBaselineChapterIds
        ])],
        baselineTitle: baseline.title,
        updatedAt: new Date().toISOString()
      });
      reachedBoundary.set(watch.id, true);
      directCollectionsScanned += 1;
    } catch (error) {
      // 单个合集复查失败时仅记录错误并继续扫描其余关注项，不中断整轮检查。
      collectionErrors.push(`“${watch.prefix}”：${error.message || String(error)}`);
      failedCollections.add(sourceAid);
    }
  }
  for (let page = 1; page <= MAX_SCAN_PAGES && ![...reachedBoundary.values()].every(Boolean); page += 1) {
    pagesScanned = page;
    await report(page, MAX_SCAN_PAGES, "正在读取韩漫/汉化栏目");
    const albums = await loadAlbumPage(page, parseAlbums);
    const expandedAlbums = await expandMatchedCollections(
      albums.filter((album) => !failedCollections.has(String(album.aid))), watches, collectionCache
    );
    const eligibleAlbums = filterAlbumsAfterBaselines(expandedAlbums, watches, hasLocalReplacement);
    for (const album of expandedAlbums) {
      if (!album.isCollection) continue;
      const watch = watches.find((item) => item.id === album.watchId) ||
        findLongestPrefixMatch(album.title, watches);
      if (!watch) continue;
      const previous = newestCollectionMatches.get(watch.id);
      if (!previous || Number(album.sourceAid) > Number(previous.sourceAid)) {
        newestCollectionMatches.set(watch.id, {
          sourceAid: album.sourceAid,
          newest: album,
          chapterIds: new Set([String(album.downloadAid)])
        });
      } else if (Number(album.sourceAid) === Number(previous.sourceAid)) {
        previous.chapterIds.add(String(album.downloadAid));
        if (Number(album.downloadAid) > Number(previous.newest.downloadAid)) {
          previous.newest = album;
        }
      }
    }
    for (const album of albums) {
      const watch = findLongestPrefixMatch(album.title, watches);
      if (!watch) continue;
      if (!newestMatches.has(watch.id)) newestMatches.set(watch.id, album);
    }

    candidateBatches.push({ albums: eligibleAlbums, watches });

    for (const watchId of findReachedBaselineIds(albums, watches.filter((watch) =>
      !watch.isCollection || !failedCollections.has(String(watch.baselineAid))
    ))) {
      reachedBoundary.set(watchId, true);
    }
    if ([...reachedBoundary.values()].every(Boolean)) break;
  }

  const incomplete = watches.filter((watch) => !reachedBoundary.get(watch.id));
  for (const watch of watches) {
    if (!reachedBoundary.get(watch.id)) continue;
    const newest = newestMatches.get(watch.id);
    const collection = newestCollectionMatches.get(watch.id);
    if (collection && Number(collection.sourceAid) >= Number(watch.baselineAid)) {
      const sameCollection = String(collection.sourceAid) === String(watch.baselineAid);
      const previousIds = sameCollection
        ? watchPatches.get(watch.id)?.collectionBaselineChapterIds || watch.collectionBaselineChapterIds || []
        : [];
      watchPatches.set(watch.id, {
        baselineAid: collection.sourceAid,
        collectionBaselineAid: collection.newest.downloadAid,
        collectionBaselineChapterIds: [...new Set([
          ...previousIds.map(String),
          ...collection.chapterIds
        ])],
        baselineTitle: collection.newest.title,
        isCollection: true,
        baselineKind: "series",
        updatedAt: new Date().toISOString()
      });
    } else if (newest && !failedCollections.has(String(newest.aid)) && Number(newest.aid) > Number(watch.baselineAid)) {
      // 已排除合集的普通单话直接用已知 newest 原子构造基线补丁，不再发起冗余下载页请求；
      // 若需检查合集，则先复用本轮缓存算好完整补丁再一次性写入，避免半更新撕裂。
      let baseline;
      if (shouldInspectCollection(newest, watch)) {
        const sourceAid = String(newest.aid);
        if (!collectionCache.has(sourceAid)) {
          collectionCache.set(sourceAid, resolveDownloadItems(newest));
        }
        const items = await collectionCache.get(sourceAid);
        baseline = buildBaselineFromDownloadItems(newest, items);
      } else {
        baseline = { aid: newest.aid, title: newest.title, kind: "series" };
      }
      watchPatches.set(watch.id, {
        baselineAid: baseline.aid,
        baselineTitle: baseline.title,
        isCollection: Boolean(baseline.isCollection),
        collectionBaselineAid: baseline.collectionBaselineAid || null,
        collectionBaselineChapterIds: baseline.collectionBaselineChapterIds || null,
        baselineKind: "series",
        updatedAt: new Date().toISOString()
      });
    }
  }

  const scanFinishedAt = new Date().toISOString();
  const hasWarnings = incomplete.length > 0 || collectionErrors.length > 0;
  let totalAdded = 0;
  const state = await commit((latest) => {
    const unchanged = new Set(watches.filter((started) => latest.watches.some((watch) =>
      watch.id === started.id && watch.enabled && watch.prefix === started.prefix &&
      watch.baselineAid === started.baselineAid && watch.updatedAt === started.updatedAt
    )).map((watch) => watch.id));
    for (const batch of candidateBatches) {
      if (!batch.albums.length) continue;
      const result = createUpdateCandidates({
        albums: batch.albums,
        watchItems: batch.watches.filter((watch) => unchanged.has(watch.id)),
        existingRecords: latest.updates,
        findLocalArchive: localArchive,
        findLocalReplacement: localReplacement,
        findRecordedDownload,
        detectedAt: scanFinishedAt
      });
      latest.updates = result.records;
      totalAdded += result.added.length;
    }
    for (const watch of latest.watches) {
      const patch = watchPatches.get(watch.id);
      if (patch && unchanged.has(watch.id)) Object.assign(watch, patch);
    }
    latest.lastScanAt = scanFinishedAt;
    for (const error of collectionErrors) addActivity(latest, "error", `复查合集失败：${error}`);
    addActivity(latest, hasWarnings ? "warning" : "success",
      `${tagPagesScanned ? `扫描标签 ${tagPagesScanned} 页、` : ""}${directCollectionsScanned ? `复查合集 ${directCollectionsScanned} 项、` : ""}扫描栏目 ${pagesScanned} 页，发现 ${totalAdded} 个新章节${
        incomplete.length ? `；${incomplete.length} 个关注项未到达基线` : ""
      }${collectionErrors.length ? `；${collectionErrors.length} 个合集复查失败` : ""}。`
    );
  });
  return { state, totalAdded, incomplete: incomplete.length, collectionErrors: collectionErrors.length, hasWarnings };
}
