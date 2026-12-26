import {
  WnacgParseError,
  deriveComicName,
  findLongestPrefixMatch,
  isAllowedDownloadUrl,
  isSameChapterAcrossCollections,
  isSameVersionEquivalentUpdate,
  isTrustedServer1Host,
  parseUncensoredVersion,
  reconcileEquivalentChapterUpdates,
  sanitizeFileName,
  truncateUtf8
} from "./core.js";
import {
  createHostDownloadScheduler,
  createPreWriteFallbackError,
  createRetryableZipError,
  formatServerFailedError,
  isPreWriteFallbackError,
  openValidatedZipStream,
  requestServer1DownloadUrl
} from "./download-throttle.js";
import { findLocalArchive, findUncensoredReplacement } from "./file-system.js";
import {
  hasNativeMessagingPermission,
  openNativeSession,
  pingNativeHost,
  scanArchivesViaNative,
  streamZipToNative
} from "./native-client.js";
import { SIDE_PANEL_INTENT_MESSAGE, isFreshPanelIntent, withPanelIntents } from "./panel-intent.js";
import { addActivity, loadAppState, updateAppState } from "./storage.js";
import { applyPreparedWatch, prepareWatch, readPageSnapshot, requireNewWatchPrefix, resolveDownloadManifest, runUpdateScan } from "./update-scan.js";
import {
  DIR_SUMMARY_KEY, EMPTY_PROGRESS, findSessionDownload, invalidateSessionArchive, isScanLocked, readSessionArchive,
  rememberSessionDownload, restoreArchiveIndex, setBackgroundScan, updateDirSummary, withCurrentSessionArchive, withScanLock
} from "./session-scan.js";

const QUICK_DOWNLOAD = "WNACG_QUICK_DOWNLOAD";
const QUICK_DOWNLOAD_STATUS = "WNACG_QUICK_DOWNLOAD_STATUS";
const QUICK_DOWNLOAD_STATES = "WNACG_QUICK_DOWNLOAD_STATES";
const OPEN_SIDE_PANEL = "WNACG_OPEN_SIDE_PANEL";
const NATIVE_STATUS = "WNACG_NATIVE_STATUS";
const NATIVE_PROGRESS_THROTTLE_MS = 180;
const FLOATING_BATCH_CONCURRENCY = 3;
const floatingZipScheduler = createHostDownloadScheduler();

const ACTIVE_KEY = "wnacgQuickDownloads";
const FILENAME_PATHS_KEY = "wnacgFilenamePaths";

const ALLOWED_SIDE_PANEL_INTENTS = new Set([
  "download",
  "retry",
  "scan",
  "verify-dirs",
  "refresh-index",
  "add-watch",
  "manage"
]);
const FILENAME_SUGGEST_TIMEOUT_MS = 3_000;
const COLLECTION_CHAPTER_INTERVAL_MS = 1_000;
const COLLECTION_ALARM_PREFIX = "wnacg-collection:";
const MAX_RELATIVE_PATH_BYTES = 240;
const MAX_FOLDER_BYTES = 80;
const MAX_FILE_BASE_BYTES = 180;
const startFlights = new Map();
const activeMemory = new Map();
const finishPromises = new Map();
const setupPromises = new Map();
const floatingDownloadWaiters = new Map();
const collectionAdvances = new Map();
const collectionTimers = new Map();
const desiredPathsByUrl = new Map();
const desiredPathsByDownloadId = new Map();
let stateWriteQueue = Promise.resolve();
let activeWriteQueue = Promise.resolve();
let filenamePathsWriteQueue = Promise.resolve();
let filenamePathsLoaded = false;
let recoveryPromise = null;
let activeNativeSession = null;

async function configureSidePanel() {
  if (!chrome.sidePanel?.setPanelBehavior) return;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (error) {
    console.warn("wnACG 侧栏入口配置失败", error);
  }
}

async function loadFilenamePaths() {
  try {
    const stored = await chrome.storage.session.get(FILENAME_PATHS_KEY);
    for (const [key, relativePath] of Object.entries(stored[FILENAME_PATHS_KEY] || {})) {
      if (key && typeof relativePath === "string" && relativePath) {
        desiredPathsByUrl.set(key, relativePath);
      }
    }
  } catch (error) {
    console.warn("wnACG 下载路径映射恢复失败", error);
  } finally {
    filenamePathsLoaded = true;
  }
}

const filenamePathsReady = loadFilenamePaths();

function mutateFilenamePaths(mutator) {
  const operation = filenamePathsWriteQueue.then(async () => {
    await filenamePathsReady;
    const stored = await chrome.storage.session.get(FILENAME_PATHS_KEY);
    const paths = { ...(stored[FILENAME_PATHS_KEY] || {}) };
    await mutator(paths);
    await chrome.storage.session.set({ [FILENAME_PATHS_KEY]: paths });
  });
  filenamePathsWriteQueue = operation.catch(() => {});
  return operation;
}

function validateSource(sender, { allowDetail = false } = {}) {
  try {
    const url = new URL(sender.tab?.url || sender.url || "");
    return (
      url.protocol === "https:" &&
      url.hostname === "www.wnacg.com" &&
      (
        url.pathname === "/" ||
        url.pathname.startsWith("/albums") ||
        url.pathname.startsWith("/search/") ||
        (allowDetail && /^\/photos-index-aid-\d+\.html$/u.test(url.pathname))
      )
    );
  } catch {
    return false;
  }
}

function isOwnExtensionPage(sender) {
  const expectedUrl = globalThis.chrome?.runtime?.getURL?.("app.html");
  return Boolean(
    expectedUrl &&
    sender &&
    !sender.tab &&
    sender.id === chrome.runtime?.id &&
    sender.url === expectedUrl
  );
}

function validateTrustedUiSource(sender, opts) {
  return validateSource(sender, opts) || isOwnExtensionPage(sender);
}

async function syncNativeStatus({ persistAlways = false, patch = null, session = null } = {}) {
  const reusableSession = session && !session.closed
    ? session
    : (activeNativeSession && !activeNativeSession.closed ? activeNativeSession : null);
  const status = await pingNativeHost({ session: reusableSession });
  const payload = { ...status, ...(patch || {}), updatedAt: new Date().toISOString() };
  if (persistAlways || status.permitted) {
    await updateDirSummary((summary) => ({
      native: {
        archiveCount: summary.native?.archiveCount ?? 0,
        checkedAt: summary.native?.checkedAt ?? null,
        ...payload
      }
    })).catch(() => {});
  }
  return status;
}

async function handleNativeStatus(_message, sender) {
  if (!validateTrustedUiSource(sender, { allowDetail: true })) {
    throw new Error("拒绝来自不受信任页面的本地助手状态查询。");
  }
  const status = await syncNativeStatus({ persistAlways: true });
  return { ok: true, ...status };
}

function validateRequest(message, sender) {
  if (!validateSource(sender)) throw new Error("拒绝来自非 wnACG 列表页的下载请求。");
  const aid = String(message?.aid ?? "");
  const title = String(message?.title ?? "").trim();
  if (!/^\d{1,12}$/u.test(aid)) throw new Error("漫画 aid 无效。");
  if (!title || title.length > 500) throw new Error("漫画标题无效。");
  return { aid, title, isCollection: message?.isCollection === true };
}

async function readActiveDownloads() {
  const stored = await chrome.storage.session.get(ACTIVE_KEY);
  return stored[ACTIVE_KEY] || {};
}

function mutateActiveDownloads(mutator) {
  const operation = activeWriteQueue.then(async () => {
    const active = await readActiveDownloads();
    await mutator(active);
    await chrome.storage.session.set({ [ACTIVE_KEY]: active });
    return active;
  });
  activeWriteQueue = operation.catch(() => {});
  return operation;
}

function mutateAppState(mutator) {
  const operation = stateWriteQueue.then(() => updateAppState(mutator));
  stateWriteQueue = operation.catch(() => {});
  return operation;
}

function comicNameFor(title, watches, fallbackTitle = "") {
  const matched =
    findLongestPrefixMatch(title, watches) ||
    findLongestPrefixMatch(fallbackTitle, watches);
  return String(matched?.prefix || matched?.titlePrefix || deriveComicName(title)).trim();
}

function pathComponent(value, fallback, maxBytes) {
  return truncateUtf8(sanitizeFileName(value, fallback), maxBytes) || fallback;
}

function utf8Length(value) {
  return new TextEncoder().encode(String(value ?? "")).byteLength;
}

function buildRelativePath(comicName, officialTitle, aid) {
  const folder = pathComponent(comicName, "一键下载", MAX_FOLDER_BYTES);
  const fallback = `wnacg-${aid}`;
  const initialFileBase = pathComponent(officialTitle, fallback, MAX_FILE_BASE_BYTES);
  const availableFileBytes = Math.max(
    utf8Length(fallback),
    MAX_RELATIVE_PATH_BYTES - utf8Length(folder) - 1 - utf8Length(".zip")
  );
  const fileBase =
    truncateUtf8(initialFileBase, availableFileBytes) ||
    truncateUtf8(fallback, availableFileBytes) ||
    "wnacg";
  const relativePath = `${folder}/${fileBase}.zip`;
  if (utf8Length(relativePath) <= MAX_RELATIVE_PATH_BYTES) return relativePath;

  const emergencyFileBytes = Math.max(1, MAX_RELATIVE_PATH_BYTES - utf8Length(folder) - 1 - 4);
  const emergencyFileBase = truncateUtf8(fallback, emergencyFileBytes) || "wnacg";
  return `${folder}/${emergencyFileBase}.zip`;
}

