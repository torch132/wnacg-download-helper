import {
  UPDATE_STATUS,
  WnacgParseError,
  buildBaselineFromDownloadItems,
  buildTagPageScanPlan,
  createUpdateCandidates,
  filterAlbumsAfterBaselines,
  findReachedBaselineIds,
  findLongestPrefixMatch,
  formatBaselineLabel,
  isAllowedDownloadUrl,
  isSameVersionEquivalentUpdate,
  normalizeTitle,
  parseAlbumListHtml,
  parseDownloadPageHtml,
  parseTagListingUrl,
  reconcileEquivalentChapterUpdates,
  resolveDownloadItemsManifest,
  shouldInspectCollection,
  splitTitleTags,
  transitionUpdate
} from "./core.js";
import {
  chooseDirectory,
  chooseLibraryDirectory,
  ensureDirectoryPermission,
  ensureLibraryPermission,
  ensureLibraryWritePermission,
  findLocalArchive,
  findUncensoredReplacement,
  getDirectoryHandle,
  getLibraryDirectoryHandle,
  queryDirectoryPermission,
  queryLibraryPermission,
  scanLocalArchiveIndex,
  writeZipReplacingArchive
} from "./file-system.js";
import {
  STORAGE_KEY,
  addActivity,
  loadAppState,
  normalizeAppState,
  updateAppState
} from "./storage.js";

const CATEGORY_URL = "https://www.wnacg.com/albums-index-cate-20.html";
const MAX_SCAN_PAGES = 20;
const MAX_TAG_SCAN_PAGES = 15;
const REQUEST_TIMEOUT_MS = 20_000;
const DIR_SUMMARY_KEY = "wnacgDirSummaryV1";
const SIDE_PANEL_INTENT_MESSAGE = "WNACG_SIDE_PANEL_INTENT";
const SIDE_PANEL_INTENT_KEY = "wnacgSidePanelIntent";
const SIDE_PANEL_INTENT_TTL_MS = 30_000;
const DIR_SUMMARY_THROTTLE_MS = 150;

let state;
let directoryHandle = null;
let libraryHandle = null;
let localArchiveIndex = null;
let localArchiveCount = 0;
let lastLibraryCheckedAt = null;
let currentPageSnapshot = null;
let editingWatchId = null;
let busy = false;
let permissionPending = false;
let pendingExternalSync = false;
let inLocalCommit = 0;
let activeConfirmAbort = null;
let directoryDrawerOpen = false;
let directoryDrawerUserToggled = false;
let directoryStatusInitialized = false;
let lastLibraryPermission = "missing";
let lastDirectoryPermission = "missing";
let lastBusyText = "";
let lastProgressState = { current: 0, total: 0, label: "" };
let dirSummaryTimer = null;
let lastDirSummaryWrittenAt = 0;
let panelInitialized = false;
let activePanelIntent = null;
let pendingPanelIntent = null;
let queuedPanelIntent = null;
let panelTaskCompleted = false;
let highlightedIntentElements = [];
let currentUpdateGroups = new Map();
const expandedUpdateGroups = new Set();
const SVG_NS = "http://www.w3.org/2000/svg";
// 复用模块级日期格式化器单例，避免在渲染上千行历史记录时反复构造 Intl.DateTimeFormat。
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

const elements = {};

document.addEventListener("DOMContentLoaded", init);

/**
 * 统一通过存储写锁对最新持久化状态做局部原子修改，
 * 避免常驻侧栏用陈旧内存快照整表覆盖后台刚写入的 updates。
 */
async function commitState(mutator) {
  inLocalCommit += 1;
  try {
    state = await updateAppState(mutator);
    return state;
  } finally {
    inLocalCommit -= 1;
  }
}

async function syncPendingExternalState() {
  if (busy || !pendingExternalSync) return;
  pendingExternalSync = false;
  const latest = await loadAppState().catch(() => null);
  if (!latest) return;
  if (busy) {
    pendingExternalSync = true;
    return;
  }
  state = latest;
  renderAll();
}

function handleStorageChanged(changes, areaName) {
  if (areaName !== "local" || !changes?.[STORAGE_KEY]?.newValue || !state) return;
  // 侧栏执行长时间任务期间先记录待刷新，待任务结束时再重读同步，避免撕裂进行中的 UI 状态。
  if (busy) {
    pendingExternalSync = true;
    return;
  }
  state = normalizeAppState(changes[STORAGE_KEY].newValue);
  if (inLocalCommit === 0) {
    renderAll();
  }
}

function normalizePanelIntent(raw) {
  if (!raw || typeof raw !== "object") return null;
  const intent = String(raw.intent || "").trim();
  if (!intent) return null;
  const prefix = String(raw.prefix || "").trim().slice(0, 180);
  const rawTabId = Number(raw.sourceTabId);
  const sourceTabId = Number.isInteger(rawTabId) && rawTabId > 0 ? rawTabId : null;
  const createdAt = Number(raw.createdAt);
  return {
    intent,
    prefix,
    sourceTabId,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now()
  };
}

function isFreshPanelIntent(payload) {
  if (!payload) return false;
  const age = Date.now() - Number(payload.createdAt || 0);
  return Number.isFinite(age) && age >= -5_000 && age <= SIDE_PANEL_INTENT_TTL_MS;
}

/**
 * 侧栏冷启动时读取并消费后台写入 chrome.storage.session 的一次性浮窗意图，
 * 超过 30 秒的陈旧记录会被直接丢弃并清理，避免影响后续手动打开侧栏。
 */
