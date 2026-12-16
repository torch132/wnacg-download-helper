import { normalizeTitle, parseUncensoredVersion } from "./core.js";

export const SESSION_INDEX_KEY = "wnacgLocalArchiveSessionCache";
export const DIR_SUMMARY_KEY = "wnacgDirSummaryV1";
const DIRECTORY_REVISION_KEY = "wnacgDirectoryRevision";
const INDEX_VERSION = 1;
const INDEX_QUOTA = 10 * 1024 * 1024;
const SCAN_LOCK = "wnacg-update-scan";
export const EMPTY_PROGRESS = { current: 0, total: 0, label: "" };

function withLock(name, operation, options) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return operation(true);
  return options ? locks.request(name, options, operation) : locks.request(name, operation);
}

export function withScanLock(operation) {
  // Chrome 在文档关闭或 Service Worker 停止时释放 Web Lock。
  return withLock(SCAN_LOCK, (lock) => lock ? operation() : { ok: false, state: "scan_busy" }, { ifAvailable: true });
}

export async function isScanLocked() {
  const locks = await navigator.locks.query();
  return locks.held.some(({ name }) => name === SCAN_LOCK);
}

export function updateDirSummary(mutate) {
  return withLock(DIR_SUMMARY_KEY, async () => {
    const storage = chrome.storage.local;
    const summary = (await storage.get(DIR_SUMMARY_KEY))[DIR_SUMMARY_KEY] || {};
    const patch = await mutate(summary);
    if (!patch) return summary;
    Object.assign(summary, patch, { updatedAt: new Date().toISOString() });
    await storage.set({ [DIR_SUMMARY_KEY]: summary });
    return summary;
  });
}

export function serializeArchiveIndex(index, { libraryName, directoryRevision, builtAt = new Date().toISOString() }) {
  const entries = [...index];
  return {
    version: INDEX_VERSION, builtAt, libraryName, directoryRevision,
    coveredPrefixes: entries.map(([prefix]) => prefix),
    archiveCount: entries.reduce((count, [, archives]) => count + archives.length, 0),
    entries
  };
}

export function restoreArchiveIndex(snapshot, directoryRevision, watches = []) {
  if (snapshot?.version !== INDEX_VERSION || snapshot.directoryRevision !== directoryRevision ||
      !Array.isArray(snapshot.entries) || !Array.isArray(snapshot.coveredPrefixes) ||
      !snapshot.coveredPrefixes.every((prefix, index) => snapshot.entries[index]?.[0] === prefix) ||
      snapshot.coveredPrefixes.length !== snapshot.entries.length ||
      !snapshot.entries.every((entry) => Array.isArray(entry?.[1]))) return null;
  const index = new Map(snapshot.entries);
  return watches.every((watch) => !watch.enabled || index.has(String(watch.prefix).trim())) ? index : null;
}

export async function readSessionArchive() {
  const stored = await chrome.storage.session.get([SESSION_INDEX_KEY, DIRECTORY_REVISION_KEY]);
  return {
    snapshot: stored[SESSION_INDEX_KEY],
    directoryRevision: stored[DIRECTORY_REVISION_KEY] || "initial"
  };
}

export function findSessionDownload(snapshot, comicName, title, aid) {
  const uncensored = parseUncensoredVersion(title, comicName).uncensored;
  return snapshot?.floatingDownloads?.find((entry) =>
    normalizeTitle(entry.comicName) === normalizeTitle(comicName) &&
    parseUncensoredVersion(entry.title, entry.comicName).uncensored === uncensored &&
    (entry.downloadAid === String(aid) || normalizeTitle(entry.title) === normalizeTitle(title))
  );
}

export function rememberSessionDownload(download) {
  return withLock(SESSION_INDEX_KEY, async () => {
    const { snapshot, directoryRevision } = await readSessionArchive();
    if (!restoreArchiveIndex(snapshot, directoryRevision)) return;
    const previous = findSessionDownload(snapshot, download.comicName, download.title, download.downloadAid);
    // 默认下载目录的记录单独保存，不改变已核盘目录的覆盖范围和 ZIP 数量。
    snapshot.floatingDownloads = [download, ...(snapshot.floatingDownloads || []).filter((entry) => entry !== previous)];
    await chrome.storage.session.set({ [SESSION_INDEX_KEY]: snapshot });
  });
}

function publishIndexStatus(snapshot, error = "") {
  return updateDirSummary(() => ({
    sessionIndexReady: Boolean(snapshot),
    sessionIndexBuiltAt: snapshot?.builtAt || null,
    sessionCoveredPrefixes: snapshot?.coveredPrefixes || [],
    sessionArchiveCount: snapshot?.archiveCount || 0,
    sessionIndexError: error
  }));
}

export function invalidateSessionArchive(message = "本地目录已变更，请在侧栏刷新。", comicName) {
  return withLock(SESSION_INDEX_KEY, async () => {
    if (comicName !== undefined) {
      const { snapshot } = await readSessionArchive();
      if (snapshot && !snapshot.coveredPrefixes?.includes(comicName)) return;
    }
    const storage = chrome.storage.session;
    await storage.remove(SESSION_INDEX_KEY);
    await storage.set({ [DIRECTORY_REVISION_KEY]: crypto.randomUUID() });
    await publishIndexStatus(null, message);
  });
}

export function saveSessionArchive(snapshot) {
  return withLock(SESSION_INDEX_KEY, async () => {
    const { directoryRevision } = await readSessionArchive();
    if (directoryRevision !== snapshot.directoryRevision) return false;
    try {
      // 先拒绝明显超限的快照，真实内存配额由 Chrome 判定并与其他 session 键共用。
      const size = new TextEncoder().encode(SESSION_INDEX_KEY + JSON.stringify(snapshot)).byteLength;
      if (size > INDEX_QUOTA) throw new Error("超过 10 MB 配额");
      await chrome.storage.session.set({ [SESSION_INDEX_KEY]: snapshot });
    } catch (error) {
      await chrome.storage.session.remove(SESSION_INDEX_KEY);
      const message = `会话 ZIP 索引未保存：${error.message || error}。本次仍可在侧栏检查。`;
      await publishIndexStatus(null, message);
      throw new Error(message);
    }
    await publishIndexStatus(snapshot);
    return true;
  });
}

export function withCurrentSessionArchive(expected, operation) {
  return withLock(SESSION_INDEX_KEY, async () => {
    const { snapshot, directoryRevision } = await readSessionArchive();
    if (directoryRevision !== expected.directoryRevision || snapshot?.builtAt !== expected.builtAt) {
      throw new Error("检查期间本地 ZIP 索引已变更，请重新检查。");
    }
    return operation();
  });
}

export function setBackgroundScan(busy, { progress = EMPTY_PROGRESS, error = "", kind = "scan" } = {}) {
  return updateDirSummary((summary) => ({
    backgroundScan: { busy, error, kind },
    busy: busy || Boolean(summary.panelBusy),
    busyText: busy ? progress.label : summary.panelBusyText || "",
    progress: busy ? progress : summary.panelProgress || EMPTY_PROGRESS
  }));
}