function isInvalidFilenameError(error) {
  return /invalid[ _-]?filename/iu.test(error?.message || String(error || ""));
}

async function createChromeDownload(zipUrl, relativePath) {
  await rememberFilenamePath(zipUrl, relativePath);
  try {
    const downloadPromise = chrome.downloads.download({
      url: zipUrl,
      filename: relativePath,
      conflictAction: "uniquify",
      saveAs: false
    });
    const downloadId = await downloadPromise;
    if (!Number.isInteger(downloadId)) {
      throw new Error("Chrome 未能创建下载任务。");
    }
    return downloadId;
  } catch (error) {
    await forgetFilenamePath(zipUrl, relativePath);
    throw error;
  }
}

function downloadUrlKeys(value) {
  try {
    const url = new URL(String(value));
    url.hash = "";
    // Server 1（*.wcdn.date/download?key=...）所有文件共用 /download 路径，
    // 不能把 origin+pathname 当作映射键，否则 3 路并发会互相覆盖目标相对路径。
    if (isTrustedServer1Host(url.hostname) && !url.pathname.toLowerCase().endsWith(".zip")) {
      return [url.href];
    }
    return [...new Set([url.href, `${url.origin}${url.pathname}`])];
  } catch {
    const key = String(value || "");
    return key ? [key] : [];
  }
}

async function rememberFilenamePath(url, relativePath) {
  await filenamePathsReady;
  const keys = downloadUrlKeys(url);
  for (const key of keys) desiredPathsByUrl.set(key, relativePath);
  await mutateFilenamePaths((paths) => {
    for (const key of keys) paths[key] = relativePath;
  }).catch((error) => {
    console.warn("wnACG 下载路径映射保存失败", error);
  });
}

async function forgetFilenamePath(url, relativePath) {
  await filenamePathsReady;
  // 同一 ZIP 被再次点击且两轮下载重叠时，仍在进行的任务还需要这条文件名映射。
  if ([...activeMemory.values()].some((item) =>
    item.zipUrl === url && item.relativePath === relativePath
  )) return;
  const keys = downloadUrlKeys(url);
  for (const key of keys) {
    if (desiredPathsByUrl.get(key) === relativePath) desiredPathsByUrl.delete(key);
  }
  await mutateFilenamePaths((paths) => {
    for (const key of keys) {
      if (paths[key] === relativePath) delete paths[key];
    }
  }).catch((error) => {
    console.warn("wnACG 下载路径映射清理失败", error);
  });
}