async function consumeStoredPanelIntent() {
  const sessionStorage = globalThis.chrome?.storage?.session;
  if (typeof sessionStorage?.get !== "function") return null;
  try {
    const stored = await sessionStorage.get(SIDE_PANEL_INTENT_KEY);
    const raw = stored?.[SIDE_PANEL_INTENT_KEY];
    if (raw === undefined) return null;
    if (typeof sessionStorage.remove === "function") {
      await Promise.resolve(sessionStorage.remove(SIDE_PANEL_INTENT_KEY)).catch(() => {});
    }
    const normalized = normalizePanelIntent(raw);
    return isFreshPanelIntent(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function buildDirSummary() {
  return {
    library: {
      name: libraryHandle?.name || "",
      permission: lastLibraryPermission,
      archiveCount: localArchiveCount,
      checkedAt: lastLibraryCheckedAt
    },
    save: {
      name: directoryHandle?.name || "",
      permission: lastDirectoryPermission
    },
    busy,
    busyText: busy ? lastBusyText : "",
    progress: busy ? { ...lastProgressState } : { current: 0, total: 0, label: "" },
    updatedAt: new Date().toISOString()
  };
}

/**
 * 将目录权限与任务进度作为轻量只读投影写入独立 Key，供页面浮窗实时展示，
 * 绝不写入 wnacgStateV1 以免干扰核心业务状态与写锁竞争。
 */
function persistDirSummaryNow() {
  if (dirSummaryTimer) {
    clearTimeout(dirSummaryTimer);
    dirSummaryTimer = null;
  }
  if (!globalThis.chrome?.storage?.local?.set) return;
  lastDirSummaryWrittenAt = Date.now();
  void chrome.storage.local.set({ [DIR_SUMMARY_KEY]: buildDirSummary() }).catch(() => {});
}

function scheduleDirSummarySync(immediate = true) {
  if (!globalThis.chrome?.storage?.local?.set) return;
  if (immediate) {
    persistDirSummaryNow();
    return;
  }
  const elapsed = Date.now() - lastDirSummaryWrittenAt;
  if (elapsed >= DIR_SUMMARY_THROTTLE_MS) {
    persistDirSummaryNow();
    return;
  }
  if (dirSummaryTimer) return;
  dirSummaryTimer = setTimeout(() => {
    dirSummaryTimer = null;
    persistDirSummaryNow();
  }, DIR_SUMMARY_THROTTLE_MS - elapsed);
}

function clearIntentHighlights() {
  for (const el of highlightedIntentElements) {
    el?.classList?.remove("is-intent-highlight");
  }
  highlightedIntentElements = [];
}

function highlightIntentTargets(...targets) {
  clearIntentHighlights();
  for (const el of targets) {
    if (!el?.classList) continue;
    el.classList.add("is-intent-highlight");
    highlightedIntentElements.push(el);
  }
}

function syncPanelIntentActionState() {
  setDisabled(elements["panel-intent-action"], busy || permissionPending);
}

function setPanelIntentBanner(message, tone = "info", action = null) {
  const banner = elements["panel-intent-banner"];
  if (!banner) return;
  banner.toggleAttribute("hidden", false);
  banner.dataset.tone = tone;
  if (elements["panel-intent-text"]) {
    elements["panel-intent-text"].textContent = message;
  }
  const hasAction = Boolean(action?.label);
  elements["panel-intent-actions"]?.toggleAttribute("hidden", !hasAction);
  if (elements["panel-intent-action"]) {
    elements["panel-intent-action"].toggleAttribute("hidden", !hasAction);
    if (hasAction) {
      elements["panel-intent-action"].textContent = action.label;
    }
  }
  syncPanelIntentActionState();
}

function hidePanelIntentBanner() {
  activePanelIntent = null;
  pendingPanelIntent = null;
  panelTaskCompleted = false;
  clearIntentHighlights();
  elements["panel-intent-actions"]?.toggleAttribute("hidden", true);
  elements["panel-intent-action"]?.toggleAttribute("hidden", true);
  elements["panel-intent-banner"]?.toggleAttribute("hidden", true);
}

/**
 * 当浮窗触发检查更新但本地漫画库尚未授权时，展示一键「授权并立即检查」横幅；
 * 严格不在无用户手势上下文下静默调用 requestPermission / showDirectoryPicker。
 */
function promptScanAuthorizationBanner() {
  pendingPanelIntent = "scan";
  directoryDrawerUserToggled = true;
  setDirectoryDrawerOpen(true);
  const canQuickReauth = Boolean(libraryHandle && lastLibraryPermission === "prompt");
  const actionLabel = canQuickReauth ? "授权目录并立即检查更新" : "选择漫画库并检查更新";
  const bannerText = canQuickReauth
    ? "点击下方按钮授权本地漫画库并立即检查更新；在 Chrome 弹窗中选择「每次访问都允许」可避免关闭侧栏后重复授权。"
    : "检查更新前请先选择本地漫画库，授权完成后将立即自动开始检查更新。";
  setPanelIntentBanner(bannerText, "warning", { label: actionLabel });
  highlightIntentTargets(elements["panel-intent-action"], elements["choose-library-btn"]);
  elements["panel-intent-action"]?.focus?.();
}

/**
 * 根据浮窗通过 Side Panel 通道传入的 intent 执行视图定位、目录展开与按钮高亮引导。
 * 严格遵守 Chrome User Activation 约束：不静默触发 showDirectoryPicker 或 requestPermission，
 * 避免无手势上下文下抛出 SecurityError。
 */
function applyPanelIntent(payload, { fromColdStart = false } = {}) {
  const normalized = normalizePanelIntent(payload);
  if (!normalized) return;
  const { intent, prefix } = normalized;
  activePanelIntent = normalized;
  pendingPanelIntent = null;
  panelTaskCompleted = false;
  clearIntentHighlights();

  const libraryGranted = lastLibraryPermission === "granted";
  const saveGranted = lastDirectoryPermission === "granted";

  if (intent === "verify-dirs") {
    directoryDrawerUserToggled = true;
    setDirectoryDrawerOpen(true);
    const targets = [elements["directory-drawer"]];
    if (!libraryGranted) targets.push(elements["choose-library-btn"]);
    if (!saveGranted) targets.push(elements["choose-directory-btn"]);
    highlightIntentTargets(...targets);
    setPanelIntentBanner(
      libraryGranted && saveGranted
        ? "本地漫画库与保存目录均已授权就绪，核验完成后可直接关闭右侧侧栏，页面浮窗自动同步。"
        : "请在此确认本地漫画库与保存目录授权，完成后可直接关闭右侧侧栏，页面浮窗自动同步。",
      libraryGranted && saveGranted ? "success" : "warning"
    );
    return;
  }

  if (intent === "add-watch") {
    setActiveView("watches");
    const input = elements["watch-prefix-input"];
    if (input && prefix) {
      input.value = prefix;
    }
    if (!libraryGranted) {
      directoryDrawerUserToggled = true;
      setDirectoryDrawerOpen(true);
      highlightIntentTargets(elements["choose-library-btn"], elements["watch-submit-btn"]);
      setPanelIntentBanner(
        "添加关注需先授权本地漫画库查重，授权后点击「添加」即可，完成后可直接关闭右侧侧栏，页面浮窗自动同步。",
        "warning"
      );
    } else {
      highlightIntentTargets(elements["watch-form"], elements["watch-submit-btn"]);
      (prefix ? elements["watch-submit-btn"] : input)?.focus?.();
      setPanelIntentBanner(
        prefix
          ? `已预填关注前缀「${prefix}」，点击「添加」执行本地查重并建立基线，完成后可直接关闭右侧侧栏，页面浮窗自动同步。`
          : "请输入漫画名前缀并点击「添加」建立基线，完成后可直接关闭右侧侧栏，页面浮窗自动同步。",
        "info"
      );
    }
    return;
  }

  if (intent === "download") {
    setActiveView("updates");
    const selected = actionableUpdates().filter((record) => record.selected);
    const needsLibraryWrite = selected.some((record) => record.replacement?.source === "library");
    if (selected.length === 0) {
      setPanelIntentBanner(
        "当前没有已勾选的待下载章节，勾选后点击顶部「下载选中项」即可写入本地目录，完成后可直接关闭右侧侧栏。",
        "info"
      );
      return;
    }
    if (!saveGranted) {
      directoryDrawerUserToggled = true;
      setDirectoryDrawerOpen(true);
      highlightIntentTargets(elements["choose-directory-btn"], elements["download-selected-btn"]);
      setPanelIntentBanner(
        "请先授权保存目录，再点击顶部「下载选中项」写入本地，完成后可直接关闭右侧侧栏，页面浮窗自动同步。",
        "warning"
      );
    } else {
      highlightIntentTargets(elements["download-selected-btn"]);
      elements["download-selected-btn"]?.focus?.();
      setPanelIntentBanner(
        needsLibraryWrite
          ? `已选中 ${selected.length} 个章节（含无修正替换），请点击顶部「下载选中项」确认写盘权限，完成后可直接关闭右侧侧栏，页面浮窗自动同步。`
          : `已选中 ${selected.length} 个章节，点击顶部「下载选中项」开始写入 ${directoryHandle?.name || "本地目录"}，完成后可直接关闭右侧侧栏，页面浮窗自动同步。`,
        "info"
      );
    }
    return;
  }

  if (intent === "retry") {
    setActiveView("updates");
    const failedCount = visibleUpdates().filter((record) => record.status === UPDATE_STATUS.FAILED).length;
    if (failedCount === 0) {
      setPanelIntentBanner("当前没有失败任务，所有状态已同步，可直接关闭右侧侧栏。", "success");
      return;
    }
    if (!saveGranted) {
      directoryDrawerUserToggled = true;
      setDirectoryDrawerOpen(true);
      highlightIntentTargets(elements["choose-directory-btn"], elements["retry-failed-btn"]);
      setPanelIntentBanner(
        `发现 ${failedCount} 个失败章节，请先授权保存目录后点击「重试」，完成后可直接关闭右侧侧栏，页面浮窗自动同步。`,
        "warning"
      );
    } else {
      highlightIntentTargets(elements["retry-failed-btn"]);
      elements["retry-failed-btn"]?.focus?.();
      setPanelIntentBanner(
        `发现 ${failedCount} 个失败章节，点击顶部「重试 ${failedCount}」重新下载，完成后可直接关闭右侧侧栏，页面浮窗自动同步。`,
        "warning"
      );
    }
    return;
  }

  if (intent === "scan") {
    const hasEnabledWatch = state.watches.some((watch) => watch.enabled);
    if (!hasEnabledWatch) {
      setActiveView("watches");
      setPanelIntentBanner(
        "暂无已启用的关注漫画，请先添加并启用关注后再检查更新，完成后可直接关闭右侧侧栏。",
        "warning"
      );
      return;
    }
    if (!libraryGranted) {
      promptScanAuthorizationBanner();
      return;
    }
    setActiveView("updates");
    if (busy) {
      setPanelIntentBanner(
        "检查任务正在进行中，完成后可直接关闭右侧侧栏，页面浮窗实时同步。",
        "info"
      );
      return;
    }
    // 漫画库已处于 granted 态时无需再次点击，直接自动执行检查更新，完成后浮窗实时同步。
    directoryDrawerUserToggled = true;
    setDirectoryDrawerOpen(false);
    setPanelIntentBanner(
      "已自动开始检查更新，完成后可直接关闭侧栏，浮窗实时同步。",
      "info"
    );
    void scanForUpdates({
      allowPermissionRequest: false,
      skipLibraryIndexRefresh: Boolean(fromColdStart && localArchiveIndex)
    });
    return;
  }

  setPanelIntentBanner("已从 wnACG 浮窗呼出，操作实时同步，完成后可直接关闭右侧侧栏，页面浮窗自动同步。", "info");
}

function handleRuntimeMessage(message) {
  if (message?.type !== SIDE_PANEL_INTENT_MESSAGE) return;
  const incoming = normalizePanelIntent(message);
  if (!incoming) return;
  // 已打开的侧栏通过实时消息消费该意图后，立即清理 session 备份以防下次启动重复触发。
  if (typeof globalThis.chrome?.storage?.session?.remove === "function") {
    void Promise.resolve(chrome.storage.session.remove(SIDE_PANEL_INTENT_KEY)).catch(() => {});
  }
  if (!panelInitialized) {
    queuedPanelIntent = incoming;
    return;
  }
  activePanelIntent = incoming;
  if (incoming.sourceTabId) {
    void refreshCurrentPageSnapshot();
  }
  applyPanelIntent(incoming);
}

async function init() {
  collectElements();
  bindEvents();
  const [loadedState, storedIntent] = await Promise.all([
    loadAppState(),
    consumeStoredPanelIntent()
  ]);
  state = loadedState;
  if (storedIntent) {
    activePanelIntent = storedIntent;
  }

  let recovered = 0;
  if (state.updates.some((record) => record.status === UPDATE_STATUS.DOWNLOADING)) {
    await commitState((latest) => {
      latest.updates = latest.updates.map((record) => {
        if (record.status !== UPDATE_STATUS.DOWNLOADING) return record;
        recovered += 1;
        return transitionUpdate(record, UPDATE_STATUS.FAILED, {
          error: "上次下载因侧栏关闭或浏览器中断，请重试。"
        });
      });
      if (recovered > 0) {
        addActivity(latest, "warning", `已恢复 ${recovered} 个被中断的下载任务。`);
      }
    });
  }

  [directoryHandle, libraryHandle, currentPageSnapshot] = await Promise.all([
    getDirectoryHandle().catch(() => null),
    getLibraryDirectoryHandle().catch(() => null),
    refreshCurrentPageSnapshot()
  ]);
  let libraryWarning = null;
  const libraryReady = await refreshLocalArchiveIndex(false).catch(async (error) => {
    libraryWarning = readableError(error);
    await refreshLibraryStatus();
    return false;
  });
  const imported = libraryReady
    ? await importCurrentPageMatches(state.watches, new Map(), { persist: true })
    : [];
  if (imported.length > 0) {
    await commitState((latest) => {
      addActivity(
        latest,
        "success",
        `已从当前页面识别 ${imported.length} 个匹配章节。`
      );
    });
  }
  await refreshDirectoryStatus();
  // 等待漫画库与保存目录的首次权限查询全部落定后再统一同步抽屉开合，避免双授权时的启动闪烁。
  directoryStatusInitialized = true;
  syncDirectoryOverview();
  if (state.watches.length === 0 && state.updates.length === 0) {
    setActiveView("watches");
  }
  renderAll();
  panelInitialized = true;
  // 若初始化期间已收到实时 WNACG_SIDE_PANEL_INTENT，以最新实时意图优先，否则应用冷启动消费到的意图。
  const startupIntent = queuedPanelIntent || storedIntent;
  queuedPanelIntent = null;
  if (startupIntent) {
    applyPanelIntent(startupIntent, { fromColdStart: true });
  }
  scheduleDirSummarySync(true);
  if (imported.length > 0) {
    showToast(`已从当前页面加入 ${imported.length} 个章节。`, "success");
  }
  if (libraryWarning) showToast(`本地漫画库检查失败：${libraryWarning}`, "error");
}

function isWnacgTabUrl(rawUrl) {
  try {
    const url = new URL(rawUrl || "");
    return url.protocol === "https:" && url.hostname === "www.wnacg.com";
  } catch {
    return false;
  }
}

async function resolveSnapshotTabId() {
  // Side Panel 运行在宿主浏览器窗口内，原生优先使用当前窗口活动标签页。
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id && isWnacgTabUrl(activeTab.url)) {
    return activeTab.id;
  }
  // 当前活动标签页非 wnACG 时，若 session 意图提供了合法 wnACG 源标签页则做一次安全回退。
  const fallbackTabId = activePanelIntent?.sourceTabId;
  if (Number.isInteger(fallbackTabId) && globalThis.chrome?.tabs?.get) {
    try {
      const sourceTab = await chrome.tabs.get(fallbackTabId);
      if (sourceTab?.id && isWnacgTabUrl(sourceTab.url)) {
        return sourceTab.id;
      }
    } catch {
      // 源标签页已关闭时直接返回当前活动标签页。
    }
  }
  return activeTab?.id ?? null;
}

async function readCurrentPageSnapshot() {
  if (!globalThis.chrome?.tabs?.query || !globalThis.chrome?.scripting?.executeScript) {
    return null;
  }
  const targetTabId = await resolveSnapshotTabId();
  if (!targetTabId) return null;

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

async function refreshCurrentPageSnapshot() {
  currentPageSnapshot = await readCurrentPageSnapshot().catch(() => null);
  return currentPageSnapshot;
}

async function applyCandidateAlbums(albums, watches) {
  if (!albums.length) return [];
  let added = [];
  await commitState((latest) => {
    const result = createUpdateCandidates({
      albums,
      watchItems: watches,
      existingRecords: latest.updates,
      findLocalArchive: localArchiveFor,
      findLocalReplacement: localReplacementFor,
      detectedAt: new Date().toISOString()
    });
    latest.updates = result.records;
    added = result.added;
  });
  return added;
}

async function importCurrentPageMatches(
  watches,
  collectionCache = new Map(),
  { includeCurrentPage = false, persist = true } = {}
) {
  if (!currentPageSnapshot?.albums?.length || watches.length === 0) return [];
  const albums = await expandMatchedCollections(
    currentPageSnapshot.albums,
    watches,
    collectionCache
  );
  const isTagPage = buildTagPageScanPlan(currentPageSnapshot.url, MAX_TAG_SCAN_PAGES).length > 0;
  const candidateAlbums = isTagPage || includeCurrentPage
    ? albums
    : filterAlbumsAfterBaselines(albums, watches, hasLocalReplacement);
  if (!persist) {
    return candidateAlbums;
  }
  return applyCandidateAlbums(candidateAlbums, watches);
}

async function importCurrentTagPages(
  watches,
  { includeCurrentPage = false, collectionCache = new Map(), persist = true } = {}
) {
  const plan = buildTagPageScanPlan(
    currentPageSnapshot?.url,
    MAX_TAG_SCAN_PAGES
  );
  if (plan.length === 0) {
    const result = await importCurrentPageMatches(watches, collectionCache, {
      includeCurrentPage,
      persist
    });
    return {
      added: persist ? result : [],
      albums: persist ? [] : result,
      pagesScanned: 0
    };
  }

  const added = [];
  const collectedAlbums = [];
  const seenPageSignatures = new Set();
  // 通过页码而非严格 URL 字符串匹配当前页，兼容第 1 页无 "page-1-" 前缀的真实标签 URL。
  const currentPage = parseTagListingUrl(currentPageSnapshot?.url)?.page;

  for (const entry of plan) {
    setScanProgress(entry.page, plan.length, "正在读取当前标签历史章节");
    let albums;
    if (entry.page === currentPage) {
      albums = currentPageSnapshot.albums;
    } else {
      try {
        const html = await fetchText(entry.url);
        albums = parseAlbumListHtml(html, { baseUrl: entry.url });
      } catch (error) {
        if (error instanceof WnacgParseError && /未找到 \.gallary_item/.test(error.message)) {
          break;
        }
        throw error;
      }
    }

    if (albums.length === 0) break;
    const signature = albums.map((album) => album.aid).join(",");
    if (seenPageSignatures.has(signature)) break;
    seenPageSignatures.add(signature);

    const expandedAlbums = await expandMatchedCollections(albums, watches, collectionCache);
    if (persist) {
      added.push(...await applyCandidateAlbums(expandedAlbums, watches));
    } else {
      collectedAlbums.push(...expandedAlbums);
    }
  }

  return { added, albums: collectedAlbums, pagesScanned: seenPageSignatures.size };
}

function collectElements() {
  for (const id of [
    "choose-directory-btn",
    "choose-library-btn",
    "toggle-directories-btn",
    "directories-health-dot",
    "directory-drawer",
    "library-control-card",
    "directory-control-card",
    "library-pill-dot",
    "library-pill-status",
    "library-pill-name",
    "directory-pill-dot",
    "directory-pill-status",
    "directory-pill-name",
    "library-name",
    "library-status",
    "library-indicator",
    "directory-name",
    "directory-status",
    "directory-indicator",
    "watch-form",
    "watch-form-hint",
    "watch-prefix-input",
    "watch-submit-btn",
    "watch-cancel-edit",
    "watch-list",
    "watch-empty",
    "scan-btn",
    "scan-btn-label",
    "scan-status",
    "scan-progress",
    "scan-progress-label",
    "scan-progress-value",
    "scan-progress-bar",
    "panel-intent-banner",
    "panel-intent-dot",
    "panel-intent-text",
    "panel-intent-actions",
    "panel-intent-action",
    "panel-intent-dismiss",
    "select-all-updates",
    "download-selected-btn",
    "download-selected-label",
    "dock-save-target",
    "ignore-selected-btn",
    "retry-failed-btn",
    "retry-failed-label",
    "updates-list",
    "updates-empty",
    "updates-empty-title",
    "updates-empty-desc",
    "updates-empty-cta",
    "activity-list",
    "activity-empty",
    "clear-activity-btn",
    "watch-count",
    "pending-count",
    "failed-count",
    "tab-pending-count",
    "tab-failed-pip",
    "selection-count",
    "toast-region",
    "confirm-dialog",
    "confirm-title",
    "confirm-message",
    "confirm-cancel",
    "confirm-ok"
  ]) {
    elements[id] = document.getElementById(id);
  }
}

function bindEvents() {
  elements["choose-directory-btn"]?.addEventListener("click", handleDirectoryAction);
  elements["choose-library-btn"]?.addEventListener("click", handleLibraryAction);
  elements["toggle-directories-btn"]?.addEventListener("click", () => {
    directoryDrawerUserToggled = true;
    setDirectoryDrawerOpen(!directoryDrawerOpen);
  });
  for (const trigger of document.querySelectorAll("[data-dir-toggle]")) {
    trigger.addEventListener("click", () => {
      directoryDrawerUserToggled = true;
      setDirectoryDrawerOpen(!directoryDrawerOpen);
    });
  }
  for (const tab of document.querySelectorAll("[data-view-tab]")) {
    tab.addEventListener("click", () => {
      setActiveView(tab.dataset.viewTab || "updates");
    });
  }
  elements["watch-form"]?.addEventListener("submit", handleWatchSubmit);
  elements["watch-cancel-edit"]?.addEventListener("click", cancelWatchEdit);
  elements["watch-list"]?.addEventListener("click", handleWatchListClick);
  elements["watch-list"]?.addEventListener("change", handleWatchListChange);
  elements["scan-btn"]?.addEventListener("click", () => void scanForUpdates());
  elements["updates-list"]?.addEventListener("click", handleUpdateGroupToggle);
  elements["updates-list"]?.addEventListener("change", handleUpdateSelection);
  elements["select-all-updates"]?.addEventListener("change", handleSelectAll);
  elements["download-selected-btn"]?.addEventListener("click", downloadSelected);
  elements["ignore-selected-btn"]?.addEventListener("click", ignoreSelected);
  elements["retry-failed-btn"]?.addEventListener("click", retryFailed);
  elements["clear-activity-btn"]?.addEventListener("click", clearActivity);
  elements["updates-empty-cta"]?.addEventListener("click", () => {
    setActiveView("watches");
    elements["watch-prefix-input"]?.focus();
  });
  elements["panel-intent-action"]?.addEventListener("click", handlePanelIntentAction);
  elements["panel-intent-dismiss"]?.addEventListener("click", hidePanelIntentBanner);
  globalThis.chrome?.storage?.onChanged?.addListener(handleStorageChanged);
  globalThis.chrome?.runtime?.onMessage?.addListener(handleRuntimeMessage);
}

function setActiveView(view) {
  if (!["updates", "watches", "activity"].includes(view)) return;
  document.body.dataset.activeView = view;
  for (const tab of document.querySelectorAll("[data-view-tab]")) {
    const selected = tab.dataset.viewTab === view;
    tab.classList.toggle("is-active", selected);
    tab.setAttribute("aria-selected", String(selected));
  }
}

function setDirectoryDrawerOpen(open) {
  directoryDrawerOpen = Boolean(open);
  document.body.dataset.dirOpen = String(directoryDrawerOpen);
  elements["directory-drawer"]?.toggleAttribute("hidden", !directoryDrawerOpen);
  elements["toggle-directories-btn"]?.setAttribute("aria-expanded", String(directoryDrawerOpen));
}

function syncDirectoryOverview() {
  const perms = [lastLibraryPermission, lastDirectoryPermission];
  const hasError = perms.some((p) => p === "unavailable" || p === "denied");
  const hasWarn = perms.some((p) => p === "prompt" || p === "missing");
  const allGranted = perms.every((p) => p === "granted");
  const healthDot = elements["directories-health-dot"];
  if (healthDot) {
    healthDot.classList.toggle("is-online", allGranted);
    healthDot.classList.toggle("is-error", hasError);
    healthDot.classList.toggle("is-warn", !hasError && hasWarn);
  }
  if (directoryStatusInitialized && !directoryDrawerUserToggled) {
    setDirectoryDrawerOpen(!allGranted);
  }
}

function pageUrl(page) {
  return page === 1
    ? CATEGORY_URL
    : `https://www.wnacg.com/albums-index-page-${page}-cate-20.html`;
}

async function fetchText(url) {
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

async function resolveDownloadItems(album) {
  const sourceAid = String(album?.sourceAid || album?.aid || "");
  const manifest = await resolveDownloadItemsManifest({
    sourceAid,
    title: album?.title,
    downloadPageUrl: album?.downloadPageUrl,
    isCollection: Boolean(album?.isCollection),
    fetchText
  });
  return manifest.items;
}

async function expandMatchedCollections(albums, watches, cache = new Map()) {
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

async function loadAlbumPage(page) {
  const url = pageUrl(page);
  const html = await fetchText(url);
  return parseAlbumListHtml(html, { baseUrl: url });
}

async function areSameDirectories(first, second) {
  if (!first || !second) return false;
  if (first === second) return true;
  try {
    return Boolean(await first.isSameEntry?.(second));
  } catch {
    return false;
  }
}

/**
 * 统一在用户手势内申请本地漫画库权限：
 * 若漫画库与保存目录指向同一文件夹，则一次性申请 readwrite，避免同目录在查重与下载时重复弹窗；
 * 若指向不同目录，仍严格只对漫画库申请只读 read 权限。
 */
async function requestLibraryReadAccess() {
  if (!libraryHandle) return { granted: false };
  const current = await queryLibraryPermission(libraryHandle);
  if (current === "granted") return { granted: true };
  if (current !== "prompt") return { granted: false };

  if (directoryHandle && await areSameDirectories(libraryHandle, directoryHandle)) {
    const savePermission = await queryDirectoryPermission(directoryHandle);
    if (savePermission === "prompt") {
      const saveGranted = await ensureDirectoryPermission(directoryHandle, true);
      if (!saveGranted) {
        await refreshDirectoryStatus();
        return { granted: false };
      }
      await refreshDirectoryStatus();
      if (await queryLibraryPermission(libraryHandle) === "granted") {
        return { granted: true };
      }
    }
  }
  const granted = await ensureLibraryPermission(libraryHandle, true);
  return { granted };
}

/**
 * 当用户从浮窗点击 Check 触发待续检查并在侧栏完成授权后，立即无缝衔接执行检查更新，无需第二次点击。
 */
async function continuePendingScanIntent() {
  if (pendingPanelIntent !== "scan") return false;
  pendingPanelIntent = null;
  directoryDrawerUserToggled = true;
  setDirectoryDrawerOpen(false);
  setActiveView("updates");
  setPanelIntentBanner(
    "目录已授权，正在自动检查更新，完成后可直接关闭侧栏，浮窗实时同步。",
    "info"
  );
  await scanForUpdates({
    allowPermissionRequest: false,
    skipLibraryIndexRefresh: Boolean(localArchiveIndex)
  });
  return true;
}

async function handlePanelIntentAction() {
  if (busy || permissionPending || pendingPanelIntent !== "scan") return;
  permissionPending = true;
  syncPanelIntentActionState();
  let authorized = false;
  try {
    if (libraryHandle && await queryLibraryPermission(libraryHandle) === "prompt") {
      const { granted } = await requestLibraryReadAccess();
      if (!granted) {
        await refreshLibraryStatus();
        showToast("尚未完成目录授权，授权后将自动开始检查更新。", "warning");
        return;
      }
      if (!await refreshLocalArchiveIndex(false, [], { permissionAlreadyGranted: true })) {
        showToast("无法读取本地漫画库，请确认目录可用后重新选择。", "warning");
        return;
      }
      authorized = true;
    } else {
      libraryHandle = await chooseLibraryDirectory();
      if (await areSameDirectories(libraryHandle, directoryHandle)) {
        await refreshDirectoryStatus();
      }
      if (!await refreshLocalArchiveIndex(false)) {
        showToast("无法读取所选漫画库，请确认目录可用后重新选择。", "warning");
        return;
      }
      authorized = true;
    }
    if (authorized) {
      renderAll();
    }
  } catch (error) {
    if (error?.name !== "AbortError") showToast(readableError(error), "error");
  } finally {
    permissionPending = false;
    syncPanelIntentActionState();
  }
  if (authorized) {
    await continuePendingScanIntent();
  }
}

async function handleDirectoryAction() {
  if (busy || permissionPending) return;
  permissionPending = true;
  syncPanelIntentActionState();
  let directoryUpdated = false;
  try {
    if (directoryHandle) {
      const permission = await queryDirectoryPermission(directoryHandle);
      if (permission === "prompt") {
        const granted = await ensureDirectoryPermission(directoryHandle, true);
        if (granted) {
          await refreshDirectoryStatus();
          directoryUpdated = true;
          showToast("已恢复目录写入权限。", "success");
        }
      }
    }
    if (!directoryUpdated) {
      directoryHandle = await chooseDirectory();
      await refreshDirectoryStatus();
      directoryUpdated = true;
      showToast(`已选择目录：${directoryHandle.name}`, "success");
    }
    if (directoryUpdated && libraryHandle && await areSameDirectories(directoryHandle, libraryHandle)) {
      const libraryReady = await refreshLocalArchiveIndex(false).catch(() => false);
      if (libraryReady) renderAll();
    }
  } catch (error) {
    if (error?.name !== "AbortError") showToast(readableError(error), "error");
  } finally {
    permissionPending = false;
    syncPanelIntentActionState();
  }
  if (directoryUpdated && lastLibraryPermission === "granted") {
    await continuePendingScanIntent();
  }
}

async function refreshDirectoryStatus() {
  const permission = await queryDirectoryPermission(directoryHandle);
  lastDirectoryPermission = permission;
  const statusElement = elements["directory-status"];
  const nameElement = elements["directory-name"];
  const button = elements["choose-directory-btn"];
  const indicator = elements["directory-indicator"];
  if (!statusElement || !nameElement || !button) return;

  const isOnline = permission === "granted";
  const isError = permission === "unavailable" || permission === "denied";
  const isWarn = permission === "prompt";

  statusElement.dataset.state = permission;
  indicator?.classList.toggle("is-online", isOnline);
  indicator?.classList.toggle("is-warn", isWarn);
  indicator?.classList.toggle("is-error", isError);
  elements["directory-control-card"]?.classList.toggle("is-warn", isWarn);
  elements["directory-control-card"]?.classList.toggle("is-error", isError);
  button.classList.toggle("button-warning-soft", isWarn);
  button.classList.toggle("button-secondary", !isWarn);

  if (permission === "granted") {
    statusElement.textContent = "已连接";
    nameElement.textContent = directoryHandle.name;
    nameElement.title = directoryHandle.name;
    button.textContent = "更换目录";
  } else if (permission === "prompt") {
    statusElement.textContent = "需要授权";
    nameElement.textContent = directoryHandle?.name || "未选择";
    nameElement.title = nameElement.textContent;
    button.textContent = "重新授权";
  } else if (permission === "unavailable") {
    statusElement.textContent = "目录不可用";
    nameElement.textContent = directoryHandle?.name || "未选择";
    nameElement.title = nameElement.textContent;
    button.textContent = "重新选择";
  } else {
    statusElement.textContent = "未连接";
    nameElement.textContent = "未选择";
    nameElement.title = "未选择目录";
    button.textContent = "选择目录";
  }

  const pill = document.querySelector('[data-dir-toggle="save"]');
  pill?.classList.toggle("is-warn", isWarn);
  pill?.classList.toggle("is-error", isError);
  elements["directory-pill-dot"]?.classList.toggle("is-online", isOnline);
  elements["directory-pill-dot"]?.classList.toggle("is-warn", isWarn);
  elements["directory-pill-dot"]?.classList.toggle("is-error", isError);
  if (elements["directory-pill-status"]) {
    elements["directory-pill-status"].textContent = isOnline ? "可写" : statusElement.textContent;
  }
  if (elements["directory-pill-name"]) {
    elements["directory-pill-name"].textContent = nameElement.textContent;
  }
  if (elements["dock-save-target"]) {
    elements["dock-save-target"].textContent = isOnline
      ? `写入 ${directoryHandle.name}`
      : `保存目录：${statusElement.textContent}`;
  }
  syncDirectoryOverview();
  scheduleDirSummarySync(true);
}

async function handleLibraryAction() {
  if (busy || permissionPending) return;
  permissionPending = true;
  syncPanelIntentActionState();
  let authorized = false;
  try {
    if (libraryHandle) {
      const permission = await queryLibraryPermission(libraryHandle);
      if (permission === "prompt") {
        const { granted } = await requestLibraryReadAccess();
        if (granted && await refreshLocalArchiveIndex(false, [], { permissionAlreadyGranted: true })) {
          authorized = true;
          renderAll();
          showToast("已恢复本地漫画库读取权限。", "success");
        }
      }
    }
    if (!authorized) {
      // 恢复授权未完成或需更换目录时，回落到目录选择器，避免被困在 prompt 态无法换选目录。
      libraryHandle = await chooseLibraryDirectory();
      if (await areSameDirectories(libraryHandle, directoryHandle)) {
        await refreshDirectoryStatus();
      }
      if (!await refreshLocalArchiveIndex(false)) {
        showToast("无法读取所选漫画库，请确认目录可用后重新选择。", "warning");
        return;
      }
      authorized = true;
      renderAll();
      showToast(`已连接本地漫画库：${libraryHandle.name}`, "success");
    }
  } catch (error) {
    if (error?.name !== "AbortError") showToast(readableError(error), "error");
  } finally {
    permissionPending = false;
    syncPanelIntentActionState();
  }
  if (authorized) {
    await continuePendingScanIntent();
  }
}

async function refreshLibraryStatus() {
  const permission = await queryLibraryPermission(libraryHandle);
  lastLibraryPermission = permission;
  const status = elements["library-status"];
  const name = elements["library-name"];
  const button = elements["choose-library-btn"];
  const indicator = elements["library-indicator"];
  if (!status || !name || !button) return;

  const isOnline = permission === "granted";
  const isError = permission === "unavailable" || permission === "denied";
  const isWarn = permission === "prompt";

  status.dataset.state = permission;
  indicator?.classList.toggle("is-online", isOnline);
  indicator?.classList.toggle("is-warn", isWarn);
  indicator?.classList.toggle("is-error", isError);
  elements["library-control-card"]?.classList.toggle("is-warn", isWarn);
  elements["library-control-card"]?.classList.toggle("is-error", isError);
  button.classList.toggle("button-warning-soft", isWarn);
  button.classList.toggle("button-secondary", !isWarn);

  name.textContent = libraryHandle?.name || "未选择目录";
  name.title = libraryHandle?.name || "请选择包含漫画名子目录的根目录";
  status.textContent = isOnline ? `已连接 · ${localArchiveCount} 个 ZIP`
    : isWarn ? "需要授权"
      : permission === "missing" ? "未连接" : "目录不可用";
  button.textContent = isOnline ? "更换漫画库"
    : isWarn ? "重新授权"
      : permission === "missing" ? "选择漫画库" : "重新选择漫画库";

  const pill = document.querySelector('[data-dir-toggle="library"]');
  pill?.classList.toggle("is-warn", isWarn);
  pill?.classList.toggle("is-error", isError);
  elements["library-pill-dot"]?.classList.toggle("is-online", isOnline);
  elements["library-pill-dot"]?.classList.toggle("is-warn", isWarn);
  elements["library-pill-dot"]?.classList.toggle("is-error", isError);
  if (elements["library-pill-status"]) {
    elements["library-pill-status"].textContent = isOnline
      ? `${localArchiveCount} ZIP`
      : status.textContent;
  }
  if (elements["library-pill-name"]) {
    elements["library-pill-name"].textContent = name.textContent;
  }
  syncDirectoryOverview();
  scheduleDirSummarySync(true);
}

function localArchiveFor(comicName, title, aid) {
  return localArchiveIndex && findLocalArchive(localArchiveIndex, comicName, title, aid);
}

function localReplacementFor(comicName, title) {
  return localArchiveIndex && findUncensoredReplacement(localArchiveIndex, comicName, title);
}

function hasLocalReplacement(album, watch) {
  return Boolean(localReplacementFor(watch.prefix, album.title));
}

async function refreshLocalArchiveIndex(
  requestPermission = false,
  extraComicNames = [],
  { permissionAlreadyGranted = false } = {}
) {
  localArchiveIndex = null;
  localArchiveCount = 0;
  if (
    !libraryHandle ||
    (!permissionAlreadyGranted && !await ensureLibraryPermission(libraryHandle, requestPermission))
  ) {
    await refreshLibraryStatus();
    return false;
  }
  const comicNames = [
    ...state.watches.map((watch) => watch.prefix),
    ...state.updates.map((record) => record.comicName),
    ...extraComicNames
  ];
  const index = await scanLocalArchiveIndex(
    libraryHandle,
    comicNames,
    "library"
  );
  if (directoryHandle && await queryDirectoryPermission(directoryHandle) === "granted") {
    try {
      const sameRoot = directoryHandle === libraryHandle ||
        await directoryHandle.isSameEntry?.(libraryHandle);
      const saveIndex = sameRoot ? new Map() :
        await scanLocalArchiveIndex(directoryHandle, comicNames, "save");
      for (const [comicName, archives] of saveIndex) {
        const existing = index.get(comicName) || [];
        index.set(comicName, [...existing, ...archives]);
      }
    } catch {
      // 保存目录是补充来源；外置卷暂时不可用不影响已授权漫画库的查重。
    }
  }
  localArchiveCount = [...index.values()].reduce((total, archives) => total + archives.length, 0);
  if (localArchiveCount === 0 && state.updates.some((record) =>
    record.status === UPDATE_STATUS.DOWNLOADED
  )) {
    throw new Error("所选漫画库未找到任何已下载 ZIP；请选包含“漫画名”子目录的根目录。");
  }
  localArchiveIndex = index;
  const checkedAt = new Date().toISOString();
  lastLibraryCheckedAt = checkedAt;
  if (state.updates.length) {
    await commitState((latest) => {
      latest.updates = latest.updates.map((record) => {
        const archive = localArchiveFor(record.comicName, record.title, record.downloadAid || record.aid);
        const replacement = localReplacementFor(record.comicName, record.title);
        const next = {
          ...record,
          localCheckedAt: checkedAt,
          localFilePresent: Boolean(archive),
          replacement: replacement || null
        };
        if (archive) {
          next.localFilePath = archive.relativePath;
          next.status = UPDATE_STATUS.DOWNLOADED;
          next.selected = false;
          next.filePath = record.status === UPDATE_STATUS.DOWNLOADED && record.filePath
            ? record.filePath : archive.relativePath;
          next.downloadMethod = "local";
          next.error = null;
          next.replacementCleanupError = replacement
            ? record.replacementCleanupError ||
              `无修正版已存在，但旧版 ${replacement.relativePath} 仍在；请手动清理。`
            : null;
        } else if (replacement) {
          // 尊重用户对无修正洗版的忽略决策；已有待处理项保留原勾选状态。
          if (record.status !== UPDATE_STATUS.IGNORED) {
            if (record.status === UPDATE_STATUS.DOWNLOADED && !record.previousFilePath) {
              next.previousFilePath = record.filePath || null;
            }
            next.status = UPDATE_STATUS.PENDING;
            next.selected = record.status === UPDATE_STATUS.PENDING
              ? Boolean(record.selected)
              : true;
            next.error = null;
          }
        } else if (next.replacementCleanupError) {
          next.replacementCleanupError = null;
        }
        return next;
      });
    });
  }
  await refreshLibraryStatus();
  return true;
}

async function handleWatchSubmit(event) {
  event.preventDefault();
  if (busy || permissionPending) return;
  const prefix = elements["watch-prefix-input"]?.value.trim();
  if (!prefix) return;

  const normalizedPrefix = normalizeTitle(prefix);
  const duplicate = state.watches.find(
    (watch) =>
      normalizeTitle(watch.prefix) === normalizedPrefix && watch.id !== editingWatchId
  );
  if (duplicate) {
    showToast("该标题前缀已在关注列表中。", "warning");
    return;
  }

  let libraryGranted = false;
  permissionPending = true;
  try {
    libraryGranted = Boolean(libraryHandle && await ensureLibraryPermission(libraryHandle, true));
  } catch (error) {
    showToast(readableError(error), "error");
    return;
  } finally {
    permissionPending = false;
  }
  if (!libraryGranted) {
    showToast("请先选择并授权本地漫画库，避免把已下载章节重新列为待下载。", "warning");
    await refreshLibraryStatus();
    return;
  }

  setBusy(true, "正在建立关注基线…");
  try {
    await refreshLocalArchiveIndex(false, [prefix]);
    await refreshCurrentPageSnapshot();
    const baseline = await findBaseline(prefix);
    const id = editingWatchId || crypto.randomUUID();
    const previous = state.watches.find((watch) => watch.id === editingWatchId);
    const watch = {
      id,
      prefix,
      normalizedPrefix,
      enabled: previous?.enabled ?? true,
      baselineAid: baseline.aid,
      collectionBaselineAid: baseline.collectionBaselineAid || null,
      collectionBaselineChapterIds: baseline.collectionBaselineChapterIds || null,
      baselineKind: baseline.kind,
      baselineTitle: baseline.title,
      isCollection: Boolean(baseline.isCollection),
      createdAt: previous?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // 先以非持久化模式抓完当前页/标签页候选，成功后再在单次锁内原子落盘，避免中途报错留下半提交状态。
    const tagImport = await importCurrentTagPages([watch], { includeCurrentPage: true, persist: false });
    let imported = [];
    await commitState((latest) => {
      if (editingWatchId) {
        latest.watches = latest.watches.map((item) => (item.id === id ? watch : item));
        addActivity(latest, "info", `已更新关注“${prefix}”并重新建立基线；原进度记录已保留。`);
      } else {
        latest.watches.push(watch);
        addActivity(latest, "info", `已添加关注“${prefix}”。`);
      }
      if (tagImport.albums.length > 0) {
        const result = createUpdateCandidates({
          albums: tagImport.albums,
          watchItems: [watch],
          existingRecords: latest.updates,
          findLocalArchive: localArchiveFor,
          findLocalReplacement: localReplacementFor,
          detectedAt: new Date().toISOString()
        });
        latest.updates = result.records;
        imported = result.added;
      }
      if (imported.length > 0) {
        addActivity(
          latest,
          "success",
          `已从当前标签 ${tagImport.pagesScanned || 1} 页加入 ${imported.length} 个章节。`
        );
      }
    });
    cancelWatchEdit();
    renderAll();
    showToast(
      imported.length > 0
        ? `已识别 ${tagImport.pagesScanned || 1} 页，共 ${imported.length} 个章节。`
        : baseline.kind === "series"
          ? `基线已设为：${formatBaselineLabel(watch)}`
        : "20 页内未找到该漫画，已按当前最新 aid 建立时间边界。",
      imported.length > 0 || baseline.kind === "series" ? "success" : "warning"
    );
  } catch (error) {
    showToast(readableError(error), "error");
  } finally {
    setBusy(false);
  }
}

async function findBaseline(prefix) {
  let newestGlobal = null;
  const temporaryWatch = { id: "baseline", prefix, enabled: true };
  if (
    currentPageSnapshot?.detailAid &&
    normalizeTitle(currentPageSnapshot.title).includes(normalizeTitle(prefix))
  ) {
    return baselineFromAlbum({
      aid: currentPageSnapshot.detailAid,
      title: prefix,
      url: currentPageSnapshot.url,
      isCollection: false
    });
  }
  const tagPlan = buildTagPageScanPlan(
    currentPageSnapshot?.url,
    MAX_TAG_SCAN_PAGES
  );
  const firstTagPage = tagPlan[0];
  const currentTagPage = parseTagListingUrl(currentPageSnapshot?.url)?.page;
  let baselineAlbums = currentPageSnapshot?.albums || [];
  // 已位于标签第 1 页（无论 URL 是否带 page-1-）时直接复用当前快照，避免冗余抓页。
  if (firstTagPage && currentTagPage !== 1) {
    const html = await fetchText(firstTagPage.url);
    baselineAlbums = parseAlbumListHtml(html, { baseUrl: firstTagPage.url });
  }
  const currentMatches = baselineAlbums
    .filter(
      (album) => findLongestPrefixMatch(album.title, [temporaryWatch]) === temporaryWatch
    )
    .sort((a, b) => Number(b.aid) - Number(a.aid));
  if (currentMatches.length > 0) {
    return baselineFromAlbum(currentMatches[0]);
  }
  for (let page = 1; page <= MAX_SCAN_PAGES; page += 1) {
    setScanProgress(page, MAX_SCAN_PAGES, `正在查找“${prefix}”的当前章节`);
    const albums = await loadAlbumPage(page);
    if (!newestGlobal) newestGlobal = albums[0];
    const match = albums.find(
      (album) => findLongestPrefixMatch(album.title, [temporaryWatch]) === temporaryWatch
    );
    if (match) {
      return baselineFromAlbum(match);
    }
  }
  if (!newestGlobal) throw new Error("栏目中没有可用的漫画条目。");
  return {
    aid: newestGlobal.aid,
    title: newestGlobal.title,
    kind: "global"
  };
}

async function baselineFromAlbum(album) {
  const items = await resolveDownloadItems(album);
  return buildBaselineFromDownloadItems(album, items);
}

function handleWatchListClick(event) {
  const button = event.target.closest("button[data-action]");
  if (!button || busy) return;
  const watch = state.watches.find((item) => item.id === button.dataset.id);
  if (!watch) return;

  if (button.dataset.action === "edit") {
    editingWatchId = watch.id;
    elements["watch-prefix-input"].value = watch.prefix;
    elements["watch-prefix-input"].focus();
    elements["watch-form"]?.classList.add("is-editing");
    if (elements["watch-form-hint"]) elements["watch-form-hint"].textContent = "保存后将重新建立扫描基线";
    setButtonLabel(elements["watch-submit-btn"], "保存");
    elements["watch-cancel-edit"]?.removeAttribute("hidden");
  } else if (button.dataset.action === "delete") {
    void deleteWatch(watch);
  }
}

function handleWatchListChange(event) {
  const toggle = event.target.closest('input[data-action="toggle"]');
  if (!toggle) return;
  if (busy) {
    // 忙碌期间阻止变更并立即还原开关视觉状态，避免与实际 watch.enabled 脱节。
    toggle.checked = !toggle.checked;
    return;
  }
  const watchId = toggle.dataset.id;
  const enabled = toggle.checked;
  void commitState((latest) => {
    const watch = latest.watches.find((item) => item.id === watchId);
    if (!watch) return;
    watch.enabled = enabled;
    watch.updatedAt = new Date().toISOString();
    addActivity(latest, "info", `${enabled ? "已启用" : "已停用"}关注“${watch.prefix}”。`);
  }).then(renderAll);
}

async function deleteWatch(watch) {
  const confirmed = await confirmAction(
    "删除关注",
    `删除“${watch.prefix}”及其待处理记录？已下载文件不会被删除。`
  );
  if (!confirmed) return;
  await commitState((latest) => {
    latest.watches = latest.watches.filter((item) => item.id !== watch.id);
    // 仅移除该关注下未完成记录（pending/failed），保留 downloaded 与 ignored 历史以便重新关注后去重。
    latest.updates = latest.updates.filter(
      (item) =>
        item.watchId !== watch.id ||
        ![UPDATE_STATUS.PENDING, UPDATE_STATUS.FAILED].includes(item.status)
    );
    addActivity(latest, "info", `已删除关注“${watch.prefix}”。`);
  });
  if (editingWatchId === watch.id) cancelWatchEdit();
  renderAll();
}

function cancelWatchEdit() {
  editingWatchId = null;
  elements["watch-form"]?.reset();
  elements["watch-form"]?.classList.remove("is-editing");
  if (elements["watch-form-hint"]) elements["watch-form-hint"].textContent = "匹配当前页 & 韩漫栏目";
  setButtonLabel(elements["watch-submit-btn"], "添加");
  elements["watch-cancel-edit"]?.setAttribute("hidden", "");
}

async function scanForUpdates({
  allowPermissionRequest = true,
  skipLibraryIndexRefresh = false
} = {}) {
  if (busy || permissionPending) return;
  const watches = state.watches.filter((watch) => watch.enabled);
  if (watches.length === 0) {
    showToast("请先添加并启用至少一个关注项。", "warning");
    return;
  }

  pendingPanelIntent = null;
  if (!skipLibraryIndexRefresh) {
    setBusy(true, "正在核对本地漫画库…");
    try {
      let permissionAlreadyGranted = false;
      if (allowPermissionRequest && libraryHandle && await queryLibraryPermission(libraryHandle) === "prompt") {
        const { granted } = await requestLibraryReadAccess();
        if (!granted) {
          await refreshLibraryStatus();
          panelTaskCompleted = false;
          setBusy(false);
          if (activePanelIntent?.intent === "scan") {
            promptScanAuthorizationBanner();
          } else {
            showToast("请先选择并授权本地漫画库，再检查更新。", "warning");
          }
          return;
        }
        permissionAlreadyGranted = true;
      }
      if (!await refreshLocalArchiveIndex(allowPermissionRequest, [], { permissionAlreadyGranted })) {
        panelTaskCompleted = false;
        setBusy(false);
        // 自动检查期间若发现权限已回退为 prompt/missing，切回一键授权横幅，绝不无手势弹窗报错。
        if (!allowPermissionRequest && activePanelIntent?.intent === "scan") {
          promptScanAuthorizationBanner();
          return;
        }
        const message = elements["library-status"]?.dataset.state === "unavailable"
          ? "本地漫画库暂时无法访问，请重新选择漫画库后再检查更新。"
          : "请先选择并授权本地漫画库，再检查更新。";
        showToast(message, "warning");
        return;
      }
    } catch (error) {
      panelTaskCompleted = false;
      showToast(`本地漫画库检查失败：${readableError(error)}`, "error");
      setBusy(false);
      return;
    }
  }

  if (activePanelIntent?.intent === "scan" && directoryDrawerOpen) {
    setDirectoryDrawerOpen(false);
  }
  setBusy(true, "正在检查更新…");
  const reachedBoundary = new Map(watches.map((watch) => [watch.id, false]));
  const newestMatches = new Map();
  const newestCollectionMatches = new Map();
  // 单次手动检查全程共享同一份父合集清单缓存，避免当前页导入与合集复查重复抓取同一下载页。
  const collectionCache = new Map();
  const collectionErrors = [];
  let directCollectionsScanned = 0;
  let pagesScanned = 0;
  let tagPagesScanned = 0;
  let totalAdded = 0;

  try {
    await refreshCurrentPageSnapshot();
    const tagImport = await importCurrentTagPages(watches, { collectionCache });
    tagPagesScanned = tagImport.pagesScanned;
    totalAdded += tagImport.added.length;
    for (const watch of watches) {
      if (!watch.isCollection || !watch.baselineAid) continue;
      setScanProgress(0, MAX_SCAN_PAGES, `正在复查合集“${watch.prefix}”`);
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
        const addedFromCollection = await applyCandidateAlbums(albums, [watch]);
        totalAdded += addedFromCollection.length;
        const baseline = buildBaselineFromDownloadItems({ aid: sourceAid, title: watch.prefix }, items);
        const mergedChapterIds = [...new Set([
          ...(watch.collectionBaselineChapterIds || []).map(String),
          ...baseline.collectionBaselineChapterIds
        ])];
        const updatedAt = new Date().toISOString();
        watch.collectionBaselineAid = baseline.collectionBaselineAid;
        watch.collectionBaselineChapterIds = mergedChapterIds;
        watch.baselineTitle = baseline.title;
        watch.updatedAt = updatedAt;
        await commitState((latest) => {
          const targetWatch = latest.watches.find((item) => item.id === watch.id);
          if (!targetWatch) return;
          targetWatch.collectionBaselineAid = baseline.collectionBaselineAid;
          targetWatch.collectionBaselineChapterIds = [...new Set([
            ...(targetWatch.collectionBaselineChapterIds || []).map(String),
            ...baseline.collectionBaselineChapterIds
          ])];
          targetWatch.baselineTitle = baseline.title;
          targetWatch.updatedAt = updatedAt;
        });
        reachedBoundary.set(watch.id, true);
        directCollectionsScanned += 1;
      } catch (error) {
        // 单个合集复查失败时仅记录错误并继续扫描其余关注项，不中断整轮检查。
        const reason = readableError(error);
        collectionErrors.push(`“${watch.prefix}”：${reason}`);
        await commitState((latest) => {
          addActivity(latest, "error", `复查合集“${watch.prefix}”失败：${reason}`);
        });
      }
    }
    for (let page = 1; page <= MAX_SCAN_PAGES && ![...reachedBoundary.values()].every(Boolean); page += 1) {
      pagesScanned = page;
      setScanProgress(page, MAX_SCAN_PAGES, "正在读取韩漫/汉化栏目");
      const albums = await loadAlbumPage(page);
      const expandedAlbums = await expandMatchedCollections(albums, watches, collectionCache);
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

      const addedOnPage = await applyCandidateAlbums(eligibleAlbums, watches);
      totalAdded += addedOnPage.length;

      for (const watchId of findReachedBaselineIds(albums, watches)) {
        reachedBoundary.set(watchId, true);
      }
      if ([...reachedBoundary.values()].every(Boolean)) break;
    }

    const incomplete = watches.filter((watch) => !reachedBoundary.get(watch.id));
    const watchPatches = new Map();
    for (const watch of watches) {
      if (!reachedBoundary.get(watch.id)) continue;
      const newest = newestMatches.get(watch.id);
      const collection = newestCollectionMatches.get(watch.id);
      if (collection && Number(collection.sourceAid) >= Number(watch.baselineAid)) {
        const previousIds = String(collection.sourceAid) === String(watch.baselineAid) &&
          Array.isArray(watch.collectionBaselineChapterIds)
          ? watch.collectionBaselineChapterIds : [];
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
      } else if (newest && Number(newest.aid) > Number(watch.baselineAid)) {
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
    await commitState((latest) => {
      for (const targetWatch of latest.watches) {
        const patch = watchPatches.get(targetWatch.id);
        if (patch) Object.assign(targetWatch, patch);
      }
      latest.lastScanAt = scanFinishedAt;
      addActivity(
        latest,
        hasWarnings ? "warning" : "success",
        `${tagPagesScanned ? `扫描标签 ${tagPagesScanned} 页、` : ""}${directCollectionsScanned ? `复查合集 ${directCollectionsScanned} 项、` : ""}扫描栏目 ${pagesScanned} 页，发现 ${totalAdded} 个新章节${
          incomplete.length ? `；${incomplete.length} 个关注项未到达基线` : ""
        }${collectionErrors.length ? `；${collectionErrors.length} 个合集复查失败` : ""}。`
      );
    });
    renderAll();
    showToast(
      collectionErrors.length
        ? `发现 ${totalAdded} 个更新，但有 ${collectionErrors.length} 个合集复查失败。`
        : incomplete.length
          ? `发现 ${totalAdded} 个更新，但扫描到 20 页仍有基线未找到。`
          : `检查完成，发现 ${totalAdded} 个新章节。`,
      hasWarnings ? "warning" : "success"
    );
  } catch (error) {
    panelTaskCompleted = false;
    await commitState((latest) => {
      addActivity(latest, "error", `检查更新失败：${readableError(error)}`);
    });
    renderAll();
    showToast(readableError(error), "error");
  } finally {
    setBusy(false);
  }
}

function isActionableStatus(status) {
  return status === UPDATE_STATUS.PENDING || status === UPDATE_STATUS.FAILED;
}

function handleUpdateSelection(event) {
  const checkbox = event.target.closest(".update-checkbox");
  if (!checkbox) return;
  if (busy) {
    checkbox.checked = !checkbox.checked;
    return;
  }
  const targetKey = checkbox.dataset.recordKey;
  const checked = checkbox.checked;
  let updatedAny = false;
  let needsFullRender = false;
  void commitState((latest) => {
    const anchor = latest.updates.find((item) => updateKey(item) === targetKey);
    if (!anchor) {
      needsFullRender = true;
      return;
    }
    // 同步更新同版本等价章节组内所有可操作记录，避免 bundle 与 album 勾选态撕裂；
    // 已被后台置为 downloaded/ignored 的终态记录绝不改写。
    for (const item of latest.updates) {
      if (!isSameVersionEquivalentUpdate(item, anchor)) continue;
      if (isActionableStatus(item.status)) {
        item.selected = checked;
        updatedAny = true;
      } else if (item.status === UPDATE_STATUS.DOWNLOADED || item.status === UPDATE_STATUS.IGNORED) {
        needsFullRender = true;
      }
    }
  }).then(() => {
    if (!updatedAny || needsFullRender) renderAll();
    else renderActions();
  });
}

function handleUpdateGroupToggle(event) {
  const toggle = event.target.closest(".update-group-toggle");
  if (!toggle || !event.currentTarget.contains(toggle)) return;
  const group = toggle.closest(".update-group");
  const rows = group?.querySelector(".update-group-rows");
  const comicName = toggle.dataset.comicName;
  if (!rows || !comicName) return;

  const expanded = toggle.getAttribute("aria-expanded") !== "true";
  toggle.setAttribute("aria-expanded", String(expanded));
  group?.classList.toggle("is-open", expanded);
  rows.hidden = !expanded;
  if (expanded) {
    expandedUpdateGroups.add(comicName);
    // 折叠分组首次展开时再惰性创建章节行 DOM，避免大量历史章节在收起时造成渲染卡顿。
    if (rows.dataset.rendered !== "true") {
      const records = currentUpdateGroups.get(comicName) || [];
      rows.replaceChildren(...records.map(renderUpdateRow));
      rows.dataset.rendered = "true";
    }
  } else {
    expandedUpdateGroups.delete(comicName);
  }
}

function handleSelectAll(event) {
  if (busy) return;
  const checked = event.target.checked;
  void commitState((latest) => {
    const actionable = reconcileEquivalentChapterUpdates(latest.updates).filter((record) =>
      isActionableStatus(record.status)
    );
    // 仅在锁内批量切换可操作等价组的勾选状态，绝不触碰后台已完成的终态记录。
    for (const record of latest.updates) {
      if (!isActionableStatus(record.status)) continue;
      if (actionable.some((target) => isSameVersionEquivalentUpdate(record, target))) {
        record.selected = checked;
      }
    }
  }).then(() => {
    // 仅同步内存分组数据、已渲染的可见复选框与操作栏计数，绝不重建折叠分组的隐藏行或丢失组头焦点。
    const visible = visibleUpdates();
    currentUpdateGroups = groupVisibleUpdates(visible);
    const selectedByKey = new Map(visible.map((record) => [updateKey(record), Boolean(record.selected)]));
    const list = elements["updates-list"];
    if (list) {
      for (const checkbox of list.querySelectorAll(".update-checkbox")) {
        const key = checkbox.dataset.recordKey;
        if (selectedByKey.has(key)) checkbox.checked = selectedByKey.get(key);
      }
    }
    renderActions(visible);
  });
}

async function ignoreSelected() {
  if (busy) return;
  const selected = actionableUpdates().filter((record) => record.selected);
  if (selected.length === 0) return;
  const confirmed = await confirmAction(
    "忽略所选更新",
    `将 ${selected.length} 个章节标记为已忽略？它们不会在后续扫描中再次出现。`
  );
  if (!confirmed) return;
  const ignoredAt = new Date().toISOString();
  let ignoredGroups = 0;
  await commitState((latest) => {
    const ignoredRecordKeys = new Set();
    for (const target of selected) {
      let groupMatched = false;
      for (const item of latest.updates) {
        if (!isSameVersionEquivalentUpdate(item, target)) continue;
        if (!isActionableStatus(item.status)) continue;
        ignoredRecordKeys.add(updateKey(item));
        groupMatched = true;
      }
      if (groupMatched) ignoredGroups += 1;
    }
    if (ignoredRecordKeys.size === 0) return;
    // 同版本等价组内所有可操作记录一并置为 IGNORED，避免忽略后经由另一条原始记录复活。
    latest.updates = latest.updates.map((record) =>
      ignoredRecordKeys.has(updateKey(record)) && isActionableStatus(record.status)
        ? transitionUpdate(record, UPDATE_STATUS.IGNORED, { ignoredAt })
        : record
    );
    addActivity(latest, "info", `已忽略 ${ignoredGroups} 个章节。`);
  });
  renderAll();
}

async function retryFailed() {
  if (busy) return;
  const failedKeys = visibleUpdates()
    .filter((record) => record.status === UPDATE_STATUS.FAILED)
    .map(updateKey);
  if (failedKeys.length === 0) {
    showToast("当前没有失败任务。", "info");
    return;
  }
  // 仅提交失败项键集合，绝不修改或顺带下载已勾选的普通待处理项与洗版项。
  await downloadRecords(failedKeys);
}

async function downloadSelected() {
  if (busy) return;
  const selected = actionableUpdates().filter((record) => record.selected);
  if (selected.length === 0) {
    showToast("本地已有文件，或当前没有选中的待下载章节。", "info");
    return;
  }
  await downloadRecords(selected.map(updateKey));
}

async function downloadRecords(recordKeys) {
  if (busy || permissionPending) return;
  const keySet = new Set(recordKeys);
  const selected = actionableUpdates().filter((record) => keySet.has(updateKey(record)));
  if (selected.length === 0) {
    showToast("本地已有文件，或当前没有可下载的章节。", "info");
    return;
  }

  // 仅依据本批次目标决定是否需要漫画库写权限，并在权限询问期间防重入。
  const needsLibraryWrite = selected.some((record) => record.replacement?.source === "library");
  permissionPending = true;
  try {
    if (needsLibraryWrite && !await ensureLibraryWritePermission(libraryHandle, true)) {
      showToast("替换无修正版需要对旧 ZIP 所在漫画库授予写入权限；原文件不会被删除。", "warning");
      return;
    }
    const permission = await ensureDirectoryPermission(directoryHandle, true).catch(() => false);
    if (!permission) {
      await refreshDirectoryStatus();
      showToast("请先选择并授权目标目录。", "warning");
      return;
    }
    if (needsLibraryWrite && !await ensureLibraryWritePermission(libraryHandle, false)) {
      showToast("漫画库需要写入授权才能替换旧版；请再次点击下载并完成授权。", "warning");
      return;
    }
  } finally {
    permissionPending = false;
  }

  setBusy(true, `准备下载 ${selected.length} 个章节…`);
  let succeeded = 0;
  let failed = 0;
  const refreshedCollections = new Map();

  try {
    for (let index = 0; index < selected.length; index += 1) {
      const selectedRecord = selected[index];
      let activeRecord = null;
      let activeKey = null;

      await commitState((latest) => {
        const group = latest.updates.filter((item) =>
          isSameVersionEquivalentUpdate(item, selectedRecord)
        );
        if (group.length === 0) return;
        const [projected] = reconcileEquivalentChapterUpdates(group);
        // 若该章节在开始下载前已由后台或另一窗口置为终态，直接跳过不重复下载。
        if (!projected || !isActionableStatus(projected.status)) return;

        // 优先流转与投影键一致的可操作原记录；若该原记录已处终态，则流转等价组内其他可操作记录，避免非法状态迁移。
        const exactMatch = group.find(
          (item) => updateKey(item) === updateKey(selectedRecord) && isActionableStatus(item.status)
        );
        const actionableTarget = exactMatch || group.find((item) => isActionableStatus(item.status));
        if (!actionableTarget) return;

        activeKey = updateKey(actionableTarget);
        activeRecord = transitionUpdate(actionableTarget, UPDATE_STATUS.DOWNLOADING, {
          startedAt: new Date().toISOString()
        });
        latest.updates = latest.updates.map((item) =>
          updateKey(item) === activeKey ? activeRecord : item
        );
      });

      if (!activeRecord) continue;
      renderAll();

      try {
        setDownloadProgress(index, selected.length, activeRecord.title, 0, 0);
        let zipUrl = activeRecord.zipUrl;
        let nextDownloadPageUrl = activeRecord.downloadPageUrl;
        if (activeRecord.isCollection) {
          const sourceAid = String(activeRecord.sourceAid);
          if (!refreshedCollections.has(sourceAid)) {
            refreshedCollections.set(sourceAid, resolveDownloadItems({
              aid: sourceAid,
              title: activeRecord.comicName,
              isCollection: true
            }));
          }
          const currentItems = await refreshedCollections.get(sourceAid);
          const currentItem = currentItems.find(
            (item) => item.recordKey === activeKey
          );
          if (!currentItem) {
            throw new WnacgParseError("合集下载页中已找不到该子章节，请重新扫描。");
          }
          zipUrl = currentItem.zipUrl;
          nextDownloadPageUrl = currentItem.downloadPageUrl;
        }
        if (zipUrl && !isAllowedDownloadUrl(zipUrl)) {
          throw new WnacgParseError("记录中的合集下载地址不受信任，请重新扫描。");
        }
        if (!zipUrl) {
          const downloadHtml = await fetchText(nextDownloadPageUrl);
          zipUrl = parseDownloadPageHtml(downloadHtml, {
            baseUrl: nextDownloadPageUrl
          });
        }
        const response = await fetch(zipUrl, { cache: "no-store", credentials: "omit" });
        const replacement = activeRecord.replacement;
        const replacementRootHandle = replacement?.source === "library" ? libraryHandle
          : replacement?.source === "save" ? directoryHandle : null;
        const written = await writeZipReplacingArchive({
          rootHandle: directoryHandle,
          replacement,
          replacementRootHandle,
          comicName: activeRecord.comicName,
          title: activeRecord.title,
          aid: activeRecord.aid,
          response,
          onProgress: ({ written: bytes, total }) =>
            setDownloadProgress(index, selected.length, activeRecord.title, bytes, total)
        });
        const replacementCleanupError = written.replacementCleanupError
          ? `旧版 ${replacement.relativePath} 未删除：${readableError(written.replacementCleanupError)}`
          : null;
        const finishedAt = new Date().toISOString();
        const downloadedPatch = {
          downloadPageUrl: nextDownloadPageUrl,
          zipUrl,
          downloadedAt: finishedAt,
          filePath: written.relativePath,
          bytesWritten: written.bytesWritten,
          localCheckedAt: finishedAt,
          localFilePresent: true,
          localFilePath: written.relativePath,
          replacedFilePath: replacement?.relativePath || activeRecord.replacedFilePath || null,
          replacement: replacementCleanupError ? replacement : null,
          replacementCleanupError
        };
        await commitState((latest) => {
          latest.updates = latest.updates.map((item) => {
            if (updateKey(item) === activeKey) {
              return transitionUpdate(item, UPDATE_STATUS.DOWNLOADED, downloadedPatch);
            }
            // 同版本等价组内其他未完成记录同步收敛为已下载，防止界面再次回退显示待处理或失败。
            if (
              isSameVersionEquivalentUpdate(item, activeRecord) &&
              [UPDATE_STATUS.PENDING, UPDATE_STATUS.FAILED, UPDATE_STATUS.DOWNLOADING].includes(item.status)
            ) {
              return {
                ...item,
                status: UPDATE_STATUS.DOWNLOADED,
                selected: false,
                error: null,
                downloadedAt: finishedAt,
                filePath: written.relativePath,
                bytesWritten: written.bytesWritten,
                localCheckedAt: finishedAt,
                localFilePresent: true,
                localFilePath: written.relativePath,
                replacement: replacementCleanupError ? item.replacement : null,
                replacementCleanupError
              };
            }
            return item;
          });
          addActivity(latest, replacementCleanupError ? "warning" : "success",
            replacementCleanupError || (replacement
              ? `已下载无修正版并替换：${replacement.relativePath} → ${written.relativePath}`
              : `已下载：${written.relativePath}`));
        });
        succeeded += 1;
      } catch (error) {
        const message = readableError(error);
        const failedAt = new Date().toISOString();
        await commitState((latest) => {
          latest.updates = latest.updates.map((item) =>
            updateKey(item) === activeKey && item.status === UPDATE_STATUS.DOWNLOADING
              ? transitionUpdate(item, UPDATE_STATUS.FAILED, { failedAt, error: message })
              : item
          );
          addActivity(latest, "error", `下载失败“${activeRecord.title}”：${message}`);
        });
        failed += 1;
      }
      renderAll();
    }
  } finally {
    // 无论循环内部发生任何同步或异步异常，确保解除忙碌态并处理挂起的外部存储同步。
    setBusy(false);
  }

  showToast(
    `下载结束：成功 ${succeeded}，失败 ${failed}。`,
    failed > 0 ? "warning" : "success"
  );
}

function updateKey(record) {
  return String(record?.recordKey || `album:${record?.aid || ""}`);
}

function visibleUpdates() {
  return reconcileEquivalentChapterUpdates(state.updates);
}

function actionableUpdates(visible = visibleUpdates()) {
  return visible.filter((record) =>
    [UPDATE_STATUS.PENDING, UPDATE_STATUS.FAILED].includes(record.status)
  );
}

function groupVisibleUpdates(visible) {
  const sorted = [...visible].sort((a, b) =>
    String(b.detectedAt).localeCompare(String(a.detectedAt))
  );
  const groups = new Map();
  for (const record of sorted) {
    const key = record.comicName || "未分类";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return groups;
}

function renderAll() {
  // 单次渲染只执行一次等价章节归并，供更新列表与操作栏统计共享复用。
  const visible = visibleUpdates();
  renderWatches();
  renderUpdates(visible);
  renderActivity();
  renderActions(visible);
  renderLastScan();
}

function renderWatches() {
  const list = elements["watch-list"];
  if (!list) return;
  list.replaceChildren();
  elements["watch-empty"]?.toggleAttribute("hidden", state.watches.length > 0);
  if (elements["watch-count"]) elements["watch-count"].textContent = state.watches.length;
  if (state.watches.length === 0 && elements["watch-empty"]) {
    list.append(elements["watch-empty"]);
    return;
  }

  for (const watch of state.watches) {
    const item = createElement("article", watch.enabled ? "watch-item" : "watch-item is-paused");
    const main = createElement("div", "watch-item-main");
    const toggle = createElement("label", "switch");
    const checkbox = createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = watch.enabled;
    checkbox.dataset.action = "toggle";
    checkbox.dataset.id = watch.id;
    checkbox.setAttribute("aria-label", `${watch.enabled ? "停用" : "启用"}${watch.prefix}`);
    toggle.append(checkbox, createElement("span", "switch-track"));

    const copy = createElement("div", "watch-copy");
    const titleEl = textElement("strong", watch.prefix, "watch-title");
    titleEl.title = watch.prefix;
    const baselineLabel = formatBaselineLabel(watch);
    const meta = createElement("div", "watch-meta");
    meta.append(
      textElement(
        "span",
        baselineLabel.startsWith("已记录") ? baselineLabel : `基线 ${baselineLabel}`,
        "baseline-chip"
      ),
      textElement(
        "span",
        !watch.enabled ? "已停用" : watch.isCollection ? "合集复查" : "单话追踪",
        "watch-kind-label"
      )
    );
    copy.append(titleEl, meta);

    main.append(toggle, copy);
    const actions = createElement("div", "item-actions");
    actions.append(
      iconActionButton("edit", "edit", watch.id, "icon-button", "编辑关注项"),
      iconActionButton("trash", "delete", watch.id, "icon-button is-danger", "删除关注项")
    );
    item.append(main, actions);
    list.append(item);
  }
}

function renderUpdates(visible = visibleUpdates()) {
  const list = elements["updates-list"];
  if (!list) return;
  list.replaceChildren();
  const groups = groupVisibleUpdates(visible);
  currentUpdateGroups = groups;
  const isEmpty = groups.size === 0;
  elements["updates-empty"]?.toggleAttribute("hidden", !isEmpty);
  if (isEmpty && elements["updates-empty"]) {
    const hasWatches = state.watches.length > 0;
    if (elements["updates-empty-title"]) {
      elements["updates-empty-title"].textContent = hasWatches
        ? "全部关注漫画均为最新"
        : "尚未添加关注漫画";
    }
    if (elements["updates-empty-desc"]) {
      elements["updates-empty-desc"].textContent = hasWatches
        ? "点击右上角「检查更新」，新章节与待洗版内容会按漫画分组显示在这里"
        : "先在「关注漫画」页签添加漫画前缀，建立基线后即可检查更新";
    }
    elements["updates-empty-cta"]?.toggleAttribute("hidden", hasWatches);
    list.append(elements["updates-empty"]);
    return;
  }

  for (const comicName of expandedUpdateGroups) {
    if (!groups.has(comicName)) expandedUpdateGroups.delete(comicName);
  }

  let groupIndex = 0;
  for (const [comicName, records] of groups) {
    const expanded = expandedUpdateGroups.has(comicName);
    const group = createElement("section", expanded ? "update-group is-open" : "update-group");
    const heading = createElement("header", "update-group-header");
    const toggle = createElement("button", "update-group-toggle");
    const rows = createElement("div", "update-group-rows");
    const rowsId = `update-group-rows-${groupIndex}`;
    toggle.type = "button";
    toggle.dataset.comicName = comicName;
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.setAttribute("aria-controls", rowsId);
    const chevron = createElement("span", "update-group-chevron");
    chevron.setAttribute("aria-hidden", "true");
    chevron.append(createSvgIcon("chevron"));
    const title = createElement("strong", "update-group-title");
    const nameEl = textElement("span", comicName, "update-group-name");
    nameEl.title = comicName;
    title.append(nameEl);
    if (records.some((record) => [
      UPDATE_STATUS.PENDING,
      UPDATE_STATUS.FAILED,
      UPDATE_STATUS.DOWNLOADING
    ].includes(record.status))) {
      title.append(textElement("span", "有更新", "update-group-badge"));
    }
    toggle.append(
      chevron,
      title,
      textElement("span", `${records.length} 项`, "update-group-count")
    );
    heading.append(toggle);
    rows.id = rowsId;
    rows.hidden = !expanded;
    rows.setAttribute("role", "region");
    rows.setAttribute("aria-label", `${comicName}章节列表`);
    // 折叠态分组保持空容器（0 个隐藏行），点击展开时再惰性创建章节行 DOM。
    rows.dataset.rendered = String(expanded);
    if (expanded) {
      for (const record of records) rows.append(renderUpdateRow(record));
    }
    group.append(heading, rows);
    list.append(group);
    groupIndex += 1;
  }
}

function renderUpdateRow(record) {
  const row = createElement("article", `update-row status-${record.status}`);
  const selectable = [UPDATE_STATUS.PENDING, UPDATE_STATUS.FAILED].includes(record.status);
  const checkbox = createElement("input", "update-checkbox");
  checkbox.type = "checkbox";
  checkbox.dataset.recordKey = updateKey(record);
  checkbox.checked = Boolean(record.selected);
  checkbox.disabled = !selectable || busy;
  checkbox.setAttribute("aria-label", `选择${record.title}`);

  const checkboxLabel = createElement("label", "row-check");
  checkboxLabel.append(checkbox);

  const copy = createElement("div", "update-title-cell");
  const topRow = createElement("div", "update-row-top");
  const titleLink = createElement("a", "update-title");
  appendHighlightedTitle(titleLink, record.title);
  titleLink.href = record.sourceUrl;
  titleLink.target = "_blank";
  titleLink.rel = "noreferrer";
  topRow.append(
    titleLink,
    textElement("span", statusLabel(record.status), `status-pill is-${record.status}`)
  );

  const metaRow = createElement("div", "update-row-meta");
  metaRow.append(
    textElement("span", `#${record.aid}`, "update-aid"),
    textElement("span", "·", "update-meta-sep"),
    textElement("time", formatDate(record.detectedAt), "update-discovered")
  );

  copy.append(topRow, metaRow);
  if (record.replacement && record.status !== UPDATE_STATUS.DOWNLOADED) {
    copy.append(noteElement("replace", `将替换：${record.replacement.relativePath}`, "file-path is-replace"));
  }
  if (record.error) {
    copy.append(noteElement("alert", record.error, "update-error"));
  }
  if (record.replacementCleanupError) {
    copy.append(noteElement("alert", record.replacementCleanupError, "update-error"));
  }
  if (record.filePath) {
    copy.append(noteElement("file", record.filePath, "file-path"));
  }

  row.append(checkboxLabel, copy);
  return row;
}

function appendHighlightedTitle(target, title) {
  for (const part of splitTitleTags(title)) {
    if (!part.kind) {
      target.append(document.createTextNode(part.text));
      continue;
    }
    const tag = createElement("span", `title-token is-${part.kind}`);
    tag.textContent = part.text;
    target.append(tag);
  }
}

function renderActivity() {
  const list = elements["activity-list"];
  if (!list) return;
  list.replaceChildren();
  elements["activity-empty"]?.toggleAttribute("hidden", state.activity.length > 0);
  if (state.activity.length === 0 && elements["activity-empty"]) {
    list.append(elements["activity-empty"]);
    return;
  }
  for (const entry of state.activity.slice(0, 30)) {
    const row = createElement("li", `activity-item level-${entry.level}`);
    const dot = createElement("span", "activity-dot");
    dot.setAttribute("aria-hidden", "true");
    const body = createElement("div", "activity-body");
    const meta = createElement("div", "activity-meta");
    meta.append(
      textElement("span", activityLabel(entry.level), "activity-type"),
      textElement("time", formatDate(entry.createdAt), "activity-time")
    );
    body.append(meta, textElement("span", entry.message, "activity-message"));
    row.append(dot, body);
    list.append(row);
  }
}

function renderActions(visible = visibleUpdates()) {
  const actionable = actionableUpdates(visible);
  const selected = actionable.filter((record) => record.selected);
  const failed = visible.filter((record) => record.status === UPDATE_STATUS.FAILED);
  if (elements["pending-count"]) elements["pending-count"].textContent = actionable.length;
  if (elements["failed-count"]) elements["failed-count"].textContent = failed.length;
  if (elements["tab-pending-count"]) elements["tab-pending-count"].textContent = actionable.length;
  elements["tab-failed-pip"]?.toggleAttribute("hidden", failed.length === 0);
  if (elements["selection-count"]) {
    elements["selection-count"].textContent = actionable.length > 0
      ? `已选 ${selected.length} / ${actionable.length}`
      : "已选 0 项";
  }
  if (elements["download-selected-label"]) {
    elements["download-selected-label"].textContent = selected.length > 0
      ? `下载选中项 (${selected.length})`
      : "下载选中项";
  }
  if (elements["retry-failed-label"]) {
    elements["retry-failed-label"].textContent = failed.length > 0
      ? `重试 ${failed.length}`
      : "重试失败";
  }
  if (elements["retry-failed-btn"]) {
    elements["retry-failed-btn"].classList.toggle("button-danger-soft", failed.length > 0);
    elements["retry-failed-btn"].classList.toggle("button-ghost", failed.length === 0);
  }
  const allCheckbox = elements["select-all-updates"];
  if (allCheckbox) {
    allCheckbox.disabled = actionable.length === 0 || busy;
    allCheckbox.checked = actionable.length > 0 && selected.length === actionable.length;
    allCheckbox.indeterminate = selected.length > 0 && selected.length < actionable.length;
  }
  setDisabled(elements["download-selected-btn"], selected.length === 0 || busy);
  setDisabled(elements["ignore-selected-btn"], selected.length === 0 || busy);
  setDisabled(elements["retry-failed-btn"], failed.length === 0 || busy);
  setDisabled(elements["scan-btn"], busy || state.watches.every((watch) => !watch.enabled));
  setDisabled(elements["choose-directory-btn"], busy);
  setDisabled(elements["choose-library-btn"], busy);
  syncPanelIntentActionState();
}

function renderLastScan() {
  const status = elements["scan-status"];
  if (!status || busy) return;
  status.textContent = state.lastScanAt
    ? `上次检查 ${formatDate(state.lastScanAt)}`
    : "尚未检查";
}

function setBusy(value, message = "") {
  const wasBusy = busy;
  busy = value;
  lastBusyText = value ? message : "";
  if (value) {
    clearIntentHighlights();
    if (activePanelIntent) panelTaskCompleted = true;
    lastProgressState = { current: 0, total: 0, label: message || "进行中" };
  } else {
    lastProgressState = { current: 0, total: 0, label: "" };
  }
  document.body.toggleAttribute("data-busy", value);
  if (elements["scan-btn-label"]) {
    elements["scan-btn-label"].textContent = value ? "执行中" : "检查更新";
  }
  if (elements["scan-status"] && message) {
    elements["scan-status"].textContent = `${message} · 侧栏任务进行中`;
  }
  if (value && message) {
    // 进入忙碌阶段时同步更新进度带标题，避免残留“尚未开始 / 0 / 20 页”。
    if (elements["scan-progress-label"]) elements["scan-progress-label"].textContent = message;
    if (elements["scan-progress-value"]) elements["scan-progress-value"].textContent = "进行中";
  }
  if (!value && elements["scan-progress"]) {
    setProgressVisual(0, MAX_SCAN_PAGES, "尚未开始", `0 / ${MAX_SCAN_PAGES} 页`);
  }
  const visible = visibleUpdates();
  renderActions(visible);
  scheduleDirSummarySync(true);
  if (!value) {
    renderWatches();
    renderUpdates(visible);
    renderLastScan();
    if (wasBusy && activePanelIntent && panelTaskCompleted) {
      panelTaskCompleted = false;
      setPanelIntentBanner("任务已完成，可直接关闭右侧侧栏，页面浮窗已自动同步。", "success");
    }
    if (pendingExternalSync) {
      void syncPendingExternalState();
    }
  }
}

function setScanProgress(current, total, message) {
  setProgressVisual(current, total, message, `${current} / ${total} 页`);
  lastBusyText = `${message} (${current}/${total})`;
  lastProgressState = { current, total, label: `${message} · ${current}/${total} 页` };
  if (elements["scan-status"]) {
    elements["scan-status"].textContent = `${message} · ${current}/${total} · 侧栏任务进行中`;
  }
  scheduleDirSummarySync(true);
}

function setDownloadProgress(index, totalFiles, title, written, totalBytes) {
  const progress = totalBytes > 0 ? Math.round((written / totalBytes) * 100) : null;
  // 缺少 Content-Length 时不得把当前文件进度画成假 100%，按已完成文件数与进行中偏移展示真实状态。
  const currentProgress = totalBytes > 0
    ? written
    : Math.min(index + (written > 0 ? 0.5 : 0), Math.max(0, totalFiles - 0.05));
  const totalProgress = totalBytes > 0 ? totalBytes : Math.max(1, totalFiles);
  setProgressVisual(
    currentProgress,
    totalProgress,
    `下载 ${index + 1}/${totalFiles}`,
    progress === null ? formatBytes(written) : `${progress}%`
  );
  const pctSuffix = progress === null ? (written ? ` · ${formatBytes(written)}` : "") : ` · ${progress}%`;
  lastBusyText = `下载 ${index + 1}/${totalFiles}${pctSuffix}`;
  lastProgressState = {
    current: currentProgress,
    total: totalProgress,
    label: lastBusyText
  };
  if (elements["scan-status"]) {
    elements["scan-status"].textContent = `下载 ${index + 1}/${totalFiles}：${title}${pctSuffix} · 侧栏任务进行中`;
  }
  // 单文件刚开始写入时立即同步一次，后续高频字节进度节流同步，降低 storage.local 写入压力。
  scheduleDirSummarySync(written === 0);
}

function showToast(message, level = "info") {
  const region = elements["toast-region"];
  if (!region) return;
  const toast = textElement("div", message, `toast toast-${level}`);
  toast.setAttribute("role", level === "error" ? "alert" : "status");
  region.append(toast);
  setTimeout(() => toast.remove(), 5000);
}

function confirmAction(title, message) {
  const dialog = elements["confirm-dialog"];
  if (!dialog) return Promise.resolve(window.confirm(message));
  // 防止并发重开叠加监听：先将尚未关闭的旧弹窗按取消态结算。
  if (activeConfirmAbort) {
    activeConfirmAbort.abort();
    activeConfirmAbort = null;
  }
  if (dialog.open) dialog.close("cancel");

  elements["confirm-title"].textContent = title;
  elements["confirm-message"].textContent = message;
  dialog.returnValue = "";

  return new Promise((resolve) => {
    const controller = new AbortController();
    const { signal } = controller;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (activeConfirmAbort === controller) activeConfirmAbort = null;
      controller.abort();
      resolve(result);
    };
    const closeWith = (value) => {
      dialog.returnValue = value;
      dialog.close(value);
    };
    activeConfirmAbort = controller;

    elements["confirm-cancel"]?.addEventListener("click", () => closeWith("cancel"), { signal });
    elements["confirm-ok"]?.addEventListener("click", () => closeWith("ok"), { signal });
    // 统一通过原生 <dialog> 的 close 事件结算，彻底消除按 Escape 关闭导致的监听器泄漏。
    dialog.addEventListener("close", () => settle(dialog.returnValue === "ok"), { signal });
    signal.addEventListener("abort", () => settle(false), { once: true });
    dialog.showModal();
  });
}

function createSvgElement(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

function createSvgIcon(kind) {
  const svg = createSvgElement("svg", { viewBox: "0 0 24 24", "aria-hidden": "true" });
  if (kind === "chevron") {
    svg.append(createSvgElement("polyline", { points: "9 6 15 12 9 18" }));
  } else if (kind === "edit") {
    svg.append(
      createSvgElement("path", { d: "M12 20h9" }),
      createSvgElement("path", { d: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" })
    );
  } else if (kind === "trash") {
    svg.append(
      createSvgElement("polyline", { points: "3 6 5 6 21 6" }),
      createSvgElement("path", { d: "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" }),
      createSvgElement("path", { d: "M10 11v6M14 11v6" })
    );
  } else if (kind === "replace") {
    svg.append(
      createSvgElement("polyline", { points: "17 1 21 5 17 9" }),
      createSvgElement("path", { d: "M3 11V9a4 4 0 0 1 4-4h14" }),
      createSvgElement("polyline", { points: "7 23 3 19 7 15" }),
      createSvgElement("path", { d: "M21 13v2a4 4 0 0 1-4 4H3" })
    );
  } else if (kind === "alert") {
    svg.append(
      createSvgElement("circle", { cx: "12", cy: "12", r: "10" }),
      createSvgElement("line", { x1: "12", y1: "8", x2: "12", y2: "12" }),
      createSvgElement("line", { x1: "12", y1: "16", x2: "12.01", y2: "16" })
    );
  } else if (kind === "file") {
    svg.append(
      createSvgElement("path", { d: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" }),
      createSvgElement("polyline", { points: "14 2 14 8 20 8" })
    );
  }
  return svg;
}

function iconActionButton(iconKind, action, id, extraClass = "icon-button", ariaLabel = action) {
  const button = createElement("button", extraClass);
  button.type = "button";
  button.dataset.action = action;
  button.dataset.id = id;
  button.setAttribute("aria-label", ariaLabel);
  button.title = ariaLabel;
  button.append(createSvgIcon(iconKind));
  return button;
}

function noteElement(iconKind, text, className) {
  const box = createElement("span", className);
  box.append(createSvgIcon(iconKind), textElement("span", text));
  return box;
}

function setButtonLabel(button, label) {
  if (!button) return;
  const labelNode = button.querySelector(".button-label");
  if (labelNode) labelNode.textContent = label;
  else button.textContent = label;
}

function setProgressVisual(current, total, label, valueLabel) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, current / total)) : 0;
  const track = elements["scan-progress"];
  if (track) {
    track.setAttribute("aria-valuemax", String(total));
    track.setAttribute("aria-valuenow", String(current));
  }
  if (elements["scan-progress-bar"]) {
    elements["scan-progress-bar"].style.width = `${Math.round(ratio * 100)}%`;
  }
  if (elements["scan-progress-label"]) elements["scan-progress-label"].textContent = label;
  if (elements["scan-progress-value"]) elements["scan-progress-value"].textContent = valueLabel;
}

async function clearActivity() {
  if (busy || state.activity.length === 0) return;
  const confirmed = await confirmAction("清空活动记录", "清空全部活动记录？下载与关注状态不会受到影响。");
  if (!confirmed) return;
  await commitState((latest) => {
    latest.activity = [];
  });
  renderAll();
}

function createElement(tagName, className = "") {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  return element;
}

function textElement(tagName, text, className = "") {
  const element = createElement(tagName, className);
  element.textContent = text;
  return element;
}

function setDisabled(element, disabled) {
  if (element) element.disabled = disabled;
}

function statusLabel(status) {
  return {
    [UPDATE_STATUS.PENDING]: "待处理",
    [UPDATE_STATUS.DOWNLOADING]: "下载中",
    [UPDATE_STATUS.DOWNLOADED]: "已下载",
    [UPDATE_STATUS.IGNORED]: "已忽略",
    [UPDATE_STATUS.FAILED]: "失败"
  }[status] || status;
}

function activityLabel(level) {
  return {
    success: "成功",
    warning: "警告",
    error: "错误",
    info: "信息"
  }[level] || "信息";
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return DATE_TIME_FORMATTER.format(date);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function readableError(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "未知错误");
}