function pathMatchesRelative(actualPath, relativePath) {
  const actual = String(actualPath || "").replaceAll("\\", "/");
  const relative = String(relativePath || "").replaceAll("\\", "/").replace(/^\/+/, "");
  if (!actual || !relative) return false;
  if (actual === relative || actual.endsWith(`/${relative}`)) return true;

  // Chrome 的 uniquify 会在文件扩展名前追加 " (1)"，这仍属于同一目标路径。
  const extensionMatch = relative.match(/(\.[^./]+)$/u);
  if (!extensionMatch) return false;
  const extension = extensionMatch[1];
  const stem = relative.slice(0, -extension.length);
  const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|/)${escaped(stem)} \\(\\d+\\)${escaped(extension)}$`, "u").test(actual);
}

function readableDownloadError(errorCode) {
  const messages = {
    SERVER_FAILED: "下载服务器暂时不可用（可能为 HTTP 503），请稍后重试",
    NETWORK_FAILED: "网络连接失败，请检查代理或网络后重试",
    NETWORK_TIMEOUT: "下载连接超时，请稍后重试",
    FILE_FAILED: "Chrome 无法写入目标文件",
    USER_CANCELED: "下载已取消",
    INVALID_FILENAME: "Chrome 拒绝了下载文件名，请重试"
  };
  return messages[errorCode] || errorCode || "未知原因";
}

function readableDownloadException(error) {
  const message = error?.message || String(error || "未知原因");
  if (isInvalidFilenameError(error)) {
    return "Chrome 拒绝了下载文件名，请重试";
  }
  return message;
}

function mergeTabIds(...collections) {
  return [...new Set(
    collections
      .flatMap((collection) => [...(collection || [])])
      .filter(Number.isInteger)
  )];
}

function recordKeyFor(record) {
  return String(record?.recordKey || `album:${record?.downloadAid || record?.aid || ""}`);
}

function sourceAidFor(record) {
  return String(record?.sourceAid || record?.aid || "");
}

function recordsForSource(records, sourceAid, batchId) {
  const matching = records.filter((record) =>
    sourceAidFor(record) === String(sourceAid) && !record.supersededByCollection
  );
  const selectedBatch = batchId === undefined
    ? matching.at(-1)?.batchId || null
    : batchId || null;
  return matching.filter((record) => (record.batchId || null) === selectedBatch);
}

function sameQuickTask(record, target) {
  return recordKeyFor(record) === recordKeyFor(target) &&
    (record?.batchId || null) === (target?.batchId || null);
}

function aggregateSourceState(records) {
  if (records.length === 0) return { state: "idle", completed: 0, total: 0 };
  const expectedTotal = Math.max(
    records.length,
    ...records.map((record) => Number(record.collectionTotal) || 1)
  );
  const completed = records.filter((record) => record.status === "downloaded").length;
  if (records.some((record) => ["queued", "starting", "downloading"].includes(record.status))) {
    return { state: "downloading", completed, total: expectedTotal };
  }
  if (
    records.length >= expectedTotal &&
    records.every((record) => record.status === "downloaded")
  ) {
    return { state: "complete", completed, total: expectedTotal };
  }
  return { state: "error", completed, total: expectedTotal };
}

async function subscribeFlight(flight, tabId) {
  if (!Number.isInteger(tabId)) return;
  flight.tabIds.add(tabId);
  await mutateAppState((state) => {
    for (const record of state.quickDownloads) {
      if (sourceAidFor(record) === flight.aid && record.batchId === flight.batchId) {
        record.tabIds = mergeTabIds(record.tabIds, flight.tabIds);
      }
    }
  });
  if (flight.metadatas.size === 0) return;
  for (const [downloadId, metadata] of flight.metadatas) {
    metadata.tabIds = mergeTabIds(metadata.tabIds, flight.tabIds);
    activeMemory.set(downloadId, metadata);
  }
  await mutateActiveDownloads((active) => {
    for (const [downloadId, metadata] of flight.metadatas) {
      const item = active[String(downloadId)];
      if (item) item.tabIds = metadata.tabIds;
    }
  });
}

async function subscribeCollectionBatch(records, tabId) {
  if (!Number.isInteger(tabId)) return;
  const { sourceAid, batchId } = records[0];
  await mutateAppState((state) => {
    for (const record of state.quickDownloads) {
      if (sourceAidFor(record) === String(sourceAid) && record.batchId === batchId) {
        record.tabIds = mergeTabIds(record.tabIds, [tabId]);
      }
    }
  });
  await mutateActiveDownloads((active) => {
    for (const [id, metadata] of Object.entries(active)) {
      if (sourceAidFor(metadata) !== String(sourceAid) || metadata.batchId !== batchId) continue;
      metadata.tabIds = mergeTabIds(metadata.tabIds, [tabId]);
      if (activeMemory.has(Number(id))) activeMemory.get(Number(id)).tabIds = metadata.tabIds;
    }
  });
}

function collectionQueueKey(sourceAid, batchId) {
  return `${sourceAid}:${batchId}`;
}

function scheduleCollectionAdvance(sourceAid, batchId, readyAt) {
  const key = collectionQueueKey(sourceAid, batchId);
  clearTimeout(collectionTimers.get(key));
  const delay = Math.max(0, Number(readyAt || 0) - Date.now());
  const timer = setTimeout(() => {
    collectionTimers.delete(key);
    void advanceCollectionBatch(sourceAid, batchId).catch((error) =>
      console.error("wnACG 合集队列推进失败", error)
    );
  }, delay);
  collectionTimers.set(key, timer);
  // MV3 worker 可能在短定时器触发前被回收；alarm 作为持久保底唤醒。
  chrome.alarms?.create(`${COLLECTION_ALARM_PREFIX}${key}`, {
    when: Math.max(Date.now() + 30_000, Number(readyAt || 0))
  });
}

function advanceCollectionBatch(sourceAid, batchId) {
  const key = collectionQueueKey(sourceAid, batchId);
  if (collectionAdvances.has(key)) return collectionAdvances.get(key);
  const operation = runCollectionAdvance(sourceAid, batchId).finally(() => {
    collectionAdvances.delete(key);
  });
  collectionAdvances.set(key, operation);
  return operation;
}

async function runCollectionAdvance(sourceAid, batchId) {
  const state = await loadAppState();
  const records = recordsForSource(state.quickDownloads, sourceAid, batchId);
  if (records.some((record) => ["starting", "downloading", "failed", "paused"].includes(record.status))) return;
  const next = records.find((record) => record.status === "queued");
  if (!next) return;
  const readyAt = Number(next.readyAt || 0);
  if (readyAt > Date.now()) {
    scheduleCollectionAdvance(sourceAid, batchId, readyAt);
    return;
  }

  await mutateAppState((latest) => {
    const current = latest.quickDownloads.find((record) => sameQuickTask(record, next));
    if (current?.status === "queued") {
      current.status = "starting";
      current.startingAt = new Date().toISOString();
    }
  });
  const flight = {
    batchId,
    tabIds: new Set(mergeTabIds(...records.map((record) => record.tabIds))),
    metadatas: new Map()
  };
  try {
    await startDownloadItem({
      item: next,
      manifest: { sourceAid, total: next.collectionTotal, isCollection: true },
      request: { title: next.sourceTitle },
      comicName: next.comicName,
      flight
    });
  } catch (error) {
    await markStartFailure(next, next.comicName,
      { sourceAid, total: next.collectionTotal }, batchId, error);
    await pauseCollectionQueue(sourceAid, batchId, readableDownloadException(error));
  }
}

async function pauseCollectionQueue(sourceAid, batchId, reason) {
  const latest = await mutateAppState((state) => {
    for (const record of state.quickDownloads) {
      if (sourceAidFor(record) === String(sourceAid) && record.batchId === batchId &&
          record.status === "queued") {
        record.status = "paused";
        record.error = `前一话下载失败，剩余话数未启动：${reason}`;
      }
    }
  });
  const records = recordsForSource(latest.quickDownloads, sourceAid, batchId);
  const aggregate = aggregateSourceState(records);
  const tabIds = mergeTabIds(...records.map((record) => record.tabIds));
  for (const tabId of tabIds) {
    await chrome.tabs.sendMessage(tabId, {
      type: QUICK_DOWNLOAD_STATUS,
      aid: String(sourceAid),
      state: "error",
      message: `合集下载已暂停，已完成 ${aggregate.completed}/${aggregate.total}；再次点击将从未完成话数继续。`
    }).catch(() => {});
  }
}

function latestCollectionBatch(records, sourceAid) {
  const batches = new Map();
  records.forEach((record, index) => {
    if (sourceAidFor(record) !== String(sourceAid) || record.supersededByCollection) return;
    const batchId = String(record.batchId || "");
    if (!batchId) return;
    const batch = batches.get(batchId) || { batchId, records: [], lastIndex: index };
    batch.records.push(record);
    batch.lastIndex = index;
    batches.set(batchId, batch);
  });
  return [...batches.values()].sort((first, second) => first.lastIndex - second.lastIndex).at(-1) || null;
}

function collectionBatchNeedsResume(batch, manifest) {
  if (!batch || !batch.records.some((record) => record.isCollection)) return false;
  if (batch.records.some((record) => ["starting", "downloading"].includes(record.status))) {
    return false;
  }
  const knownKeys = new Set(batch.records.map((record) => recordKeyFor(record)));
  const hasNewChapter = manifest.items.some((item) => !knownKeys.has(recordKeyFor(item)));
  const hasInterruptedChapter = batch.records.some((record) =>
    ["failed", "paused", "queued"].includes(record.status)
  );
  return hasNewChapter || hasInterruptedChapter;
}

async function resumeCollectionBatch({ manifest, request, comicName, flight, batch }) {
  const now = new Date().toISOString();
  const batchId = batch.batchId;
  flight.batchId = batchId;
  await mutateAppState((state) => {
    const existingKeys = new Set(
      state.quickDownloads
        .filter((record) => sourceAidFor(record) === String(manifest.sourceAid) &&
          record.batchId === batchId)
        .map((record) => recordKeyFor(record))
    );
    state.quickDownloads = state.quickDownloads.map((record) => {
      if (sourceAidFor(record) !== String(manifest.sourceAid) || record.batchId !== batchId) {
        return record;
      }
      const latestItem = manifest.items.find((item) => recordKeyFor(item) === recordKeyFor(record));
      const refreshed = latestItem ? { ...record, ...latestItem } : record;
      const shouldQueue = ["failed", "paused", "queued"].includes(record.status);
      return {
        ...refreshed,
        sourceAid: manifest.sourceAid,
        sourceTitle: request.title,
        comicName,
        collectionTotal: manifest.total,
        downloadMethod: "quick",
        tabIds: mergeTabIds(record.tabIds, flight.tabIds),
        ...(shouldQueue ? {
          status: "queued",
          downloadId: null,
          actualFilePath: null,
          readyAt: 0,
          startedAt: now,
          failedAt: null,
          error: null
        } : {})
      };
    });
    for (const item of manifest.items) {
      if (existingKeys.has(recordKeyFor(item))) continue;
      state.quickDownloads.push({
        ...item,
        batchId,
        aid: item.downloadAid,
        sourceAid: manifest.sourceAid,
        sourceTitle: request.title,
        comicName,
        collectionTotal: manifest.total,
        downloadMethod: "quick",
        status: "queued",
        tabIds: mergeTabIds(flight.tabIds),
        startedAt: now,
        error: null
      });
    }
  });
  await advanceCollectionBatch(manifest.sourceAid, batchId);
  return batchId;
}

async function handleQuickDownload(message, sender) {
  const request = validateRequest(message, sender);
  const tabId = sender.tab?.id ?? null;
  const existingFlight = startFlights.get(request.aid);
  if (existingFlight) {
    await subscribeFlight(existingFlight, tabId);
    return existingFlight.promise;
  }

  const flight = {
    aid: request.aid,
    batchId: crypto.randomUUID(),
    tabIds: new Set(),
    metadatas: new Map(),
    promise: null
  };
  startFlights.set(request.aid, flight);
  if (Number.isInteger(tabId)) flight.tabIds.add(tabId);
  flight.promise = startQuickDownload(request, flight).finally(() => {
    if (startFlights.get(request.aid) === flight) startFlights.delete(request.aid);
  });
  return flight.promise;
}

async function startQuickDownload(request, flight) {
  await ensureRecovery();
  const currentState = await loadAppState();
  const currentRecords = recordsForSource(currentState.quickDownloads, request.aid);
  if (currentRecords.some((record) =>
    record.isCollection && ["queued", "starting", "downloading"].includes(record.status)
  )) {
    for (const tabId of flight.tabIds) await subscribeCollectionBatch(currentRecords, tabId);
    return { ok: true, state: "downloading", message: "该合集正在逐话下载。" };
  }
  const manifest = await resolveDownloadManifest(request);
  const initialState = await loadAppState();
  const comicName = comicNameFor(
    request.title,
    initialState.watches,
    manifest.officialTitle
  );
  const latestBatch = latestCollectionBatch(initialState.quickDownloads, manifest.sourceAid);
  if (manifest.isCollection && collectionBatchNeedsResume(latestBatch, manifest)) {
    await resumeCollectionBatch({ manifest, request, comicName, flight, batch: latestBatch });
    const resumedState = await loadAppState();
    const aggregate = aggregateSourceState(
      recordsForSource(resumedState.quickDownloads, manifest.sourceAid, flight.batchId)
    );
    return {
      ok: aggregate.state !== "error",
      state: aggregate.state,
      message: aggregate.state === "error"
        ? `合集下载失败，已完成 ${aggregate.completed}/${aggregate.total}；再次点击将从未完成话数继续。`
        : `合集将从未完成话数继续（${aggregate.completed}/${aggregate.total}）。`
    };
  }
  const now = new Date().toISOString();
  await mutateAppState((state) => {
    // 网页按钮每次点击都是新批次；旧记录仅保留为历史，不参与是否下载的判断。
    state.quickDownloads = state.quickDownloads
      .map((record) => manifest.isCollection &&
        sourceAidFor(record) === manifest.sourceAid && !record.batchId
          ? { ...record, supersededByCollection: true }
          : record)
      .concat(manifest.items.map((item) => ({
        ...item,
        batchId: flight.batchId,
        aid: item.downloadAid,
        sourceAid: manifest.sourceAid,
        sourceTitle: request.title,
        comicName,
        collectionTotal: manifest.total,
        downloadMethod: "quick",
        status: manifest.isCollection ? "queued" : "downloading",
        tabIds: mergeTabIds(flight.tabIds),
        startedAt: now,
        error: null
      })));
  });

  if (manifest.isCollection) {
    await advanceCollectionBatch(manifest.sourceAid, flight.batchId);
    const latestState = await loadAppState();
    const aggregate = aggregateSourceState(
      recordsForSource(latestState.quickDownloads, manifest.sourceAid, flight.batchId)
    );
    return {
      ok: aggregate.state !== "error",
      state: aggregate.state,
      message: aggregate.state === "error"
        ? "合集下载已暂停，再次点击将从未完成话数继续。"
        : `合集正在逐话下载（共 ${aggregate.total} 个文件）。`
    };
  }

  const results = [];
  for (const item of manifest.items) {
    try {
      results.push(await startDownloadItem({
        item,
        manifest,
        request,
        comicName,
        flight
      }));
    } catch (error) {
      await markStartFailure(item, comicName, manifest, flight.batchId, error);
      results.push({ ok: false, state: "error", message: readableDownloadException(error) });
    }
  }

  const latestState = await loadAppState();
  const aggregate = aggregateSourceState(
    recordsForSource(latestState.quickDownloads, manifest.sourceAid, flight.batchId)
  );
  const firstDownloadId = results.find((result) => Number.isInteger(result?.downloadId))?.downloadId;
  if (aggregate.state === "complete") {
    return {
      ok: true,
      state: "complete",
      downloadId: firstDownloadId,
      message: manifest.isCollection
        ? `合集 ${aggregate.total} 个文件均已下载。`
        : "该漫画已下载。"
    };
  }
  if (aggregate.state === "error") {
    return {
      ok: false,
      state: "error",
      downloadId: firstDownloadId,
      message: manifest.isCollection
        ? `合集下载失败，已完成 ${aggregate.completed}/${aggregate.total}；再次点击将从未完成话数继续。`
        : results.find((result) => result?.ok === false)?.message || "下载创建失败。"
    };
  }
  return {
    ok: true,
    state: "downloading",
    downloadId: firstDownloadId,
    message: manifest.isCollection
      ? `合集已开始下载（${aggregate.total} 个文件）。`
      : "下载已开始。"
  };
}

async function startNamedDownload({ zipUrl, comicName, title, aid }) {
  let relativePath = buildRelativePath(comicName, title, aid);
  let downloadId;
  try {
    downloadId = await createChromeDownload(zipUrl, relativePath);
  } catch (error) {
    if (!isInvalidFilenameError(error)) throw error;
    // 首选标题仍被 Chrome 拒绝时，保留漫画目录并改用只含 aid 的安全文件名重试。
    const fallbackPath = buildRelativePath(comicName, `wnacg-${aid}`, aid);
    if (fallbackPath === relativePath) throw error;
    relativePath = fallbackPath;
    downloadId = await createChromeDownload(zipUrl, relativePath);
  }
  desiredPathsByDownloadId.set(downloadId, relativePath);
  return { downloadId, relativePath };
}

async function startDownloadItem({ item, manifest, request, comicName, flight }) {
  const { downloadId, relativePath } = await startNamedDownload({
    zipUrl: item.zipUrl, comicName, title: item.title || request.title, aid: item.downloadAid
  });

  const metadata = {
    ...item,
    batchId: flight.batchId,
    aid: item.downloadAid,
    sourceAid: manifest.sourceAid,
    sourceTitle: request.title,
    comicName,
    collectionTotal: manifest.total,
    relativePath,
    tabIds: mergeTabIds(flight.tabIds)
  };
  flight.metadatas.set(downloadId, metadata);
  activeMemory.set(downloadId, metadata);
  const startedAt = new Date().toISOString();
  const setupPromise = (async () => {
    await mutateActiveDownloads((active) => {
      active[String(downloadId)] = metadata;
    });
    await mutateAppState((state) => {
      const current = state.quickDownloads.find(
        (record) => sameQuickTask(record, metadata)
      );
      const record = {
        ...(current || metadata),
        ...metadata,
        status: "downloading",
        relativePath,
        downloadId,
        startedAt,
        error: null
      };
      state.quickDownloads = current
        ? state.quickDownloads.map((entry) =>
            sameQuickTask(entry, metadata) ? record : entry
          )
        : [...state.quickDownloads, record];
      addActivity(state, "info", `已开始一键下载：${relativePath}`);
    });
  })();
  setupPromises.set(downloadId, setupPromise);
  try {
    await setupPromise;
  } finally {
    setupPromises.delete(downloadId);
  }

  const [downloadItem] = await chrome.downloads.search({ id: downloadId });
  if (downloadItem?.state === "complete" || downloadItem?.state === "interrupted") {
    return finishDownload(downloadId, downloadItem.state, downloadItem.error);
  }
  return { ok: true, state: "downloading", downloadId };
}

async function markStartFailure(item, comicName, manifest, batchId, error) {
  const message = readableDownloadException(error);
  await mutateAppState((state) => {
    const identity = { ...item, batchId };
    const current = state.quickDownloads.find(
      (record) => sameQuickTask(record, identity)
    );
    const failedAt = new Date().toISOString();
    const record = {
      ...(current || item),
      ...item,
      batchId,
      aid: item.downloadAid,
      sourceAid: manifest.sourceAid,
      comicName,
      collectionTotal: manifest.total,
      downloadMethod: "quick",
      status: "failed",
      downloadId: null,
      actualFilePath: null,
      failedAt,
      error: message
    };
    state.quickDownloads = current
      ? state.quickDownloads.map((entry) =>
          sameQuickTask(entry, identity) ? record : entry
        )
      : [...state.quickDownloads, record];
    addActivity(state, "error", `一键下载创建失败“${item.title}”：${message}`);
  });
}

function finishDownload(downloadId, stateName, errorCode = null) {
  const existing = finishPromises.get(downloadId);
  if (existing) return existing;
  const operation = finalizeDownload(downloadId, stateName, errorCode).finally(() => {
    finishPromises.delete(downloadId);
  });
  finishPromises.set(downloadId, operation);
  return operation;
}

async function finalizeDownload(downloadId, stateName, errorCode = null) {
  await setupPromises.get(downloadId)?.catch(() => {});
  const active = await readActiveDownloads();
  const metadata = activeMemory.get(downloadId) || active[String(downloadId)];
  if (!metadata) {
    return { ok: false, state: "error", downloadId, message: "未找到下载任务元数据。" };
  }

  const [downloadItem] = await chrome.downloads.search({ id: downloadId });
  const finalError = await checkFinishedDownload(downloadId, downloadItem, metadata.relativePath, stateName, errorCode);
  const completed = !finalError;

  if (completed) {
    // Chrome 下载目录可能就是漫画库。没有句柄可核验时，标记对应会话索引待刷新。
    await invalidateSessionArchive("扩展已新增本地 ZIP，请在侧栏刷新。", metadata.comicName).catch(console.warn);
  }
  const actualFilePath = downloadItem?.filename || null;
  const finalizedAt = new Date().toISOString();
  const latestState = await mutateAppState((state) => {
    const current = state.quickDownloads.find(
      (item) => sameQuickTask(item, metadata)
    );
    const alreadyFinal =
      current?.downloadId === downloadId &&
      ["downloaded", "failed"].includes(current.status);
    const record = {
      ...(current || metadata),
      aid: metadata.aid,
      batchId: metadata.batchId || null,
      recordKey: recordKeyFor(metadata),
      sourceAid: sourceAidFor(metadata),
      downloadAid: metadata.downloadAid || metadata.aid,
      comicName: metadata.comicName,
      title: metadata.title,
      relativePath: metadata.relativePath,
      actualFilePath,
      downloadId,
      downloadMethod: "quick",
      status: completed ? "downloaded" : "failed",
      downloadedAt: completed ? finalizedAt : current?.downloadedAt,
      failedAt: completed ? current?.failedAt : finalizedAt,
      error: completed ? null : `Chrome 下载中断：${finalError || "未知原因"}`
    };
    state.quickDownloads = current
      ? state.quickDownloads.map((item) =>
          sameQuickTask(item, metadata) ? record : item
        )
      : [...state.quickDownloads, record];
    if (completed) {
      state.updates = state.updates.map((item) =>
        (
          recordKeyFor(item) === recordKeyFor(metadata) ||
          isSameChapterAcrossCollections(item, metadata) ||
          (
            !item.recordKey &&
            !metadata.isCollection &&
            String(item.aid) === String(metadata.aid)
          )
        ) && ["pending", "failed"].includes(item.status)
          ? {
              ...item,
              status: "downloaded",
              selected: false,
              downloadedAt: finalizedAt,
              filePath: actualFilePath || metadata.relativePath,
              downloadMethod: "quick",
              error: null
            }
          : item
      );
    }
    if (!alreadyFinal) {
      addActivity(
        state,
        completed ? "success" : "error",
        completed
          ? `一键下载完成：${actualFilePath || metadata.relativePath}`
          : `一键下载失败“${metadata.title}”：${finalError || "未知原因"}`
      );
    }
    if (metadata.isCollection) {
      const queue = state.quickDownloads.filter((item) =>
        sourceAidFor(item) === sourceAidFor(metadata) && item.batchId === metadata.batchId
      );
      const next = queue.find((item) => item.status === "queued");
      if (next && completed) {
        // 从前一话真正结束的时刻起等待一秒，而非从创建 Chrome 任务起计时。
        next.readyAt = Date.now() + COLLECTION_CHAPTER_INTERVAL_MS;
      } else if (!completed) {
        for (const item of queue.filter((entry) => entry.status === "queued")) {
          item.status = "paused";
          item.error = `前一话下载失败，剩余话数未启动：${finalError}`;
        }
      }
    }
  });

  const aggregate = aggregateSourceState(
    recordsForSource(latestState.quickDownloads, sourceAidFor(metadata), metadata.batchId)
  );
  const isLatestBatch = recordsForSource(
    latestState.quickDownloads, sourceAidFor(metadata)
  ).some((record) => sameQuickTask(record, metadata));
  const isCollection = Boolean(metadata.isCollection || aggregate.total > 1);
  const message = aggregate.state === "complete"
    ? isCollection
      ? `合集下载完成，共 ${aggregate.total} 个文件。`
      : "下载完成。"
    : aggregate.state === "error"
      ? isCollection
        ? `合集下载失败，已完成 ${aggregate.completed}/${aggregate.total}；再次点击将从未完成话数继续。`
        : `下载失败：${finalError || "未知原因"}`
      : `正在下载（${aggregate.completed}/${aggregate.total}）。`;
  const tabIds = mergeTabIds(
    metadata.tabIds,
    startFlights.get(sourceAidFor(metadata))?.tabIds
  );
  if (isLatestBatch && (aggregate.state === "complete" || aggregate.state === "error")) {
    for (const tabId of tabIds) {
      await chrome.tabs.sendMessage(tabId, {
        type: QUICK_DOWNLOAD_STATUS,
        aid: sourceAidFor(metadata),
        state: aggregate.state,
        message
      }).catch(() => {});
    }
  }
  activeMemory.delete(downloadId);
  desiredPathsByDownloadId.delete(downloadId);
  if (metadata.zipUrl) await forgetFilenamePath(metadata.zipUrl, metadata.relativePath);
  await mutateActiveDownloads((latest) => {
    delete latest[String(downloadId)];
  });
  if (metadata.isCollection && completed) {
    const next = recordsForSource(
      latestState.quickDownloads, sourceAidFor(metadata), metadata.batchId
    ).find((item) => item.status === "queued");
    if (next) scheduleCollectionAdvance(sourceAidFor(metadata), metadata.batchId, next.readyAt);
  }
  return {
    ok: completed,
    state: aggregate.state === "downloading"
      ? "downloading"
      : completed ? "complete" : "error",
    downloadId,
    message
  };
}

async function checkFinishedDownload(id, item, relativePath, state, errorCode) {
  let error;
  if (state !== "complete") error = readableDownloadError(errorCode);
  else if (!item) error = "未找到已完成的下载任务";
  else if (!isAllowedDownloadUrl(item.finalUrl || item.url)) error = "最终下载域名不受信任";
  else if (item.mime && !/(zip|octet-stream)/iu.test(item.mime)) error = `文件类型不是 ZIP（${item.mime.toLowerCase()}）`;
  else if (Number(item.fileSize) === 0) error = "下载文件为空";
  else if (!pathMatchesRelative(item.filename, relativePath)) error = `实际保存路径不符合预期：${item.filename}`;
  if (!error || !item?.filename || item.exists === false) return error;
  try {
    await chrome.downloads.removeFile(id);
    return `${error}；失败文件已删除`;
  } catch {
    return `${error}；自动删除失败，请手动删除 ${item.filename}`;
  }
}

async function markRecoveryFailure(record, reason) {
  await mutateAppState((state) => {
    const current = state.quickDownloads.find(
      (item) => sameQuickTask(item, record)
    );
    if (!current || !["downloading", "starting"].includes(current.status)) return;
    current.status = "failed";
    current.failedAt = new Date().toISOString();
    current.error = reason;
    addActivity(state, "error", `一键下载恢复失败“${current.title}”：${reason}`);
  });
}

async function recoverQuickDownloads() {
  await filenamePathsReady;
  const [active, state] = await Promise.all([readActiveDownloads(), loadAppState()]);
  const records = new Map();
  for (const [id, metadata] of Object.entries(active)) {
    const downloadId = Number(id);
    if (Number.isInteger(downloadId)) records.set(downloadId, metadata);
  }
  for (const record of state.quickDownloads.filter((item) => item.status === "downloading")) {
    if (!Number.isInteger(record.downloadId)) {
      await markRecoveryFailure(record, "浏览器重启后缺少下载任务编号。");
      if (record.isCollection) {
        // 同步暂停同批次余下 queued 子话，防止合集因 [failed, queued] 组合陷入不可续传死锁。
        await pauseCollectionQueue(
          sourceAidFor(record),
          record.batchId,
          "浏览器重启后缺少下载任务编号"
        );
      }
      continue;
    }
    const previous = records.get(record.downloadId) || {};
    records.set(record.downloadId, {
      ...record,
      ...previous,
      aid: String(record.aid),
      recordKey: recordKeyFor(record),
      sourceAid: sourceAidFor(record),
      tabIds: mergeTabIds(previous.tabIds)
    });
  }

  // 创建任务到保存下载 ID 之间若 worker 重启，不能盲目重提交同一 ZIP。
  for (const record of state.quickDownloads.filter((item) => item.status === "starting")) {
    await markRecoveryFailure(record, "下载启动时后台重启，无法安全确认任务编号；请重新点击合集按钮。");
    if (record.isCollection) {
      await pauseCollectionQueue(sourceAidFor(record), record.batchId,
        "下载启动状态无法确认");
    }
  }

  for (const [downloadId, metadata] of records) {
    activeMemory.set(downloadId, metadata);
    if (metadata.relativePath) {
      desiredPathsByDownloadId.set(downloadId, metadata.relativePath);
      if (metadata.zipUrl) {
        for (const key of downloadUrlKeys(metadata.zipUrl)) {
          desiredPathsByUrl.set(key, metadata.relativePath);
        }
      }
    }
    let item;
    try {
      [item] = await chrome.downloads.search({ id: downloadId });
    } catch {
      item = null;
    }
    if (item?.state === "in_progress") {
      await mutateActiveDownloads((latest) => {
        latest[String(downloadId)] = metadata;
      });
    } else {
      await finishDownload(
        downloadId,
        item?.state === "complete" ? "complete" : "interrupted",
        item?.error || "浏览器重启后未找到下载任务"
      );
    }
  }
  const recovered = await loadAppState();
  const latestCollections = new Map();
  for (const record of recovered.quickDownloads) {
    if (record.isCollection && record.batchId) {
      latestCollections.set(sourceAidFor(record), record.batchId);
    }
  }
  for (const [sourceAid, batchId] of latestCollections) {
    await advanceCollectionBatch(sourceAid, batchId);
  }
}

function ensureRecovery() {
  if (!recoveryPromise) {
    recoveryPromise = recoverQuickDownloads().catch((error) => {
      recoveryPromise = null;
      throw error;
    });
  }
  return recoveryPromise;
}

async function quickDownloadStates(message, sender) {
  if (!validateSource(sender)) throw new Error("拒绝来自非 wnACG 列表页的状态请求。");
  const aids = [...new Set((message?.aids || []).map(String))]
    .filter((aid) => /^\d{1,12}$/u.test(aid))
    .slice(0, 200);
  await ensureRecovery();
  const state = await loadAppState();
  const result = {};
  for (const aid of aids) {
    const records = recordsForSource(state.quickDownloads, aid);
    const aggregate = aggregateSourceState(records);
    if (aggregate.state !== "idle") {
      result[aid] = aggregate.state;
    }
  }
  return { ok: true, states: result };
}

/**
 * 从 wnACG 页面浮窗唤起 Chrome 原生 Side Panel。
 * 关键不变量：chrome.sidePanel.open() 必须在 onMessage 监听器的同步调用栈内、
 * 任何 await 之前立即执行，否则 Chrome 会立刻丢失用户手势激活态并抛出异常。
 */
function handleOpenSidePanel(message, sender) {
  if (!validateSource(sender)) {
    return Promise.reject(new Error("拒绝来自非 wnACG 列表页的侧栏打开请求。"));
  }
  const windowId = sender?.tab?.windowId;
  if (!Number.isInteger(windowId) || windowId < 0) {
    return Promise.reject(new Error("缺少展开侧栏所需的窗口标识。"));
  }
  if (typeof chrome.sidePanel?.open !== "function") {
    return Promise.reject(new Error("当前 Chrome 版本不支持自动展开侧栏。"));
  }

  // 必须在 onMessage 的同步栈打开侧栏，等打开成功后才能发布可执行的意图。
  const openPromise = chrome.sidePanel.open({ windowId });
  const rawIntent = String(message?.intent || "manage").trim();
  const intentPayload = {
    requestId: crypto.randomUUID(),
    windowId,
    intent: ALLOWED_SIDE_PANEL_INTENTS.has(rawIntent) ? rawIntent : "manage",
    prefix: String(message?.prefix || "").trim().slice(0, 180),
    sourceTabId: sender.tab.id,
    createdAt: Date.now()
  };
  return openPromise.then(async () => {
    await withPanelIntents((intents, save) => save([
      ...intents.filter(isFreshPanelIntent), intentPayload
    ]));
    void chrome.runtime.sendMessage({ type: SIDE_PANEL_INTENT_MESSAGE, ...intentPayload }).catch(() => {});
    return { ok: true, windowId };
  });
}

async function parseScanAlbums(html, { baseUrl }) {
  const path = "offscreen.html";
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL(path)]
  });
  if (!contexts.length) {
    await chrome.offscreen.createDocument({
      url: path, reasons: [chrome.offscreen.Reason.DOM_PARSER],
      justification: "使用 DOMParser 从已取得的站点 HTML 提取漫画列表。"
    });
  }
  const result = await chrome.runtime.sendMessage({ type: "WNACG_PARSE_SCAN_ALBUMS", html, baseUrl });
  if (!result || result.error) throw new WnacgParseError(result?.error || "离屏解析未返回结果。");
  return result.albums;
}

async function getSessionScanStatus(_message, sender) {
  if (!validateTrustedUiSource(sender, { allowDetail: true })) throw new Error("拒绝来自非 wnACG 列表页的状态请求。");
  // 状态查询只观察扫描锁，避免与真实 Check 争抢。摘要锁防止覆盖刚发布的进度。
  await updateDirSummary(async (summary) => {
    if ((!summary.backgroundScan?.busy && !summary.panelScan) || await isScanLocked()) return null;
    const interruptedPanel = summary.panelScan;
    return {
      panelScan: false,
      ...(interruptedPanel ? { panelBusy: false, panelBusyText: "", panelProgress: EMPTY_PROGRESS } : {}),
      backgroundScan: { busy: false, error: summary.backgroundScan?.kind === "download"
        ? "上次浮窗下载已中断，请核对目标目录或下载记录后重试。" : "上次检查已中断，请重新检查。" },
      busy: !interruptedPanel && Boolean(summary.panelBusy),
      busyText: interruptedPanel ? "" : summary.panelBusyText || "",
      progress: interruptedPanel ? EMPTY_PROGRESS : summary.panelProgress || EMPTY_PROGRESS
    };
  });
  const [{ snapshot, directoryRevision }, native] = await Promise.all([
    readSessionArchive(),
    syncNativeStatus()
  ]);
  const ready = Boolean(restoreArchiveIndex(snapshot, directoryRevision));
  return {
    ok: true,
    sessionIndexReady: ready,
    sessionIndexBuiltAt: ready ? snapshot.builtAt : null,
    sessionCoveredPrefixes: ready ? snapshot.coveredPrefixes : [],
    sessionArchiveCount: ready ? snapshot.archiveCount : 0,
    native
  };
}

async function handleBackgroundScan(_message, sender) {
  if (!validateTrustedUiSource(sender, { allowDetail: true })) throw new Error("拒绝来自非 wnACG 列表页的检查请求。");
  return withScanLock(async () => {
    const [state, { snapshot, directoryRevision }, native] = await Promise.all([
      loadAppState(), readSessionArchive(), syncNativeStatus()
    ]);
    const watches = state.watches.filter((watch) => watch.enabled);
    if (!watches.length) return { ok: false, state: "no_enabled_watches", message: "请先添加并启用至少一个关注项。" };

    // Native Host 已连接但卷未挂载时，明确报错提醒连接外置盘，绝不静默退回或误建目录。
    if (native.connected && !native.mounted) {
      const message = native.error || "外置盘未挂载，请先连接目标磁盘。";
      await setBackgroundScan(false, { error: message });
      return { ok: false, state: "native_unmounted", message };
    }

    const useNative = Boolean(native.connected && native.mounted);
    const archiveIndex = useNative ? null : restoreArchiveIndex(snapshot, directoryRevision, watches);
    if (!useNative && !archiveIndex) {
      return { ok: false, state: restoreArchiveIndex(snapshot, directoryRevision)
        ? "session_index_uncovered" : "session_index_missing" };
    }

    let reason = "";
    try {
      await setBackgroundScan(true, {
        progress: { ...EMPTY_PROGRESS, label: useNative ? "正在读取本地漫画库…" : "正在后台检查更新…" }
      });
      const resolvedIndex = useNative
        ? await scanArchivesViaNative(watches.map((watch) => watch.prefix))
        : archiveIndex;
      if (useNative) {
        let archiveCount = 0;
        for (const list of resolvedIndex.values()) archiveCount += list.length;
        await updateDirSummary((summary) => ({
          native: { ...(summary.native || native), archiveCount, checkedAt: new Date().toISOString() }
        })).catch(() => {});
      }
      const result = await runUpdateScan({
        watches,
        sourceTabId: sender.tab?.id,
        archiveIndex: resolvedIndex,
        parseAlbums: parseScanAlbums,
        findRecordedDownload: useNative
          ? undefined
          : (comicName, title, aid) => findSessionDownload(snapshot, comicName, title, aid),
        report: (current, total, label) => setBackgroundScan(true, { progress: { current, total, label } }),
        commit: useNative
          ? (mutator) => updateAppState(mutator)
          : (mutator) => withCurrentSessionArchive(snapshot, () => updateAppState(mutator))
      });
      return {
        ok: true,
        ...(useNative ? { backend: "native" } : {}),
        totalAdded: result.totalAdded,
        incomplete: result.incomplete,
        collectionErrors: result.collectionErrors
      };
    } catch (error) {
      reason = readableDownloadException(error);
      return { ok: false, state: "error", message: reason };
    } finally {
      await setBackgroundScan(false, { error: reason });
    }
  });
}

const FLOATING_REPLACEMENT_NOTICE = "已保存至 Chrome 默认下载目录，未自动删除旧版 ZIP";
const isActionableUpdate = ({ status }) => status === "pending" || status === "failed";
const isSameFloatingVersion = (first, second) => isSameVersionEquivalentUpdate(first, second) &&
  parseUncensoredVersion(first.title, first.comicName).uncensored ===
  parseUncensoredVersion(second.title, second.comicName).uncensored;

async function resolveTrustedZipItem(record, manifests) {
  const aid = String(record.downloadAid || record.aid);
  const sourceAid = record.isCollection ? sourceAidFor(record) : aid;
  if (!/^\d{1,12}$/u.test(aid) || !/^\d{1,12}$/u.test(sourceAid)) throw new Error("漫画 aid 无效。");
  // 合集子话按本轮父清单刷新链接，始终只下载被选中的子 ZIP。
  if (!manifests.has(sourceAid)) {
    manifests.set(sourceAid, resolveDownloadManifest({ aid: sourceAid,
      title: record.isCollection ? record.comicName : record.title, isCollection: record.isCollection }));
  }
  const manifest = await manifests.get(sourceAid);
  const item = manifest.items.find((entry) => entry.recordKey === recordKeyFor(record));
  if (!item || !isAllowedDownloadUrl(item.zipUrl)) throw new Error("未找到受信任的章节 ZIP 链接，请重新检查更新。");
  const parsedUrl = new URL(item.zipUrl);
  if (parsedUrl.username || parsedUrl.password || (parsedUrl.port && parsedUrl.port !== "443")) {
    throw new Error("章节 ZIP 链接包含不受支持的端口或认证信息。");
  }
  return { aid, item };
}

async function resolveServer1SignedUrl(item, record) {
  if (!item?.server1FileKey) return null;
  const signed = await requestServer1DownloadUrl({
    fileKey: item.server1FileKey,
    fileName: item.server1FileName || `${record.title}.zip`,
    workerApi: item.server1WorkerApi
  });
  return signed.ok ? signed.url : null;
}

/** 经由 Chrome Service Worker fetch（沿用浏览器/Surge 代理）将指定 ZIP 链接流式写入 Native Host。 */
async function streamZipUrlViaNative(targetUrl, { aid, record, nativeSession, replacement, onProgress, isServer1 }) {
  return floatingZipScheduler.run(
    targetUrl,
    async ({ host }) => {
      const { response, reader, initialChunks } = await openValidatedZipStream(targetUrl, {
        host,
        allowFallback: isServer1,
        allowRetry: !isServer1
      });
      try {
        const encoding = (response.headers.get("content-encoding") || "").trim().toLowerCase();
        const rawLength = Number(response.headers.get("content-length"));
        const expectedBytes = (!encoding || encoding === "identity") && Number.isSafeInteger(rawLength) && rawLength > 0
          ? rawLength
          : null;

        // 一旦进入 streamZipToNative（已校验 PK\x03\x04 并开始 writeZip.begin/chunk），
        // 任何中途断流均自动 abort 清理 .part 且直接报错，绝不重试或降级二次落盘。
        const saved = await streamZipToNative({
          comicName: record.comicName,
          title: record.title,
          aid,
          expectedBytes,
          replacement: replacement || null,
          initialChunks
        }, reader, onProgress, { session: nativeSession });

        return {
          downloadAid: aid,
          comicName: record.comicName,
          title: record.title,
          savedFileName: saved.fileName,
          savedRelativePath: saved.relativePath,
          bytesWritten: saved.bytesWritten,
          replacedFilePath: saved.replacedFilePath || null,
          replacementCleanupError: saved.replacementCleanupError || null
        };
      } catch (error) {
        try { reader.releaseLock(); } catch {}
        await response.body?.cancel?.().catch(() => {});
        throw error;
      }
    },
    isServer1 ? { maxRetries: 0 } : {}
  );
}

/** Server 1 优先 + 写前自动无缝降级 Server 2 兜底（Native Host 路径）。 */
async function downloadZipViaNative(record, manifests, nativeSession, { replacement, onProgress } = {}) {
  const { aid, item } = await resolveTrustedZipItem(record, manifests);
  const server1Url = await resolveServer1SignedUrl(item, record);
  if (server1Url) {
    try {
      return await streamZipUrlViaNative(server1Url, {
        aid, record, nativeSession, replacement, onProgress, isServer1: true
      });
    } catch (error) {
      if (!isPreWriteFallbackError(error)) throw error;
    }
  }
  return streamZipUrlViaNative(item.zipUrl, {
    aid, record, nativeSession, replacement, onProgress, isServer1: false
  });
}

async function downloadSingleFloatingZipUrl(targetUrl, { aid, record, isServer1 }) {
  return floatingZipScheduler.run(
    targetUrl,
    async ({ host }) => {
      let downloadId;
      let relativePath;
      try {
        ({ downloadId, relativePath } = await startNamedDownload({
          zipUrl: targetUrl, comicName: record.comicName, title: record.title, aid
        }));
      } catch (error) {
        if (isServer1) {
          throw createPreWriteFallbackError(error?.message || "Server 1 下载启动失败。", { host, cause: error });
        }
        throw error;
      }
      try {
        // 先登记终态监听，再查询 Chrome，兼容下载在返回 ID 前已经完成的情况。
        const terminal = new Promise((resolve, reject) => {
          floatingDownloadWaiters.set(downloadId, resolve);
          chrome.downloads.search({ id: downloadId }).then(([current]) => {
            if (!current || ["complete", "interrupted"].includes(current.state)) {
              resolve({ state: current?.state, error: current?.error || (current ? null : "未找到下载任务") });
            }
          }, reject);
        });
        const { state, error } = await terminal;
        const [completed] = await chrome.downloads.search({ id: downloadId });
        const reason = await checkFinishedDownload(downloadId, completed, relativePath, state, error);
        if (reason) {
          const receivedBytes = Number(completed?.bytesReceived) || 0;
          if (isServer1) {
            // 仅在尚未收到有效字节且非用户取消前允许自动降级 Server 2；
            // 已收到字节后中断绝不重试或静默二次落盘。
            if (state === "interrupted" && error !== "USER_CANCELED" && receivedBytes <= 0) {
              throw createPreWriteFallbackError(reason, { host, code: error });
            }
            throw new Error(reason);
          }
          if (state === "interrupted" && error === "SERVER_FAILED") {
            const suffixIndex = reason.indexOf("；");
            const suffix = suffixIndex >= 0 ? reason.slice(suffixIndex) : "";
            const hostMessage = formatServerFailedError(host, suffix);
            // 仅在尚未收到有效数据前触发退避重试，避免中途断流导致半成品脏写。
            if (!(receivedBytes > 0)) {
              throw createRetryableZipError({ message: hostMessage, code: "SERVER_FAILED", host });
            }
            throw new Error(hostMessage);
          }
          throw new Error(reason);
        }
        const savedFileName = completed.filename.split(/[/\\]/u).at(-1);
        return {
          downloadAid: aid, comicName: record.comicName, title: record.title, savedFileName,
          savedRelativePath: `${relativePath.split("/")[0]}/${savedFileName}`
        };
      } finally {
        floatingDownloadWaiters.delete(downloadId);
        desiredPathsByDownloadId.delete(downloadId);
        await forgetFilenamePath(targetUrl, relativePath);
      }
    },
    isServer1 ? { maxRetries: 0 } : {}
  );
}

/** Server 1 优先 + 写前自动无缝降级 Server 2 兜底（Chrome Downloads 路径）。 */
async function downloadFloatingZip(record, manifests) {
  const { aid, item } = await resolveTrustedZipItem(record, manifests);
  const server1Url = await resolveServer1SignedUrl(item, record);
  if (server1Url) {
    try {
      return await downloadSingleFloatingZipUrl(server1Url, { aid, record, isServer1: true });
    } catch (error) {
      if (!isPreWriteFallbackError(error)) throw error;
    }
  }
  return downloadSingleFloatingZipUrl(item.zipUrl, { aid, record, isServer1: false });
}

async function handleFloatingBatchDownload({ recordKeys, mode }, sender) {
  if (!validateTrustedUiSource(sender, { allowDetail: true })) throw new Error("拒绝来自非 wnACG 列表页的下载请求。");
  if (!["selected", "retry"].includes(mode) || !Array.isArray(recordKeys) ||
      !recordKeys.every((key) => typeof key === "string" && /^(?:album:\d+|bundle:\d+:\d+)$/u.test(key))) {
    throw new Error("请指定有效的章节键和下载模式。");
  }
  return withScanLock(async () => {
    const storedSummary = await chrome.storage.local.get(DIR_SUMMARY_KEY);
    const summary = storedSummary[DIR_SUMMARY_KEY];
    if (summary?.panelBusy && !summary.panelScan) return { ok: false, state: "scan_busy" };

    let nativeSession = null;
    // 下载期间可能长时间没有事件，定期调用扩展 API 避免 Worker 因空闲退出。
    const keepAlive = setInterval(() => void chrome.runtime.getPlatformInfo().catch(() => {}), 20_000);
    let scanningStarted = false;
    try {
      // 提前建立单个活跃 Native 会话并供本轮 ping 与整批并发下载复用，避免额外拉起进程撞上 lockf。
      if (await hasNativeMessagingPermission()) {
        try {
          nativeSession = openNativeSession();
          activeNativeSession = nativeSession;
        } catch {
          nativeSession = null;
        }
      }
      const native = await syncNativeStatus({ session: nativeSession });

      // Native Host 已连接但卷未挂载或不可写时，明确报错，不静默降级写入 Chrome 默认下载目录。
      if (native.connected && !native.mounted) {
        return { ok: false, state: "native_unmounted", message: native.error || "外置盘未挂载，请先连接目标磁盘。" };
      }
      if (native.connected && !native.writable) {
        return { ok: false, state: "native_not_writable", message: "本地助手目标目录不可写，请检查磁盘权限。" };
      }
      const useNative = Boolean(native.connected && native.mounted && native.writable);
      if (!useNative && nativeSession) {
        if (activeNativeSession === nativeSession) activeNativeSession = null;
        nativeSession.close();
        nativeSession = null;
      }

      const { updates } = await loadAppState();
      const keys = [...new Set(recordKeys)];
      const anchors = [];
      const modeAllows = mode === "retry" ? ({ status }) => status === "failed" : isActionableUpdate;
      for (const key of keys) {
        const anchor = updates.find((record) => recordKeyFor(record) === key && modeAllows(record));
        if (anchor && !anchors.some((record) => isSameFloatingVersion(record, anchor))) anchors.push(anchor);
      }
      const result = {
        ok: true,
        ...(useNative ? { backend: "native" } : {}),
        succeeded: 0,
        failed: 0,
        skipped: keys.length - anchors.length,
        hasReplacementNotice: false
      };
      if (!anchors.length) return result;

      const manifests = new Map();
      const nativeScanCache = new Map();
      const comicSerialQueues = new Map();
      const runComicSerial = (comicName, task) => {
        const queueKey = String(comicName || "").trim();
        const prev = comicSerialQueues.get(queueKey) || Promise.resolve();
        const next = prev.catch(() => {}).then(task);
        const tail = next.catch(() => {});
        comicSerialQueues.set(queueKey, tail);
        tail.finally(() => {
          if (comicSerialQueues.get(queueKey) === tail) comicSerialQueues.delete(queueKey);
        });
        return next;
      };

      const totalCount = anchors.length;
      const inFlight = new Map();
      let completedCount = 0;
      let lastProgressAt = 0;
      const buildProgressSnapshot = () => {
        const activeCount = inFlight.size;
        let label;
        if (activeCount === 1) {
          const [only] = inFlight.values();
          const pct = only.total ? ` (${Math.min(100, Math.round((only.written / only.total) * 100))}%)` : "";
          label = `正在下载 1 项（已完成 ${completedCount}/${totalCount}）· ${only.title}${pct}`;
        } else if (activeCount > 1) {
          label = `正在下载 ${activeCount} 项（已完成 ${completedCount}/${totalCount}）`;
        } else {
          label = `正在下载（已完成 ${completedCount}/${totalCount}）`;
        }
        return { current: completedCount, total: totalCount, label };
      };
      const reportProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < NATIVE_PROGRESS_THROTTLE_MS) return Promise.resolve();
        lastProgressAt = now;
        scanningStarted = true;
        return setBackgroundScan(true, { kind: "download", progress: buildProgressSnapshot() }).catch(() => {});
      };

      const processAnchor = async (anchor) => {
        let primary = null;
        let replacementFlag = false;
        const previousStatuses = new Map();
        // 在状态写锁内原子校验并先标为 downloading，避免同版本被并发重复领取。
        await updateAppState((state) => {
          const group = state.updates.filter((record) => isSameFloatingVersion(record, anchor));
          const [candidate] = reconcileEquivalentChapterUpdates(group);
          if (!candidate || !isActionableUpdate(candidate) || !group.some((record) =>
            recordKeyFor(record) === recordKeyFor(anchor) && modeAllows(record))) {
            return;
          }
          primary = candidate;
          replacementFlag = group.some((record) => record.replacement || record.replaces);
          state.updates = state.updates.map((record) => {
            if (!isSameFloatingVersion(record, primary) || !isActionableUpdate(record)) return record;
            previousStatuses.set(recordKeyFor(record), record.status);
            return { ...record, status: "downloading", error: null };
          });
        });
        if (!primary) {
          result.skipped += 1;
          completedCount += 1;
          return;
        }

        const flightKey = recordKeyFor(primary);
        inFlight.set(flightKey, { title: primary.title, written: 0, total: 0 });
        await reportProgress(true);

        let saved;
        try {
          if (useNative) {
            const runNativeDownload = async () => {
              let nativeReplacement = null;
              if (replacementFlag) {
                if (!nativeScanCache.has(primary.comicName)) {
                  nativeScanCache.set(primary.comicName, await scanArchivesViaNative([primary.comicName], { session: nativeSession }));
                }
                const candidate = findUncensoredReplacement(nativeScanCache.get(primary.comicName), primary.comicName, primary.title);
                if (candidate && Number.isSafeInteger(candidate.size) && Number.isFinite(candidate.lastModified)) {
                  nativeReplacement = {
                    relativePath: candidate.relativePath,
                    size: candidate.size,
                    mtimeMs: candidate.lastModified
                  };
                }
              }
              const done = await downloadZipViaNative(primary, manifests, nativeSession, {
                replacement: nativeReplacement,
                onProgress: ({ written, total }) => {
                  const entry = inFlight.get(flightKey);
                  if (!entry) return;
                  entry.written = written;
                  entry.total = total;
                  void reportProgress(false);
                }
              });
              // 每次发布新文件或删除旧档后失效该漫画的扫描缓存，确保后续洗版基于最新磁盘状态校验。
              nativeScanCache.delete(primary.comicName);
              return done;
            };
            saved = replacementFlag
              ? await runComicSerial(primary.comicName, runNativeDownload)
              : await runNativeDownload();
          } else {
            saved = await downloadFloatingZip(primary, manifests);
          }
        } catch (error) {
          const reason = readableDownloadException(error);
          await updateAppState((state) => {
            state.updates = state.updates.map((record) => {
              if (!isSameFloatingVersion(record, primary)) return record;
              const prevStatus = previousStatuses.get(recordKeyFor(record));
              if (record.status !== "downloading" && !modeAllows(record)) return record;
              const shouldFail = prevStatus ? modeAllows({ status: prevStatus }) : modeAllows(record);
              if (shouldFail) {
                return { ...record, status: "failed", failedAt: new Date().toISOString(), error: reason };
              }
              return { ...record, status: prevStatus || "pending", error: null };
            });
            addActivity(state, "error", `${useNative ? "本地助手" : "浮窗"}下载失败“${primary.title}”：${reason}`);
          });
          result.failed += 1;
          inFlight.delete(flightKey);
          completedCount += 1;
          await reportProgress(true);
          return;
        }

        const cleanupError = useNative ? (saved.replacementCleanupError || null) : null;
        const replacedPath = useNative ? (saved.replacedFilePath || null) : null;
        await updateAppState((state) => {
          const downloadedAt = new Date().toISOString();
          const { savedRelativePath, savedFileName } = saved;
          state.updates = state.updates.map((record) => isSameFloatingVersion(record, primary) &&
            (record.status === "downloading" || isActionableUpdate(record)) ? {
              ...record,
              status: "downloaded",
              selected: false,
              error: null,
              downloadedAt,
              downloadMethod: useNative ? "native-host" : "floating-chrome",
              filePath: savedRelativePath,
              savedRelativePath,
              savedFileName,
              ...(replacedPath ? { replacedFilePath: replacedPath, replacementCleanupError: null, replacement: null } : {}),
              ...(cleanupError ? { replacementCleanupError: cleanupError } : {})
            } : record);
          if (useNative) {
            const extra = replacedPath
              ? `，已安全删除旧版 ${replacedPath}`
              : cleanupError
                ? `；但保留旧版：${cleanupError}`
                : "";
            addActivity(state, cleanupError ? "warning" : "success", `本地助手写入完成：${savedRelativePath}${extra}`);
          } else {
            addActivity(state, replacementFlag ? "warning" : "success",
              `浮窗下载完成：${savedRelativePath}${replacementFlag ? `。${FLOATING_REPLACEMENT_NOTICE}。` : ""}`);
          }
        });
        if (!useNative) {
          await rememberSessionDownload(saved).catch(async (error) => {
            await updateAppState((state) => addActivity(state, "warning", `会话下载索引写入失败：${readableDownloadException(error)}`));
          });
        }
        result.succeeded += 1;
        result.hasReplacementNotice ||= useNative ? Boolean(cleanupError) : replacementFlag;
        inFlight.delete(flightKey);
        completedCount += 1;
        await reportProgress(true);
      };

      let nextIndex = 0;
      const workerCount = Math.min(FLOATING_BATCH_CONCURRENCY, anchors.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (true) {
          const currentIndex = nextIndex;
          nextIndex += 1;
          if (currentIndex >= anchors.length) break;
          await processAnchor(anchors[currentIndex]);
        }
      }));
      return result;
    } finally {
      if (activeNativeSession === nativeSession) activeNativeSession = null;
      nativeSession?.close();
      clearInterval(keepAlive);
      if (scanningStarted) await setBackgroundScan(false);
    }
  });
}

async function handleBackgroundAddWatch({ prefix: value }, sender) {
  if (!validateTrustedUiSource(sender, { allowDetail: true })) throw new Error("拒绝来自非 wnACG 列表页或详情页的关注请求。");
  const prefix = typeof value === "string" ? value.trim() : "";
  if (!prefix || prefix.length > 500) throw new Error("请输入有效的漫画标题前缀。");
  return withScanLock(async () => {
    const [{ watches }, native] = await Promise.all([loadAppState(), syncNativeStatus()]);
    requireNewWatchPrefix(watches, prefix);
    if (native.connected && !native.mounted) {
      throw new Error(native.error || "外置盘未挂载，请先连接目标磁盘。");
    }
    const useNative = Boolean(native.connected && native.mounted);
    const report = (current, total, label) => setBackgroundScan(true, { kind: "watch", progress: { current, total, label } });
    try {
      await report(0, 0, "正在建立关注基线…");
      // 只读取发送消息的标签页，忽略消息中可伪造的 sourceTabId。
      const snapshot = await readPageSnapshot(sender.tab?.id).catch(() => null);
      const prepared = await prepareWatch({ prefix, snapshot, parseAlbums: parseScanAlbums, report });
      if (useNative) {
        const nativeIndex = await scanArchivesViaNative([prepared.watch.prefix]);
        let totalAdded;
        await updateAppState((latest) => {
          totalAdded = applyPreparedWatch(latest, prepared, {
            findLocalArchive: (...args) => findLocalArchive(nativeIndex, ...args),
            findLocalReplacement: (...args) => findUncensoredReplacement(nativeIndex, ...args)
          });
        });
        return { ok: true, backend: "native", totalAdded, sessionIndexNeedsRefresh: false };
      }
      const { snapshot: archive, directoryRevision } = await readSessionArchive();
      const index = restoreArchiveIndex(archive, directoryRevision, [prepared.watch]);
      const lookups = {
        ...(index ? {
          findLocalArchive: (...args) => findLocalArchive(index, ...args),
          findLocalReplacement: (...args) => findUncensoredReplacement(index, ...args)
        } : {}),
        findRecordedDownload: (...args) => findSessionDownload(archive, ...args)
      };
      let totalAdded;
      const commit = () => updateAppState((latest) => {
        totalAdded = applyPreparedWatch(latest, prepared, lookups);
      });
      if (index) await withCurrentSessionArchive(archive, commit);
      else await commit();
      return { ok: true, totalAdded, sessionIndexNeedsRefresh: !index };
    } finally {
      await setBackgroundScan(false);
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message?.type === QUICK_DOWNLOAD
    ? handleQuickDownload
    : message?.type === QUICK_DOWNLOAD_STATES
      ? quickDownloadStates
      : message?.type === OPEN_SIDE_PANEL
        ? handleOpenSidePanel
        : message?.type === NATIVE_STATUS
          ? handleNativeStatus
          : message?.type === "WNACG_BACKGROUND_SCAN" ? handleBackgroundScan
            : message?.type === "WNACG_GET_SESSION_SCAN_STATUS" ? getSessionScanStatus
              : message?.type === "WNACG_FLOATING_BATCH_DOWNLOAD" ? handleFloatingBatchDownload
                : message?.type === "WNACG_BACKGROUND_ADD_WATCH" ? handleBackgroundAddWatch : null;
  if (!handler) return false;
  const respondError = (error) => {
    const reason = readableDownloadException(error);
    sendResponse({ ok: false, state: "error", error: reason, message: reason });
  };
  try {
    handler(message, sender).then(sendResponse).catch(respondError);
  } catch (error) {
    respondError(error);
  }
  return true;
});

function findDesiredRelativePath(item) {
  const urlKeys = [
    ...downloadUrlKeys(item.url),
    ...downloadUrlKeys(item.finalUrl)
  ].filter((key, index, keys) => key && keys.indexOf(key) === index);
  return (
    desiredPathsByDownloadId.get(item.id) ||
    urlKeys.map((key) => desiredPathsByUrl.get(key)).find(Boolean) ||
    null
  );
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  // 浏览器提供了归属扩展 ID 且不属于本扩展时，立即放行，不干扰其他下载。
  const ownExtensionId = chrome.runtime?.id;
  if (ownExtensionId && item.byExtensionId && item.byExtensionId !== ownExtensionId) {
    return;
  }

  const immediatePath = findDesiredRelativePath(item);
  if (immediatePath) {
    desiredPathsByDownloadId.set(item.id, immediatePath);
    suggest({ filename: immediatePath, conflictAction: "uniquify" });
    return;
  }

  // 热态下内存映射已加载完毕仍未命中，说明不是本扩展管理的下载，直接同步放行。
  if (filenamePathsLoaded) return;

  // Service Worker 冷唤醒时，内存映射尚未从 storage.session 恢复：
  // 返回字面量 true 声明异步 suggest，等待 filenamePathsReady（绝不等待 ensureRecovery 防止死锁）。
  let settled = false;
  const finishSuggest = (relativePath) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutId);
    if (relativePath) {
      desiredPathsByDownloadId.set(item.id, relativePath);
      suggest({ filename: relativePath, conflictAction: "uniquify" });
    } else {
      suggest();
    }
  };
  const timeoutId = setTimeout(() => finishSuggest(null), FILENAME_SUGGEST_TIMEOUT_MS);
  filenamePathsReady
    .then(() => finishSuggest(findDesiredRelativePath(item)))
    .catch(() => finishSuggest(null));
  return true;
});

chrome.downloads.onChanged.addListener((delta) => {
  const stateName = delta.state?.current;
  if (stateName === "complete" || stateName === "interrupted") {
    const floating = floatingDownloadWaiters.get(delta.id);
    if (floating) {
      floating({ state: stateName, error: delta.error?.current });
      return;
    }
    void finishDownload(delta.id, stateName, delta.error?.current).catch((error) =>
      console.error("wnACG 下载终态处理失败", error)
    );
  }
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (!alarm.name?.startsWith(COLLECTION_ALARM_PREFIX)) return;
  const [sourceAid, batchId] = alarm.name.slice(COLLECTION_ALARM_PREFIX.length).split(":");
  if (sourceAid && batchId) {
    void advanceCollectionBatch(sourceAid, batchId).catch((error) =>
      console.error("wnACG 合集恢复失败", error)
    );
  }
});

chrome.permissions?.onRemoved?.addListener((removed) => {
  if (!removed?.permissions?.includes("nativeMessaging")) return;
  void updateDirSummary(() => ({
    native: {
      permitted: false,
      connected: false,
      mounted: false,
      writable: false,
      libraryDir: "",
      saveDir: "",
      error: "",
      updatedAt: new Date().toISOString()
    }
  })).catch(() => {});
});

void ensureRecovery().catch((error) => {
  console.error("wnACG 一键下载恢复失败", error);
});

void configureSidePanel();
