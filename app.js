import {
  UPDATE_STATUS,
  WnacgParseError,
  createUpdateCandidates,
  formatBaselineLabel,
  isAllowedDownloadUrl,
  isSameVersionEquivalentUpdate,
  parseDownloadPageHtml,
  parseServer1ConfigText,
  reconcileEquivalentChapterUpdates,
  splitTitleTags,
  transitionUpdate
} from "./core.js";
import {
  createHostDownloadScheduler,
  isPreWriteFallbackError,
  openValidatedZipStream,
  requestServer1DownloadUrl
} from "./download-throttle.js";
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

import { SIDE_PANEL_INTENT_KEY, SIDE_PANEL_INTENT_MESSAGE, isFreshPanelIntent, withPanelIntents } from "./panel-intent.js";

import {
  MAX_SCAN_PAGES, applyPreparedWatch, collectCurrentPageMatches, fetchText, prepareWatch,
  readPageSnapshot, requireNewWatchPrefix, resolveDownloadItems, runUpdateScan
} from "./update-scan.js";
import {
  DIR_SUMMARY_KEY, EMPTY_PROGRESS, invalidateSessionArchive, readSessionArchive, saveSessionArchive,
  serializeArchiveIndex, updateDirSummary, withScanLock
} from "./session-scan.js";

const DIR_SUMMARY_THROTTLE_MS = 150;
const NATIVE_STATUS_MESSAGE = "WNACG_NATIVE_STATUS";
const BATCH_DOWNLOAD_CONCURRENCY = 3;
const panelZipScheduler = createHostDownloadScheduler();

let state;
let directoryHandle = null;
let libraryHandle = null;
let nativeStatus = null;
let nativePending = false;
let localArchiveIndex = null;
let localArchiveCount = 0;
let lastLibraryCheckedAt = null;
let currentPageSnapshot = null;
let editingWatchId = null;
let busy = false;
let panelScan = false;
let permissionPending = false;
let savePermissionPending = false;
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
let panelWindowId;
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
  if (areaName === "session" && changes?.[SIDE_PANEL_INTENT_KEY]?.newValue) {
    void receivePanelIntents();
    return;
  }
  if (areaName === "local" && changes?.[DIR_SUMMARY_KEY]?.newValue?.native) {
    nativeStatus = changes[DIR_SUMMARY_KEY].newValue.native;
    renderNativeStatus();
  }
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

// 冷启动、迟到的 session 写入和实时消息都用同一把锁认领记录。
async function receivePanelIntents() {
  if (!Number.isInteger(panelWindowId)) return;
  try {
    const received = await withPanelIntents(async (intents, save) => {
      const fresh = intents.filter(isFreshPanelIntent);
      const received = fresh.filter((item) => item.windowId === panelWindowId && item.requestId);
      const claimed = new Set(received.map((item) => item.requestId));
      const remaining = fresh.filter((item) => !claimed.has(item.requestId));
      if (remaining.length !== intents.length) await save(remaining);
      return new Map(received.map((intent) => [intent.requestId, intent])).values();
    });
    for (const item of received) {
      if (!panelInitialized) queuedPanelIntent = item;
      else applyPanelIntent(item);
    }
  } catch (error) {
    console.warn("wnACG 侧栏意图读取失败", error);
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
    panelScan,
    panelBusy: busy,
    panelBusyText: busy ? lastBusyText : "",
    panelProgress: busy ? { ...lastProgressState } : EMPTY_PROGRESS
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
  const panel = buildDirSummary();
  return updateDirSummary((summary) => ({
    ...panel,
    ...(summary.backgroundScan?.busy ? {} : {
      busy: panel.panelBusy, busyText: panel.panelBusyText, progress: panel.panelProgress
    })
  })).catch(() => {});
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

// 读目录需要侧栏中的用户手势，授权完成后继续原操作。
function promptLibraryRead(intent = "scan") {
  pendingPanelIntent = intent;
  directoryDrawerUserToggled = true;
  setDirectoryDrawerOpen(true);
  const existing = libraryHandle && ["prompt", "granted"].includes(lastLibraryPermission);
  const isScan = intent === "scan";
  const label = isScan ? (existing ? "授权漫画库并检查更新" : "选择漫画库并检查更新")
    : (existing ? "读取漫画库并刷新索引" : "选择漫画库并刷新索引");
  const message = isScan
    ? "授权本次 Chrome 会话的漫画库读取后将自动开始检查更新。同一会话内后续点击浮窗 Check 将直接后台查更，不再弹出侧栏。"
    : "读取漫画库后刷新本次 Chrome 会话的 ZIP 索引。";
  setPanelIntentBanner(message, "warning", { label });
  highlightIntentTargets(elements["panel-intent-action"], elements["choose-library-btn"]);
  elements["panel-intent-action"]?.focus?.();
}

/**
 * 根据浮窗通过 Side Panel 通道传入的 intent 执行视图定位、目录展开与按钮高亮引导。
 * 严格遵守 Chrome User Activation 约束：不静默触发 showDirectoryPicker 或 requestPermission，
 * 避免无手势上下文下抛出 SecurityError。
 */
function applyPanelIntent(payload, { fromColdStart = false } = {}) {
  const { intent, prefix } = payload;
  activePanelIntent = payload;
  pendingPanelIntent = null;
  panelTaskCompleted = false;
  clearIntentHighlights();

  const libraryGranted = lastLibraryPermission === "granted";
  const saveGranted = lastDirectoryPermission === "granted";

  if (intent === "refresh-index") {
    if (busy || panelScan) {
      setPanelIntentBanner("当前有任务进行中，请在结束后刷新本地磁盘。", "info");
      return;
    }
    promptLibraryRead(intent);
    return;
  }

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
    if (!libraryGranted || permissionPending) {
      promptLibraryRead();
      return;
    }
    setActiveView("updates");
    if (busy || panelScan) {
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
  if (message?.type === SIDE_PANEL_INTENT_MESSAGE && message.windowId === panelWindowId) {
    void receivePanelIntents();
  }
}

async function init() {
  collectElements();
  bindEvents();
  const [loadedState, hostWindow] = await Promise.all([
    loadAppState(),
    chrome.windows.getCurrent()
  ]);
  state = loadedState;
  panelWindowId = hostWindow.id;
  await receivePanelIntents();
  activePanelIntent = queuedPanelIntent;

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
  // 保存目录权限询问与本机助手状态探活并行执行，不能挡住只读检查。
  void refreshDirectoryStatus();
  void refreshNativeStatus();
  let libraryWarning = null;
  const libraryReady = await (queuedPanelIntent?.intent === "refresh-index"
    ? refreshLibraryStatus().then(() => false)
    : refreshLocalArchiveIndex(false)).catch(async (error) => {
    libraryWarning = readableError(error);
    await refreshLibraryStatus();
    return false;
  });
  const imported = libraryReady && !["scan", "refresh-index"].includes(queuedPanelIntent?.intent)
    ? await collectCurrentPageMatches(currentPageSnapshot, state.watches, {
      scanTagPages: false, hasLocalReplacement
    }).then(({ albums }) => applyCandidateAlbums(albums, state.watches)).catch((error) => {
      showToast(`导入当前页面失败：${readableError(error)}`, "warning");
      return [];
    })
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
  directoryStatusInitialized = true;
  syncDirectoryOverview();
  if (state.watches.length === 0 && state.updates.length === 0) {
    setActiveView("watches");
  }
  renderAll();
  panelInitialized = true;
  const startupIntent = queuedPanelIntent;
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

async function refreshCurrentPageSnapshot() {
  currentPageSnapshot = await resolveSnapshotTabId().then(readPageSnapshot).catch(() => null);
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

function collectElements() {
  for (const id of [
    "choose-directory-btn",
    "choose-library-btn",
    "toggle-directories-btn",
    "directories-health-dot",
    "directory-drawer",
    "native-control-card",
    "native-indicator",
    "native-status",
    "native-path",
    "toggle-native-btn",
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
  elements["toggle-native-btn"]?.addEventListener("click", handleNativeToggle);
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
  const nativeReady = Boolean(nativeStatus?.connected && nativeStatus?.mounted);
  const nativeUnmounted = Boolean(nativeStatus?.connected && !nativeStatus?.mounted);
  const perms = [lastLibraryPermission, lastDirectoryPermission];
  const hasError = nativeUnmounted || (!nativeReady && perms.some((p) => p === "unavailable" || p === "denied"));
  const hasWarn = !nativeReady && perms.some((p) => p === "prompt" || p === "missing");
  const allGranted = nativeReady || perms.every((p) => p === "granted");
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

function renderNativeStatus() {
  const card = elements["native-control-card"];
  const indicator = elements["native-indicator"];
  const statusEl = elements["native-status"];
  const pathEl = elements["native-path"];
  const button = elements["toggle-native-btn"];
  if (!statusEl || !pathEl || !button) return;

  const permitted = Boolean(nativeStatus?.permitted);
  const connected = Boolean(nativeStatus?.connected);
  const mounted = Boolean(nativeStatus?.mounted);
  const writable = Boolean(nativeStatus?.writable);
  const targetDir = nativeStatus?.saveDir || nativeStatus?.libraryDir || "";

  const isOnline = permitted && connected && mounted;
  const isWarn = permitted && connected && !mounted;
  const isError = permitted && !connected;

  indicator?.classList.toggle("is-online", isOnline);
  indicator?.classList.toggle("is-warn", isWarn);
  indicator?.classList.toggle("is-error", isError);
  card?.classList.toggle("is-warn", isWarn);
  card?.classList.toggle("is-error", isError);

  if (isOnline) {
    statusEl.textContent = writable ? "已挂载 · 可写" : "已挂载 · 只读";
    pathEl.textContent = targetDir || "已连接本机助手";
    pathEl.title = targetDir || "已连接本机助手";
    button.textContent = "停用";
  } else if (isWarn) {
    statusEl.textContent = "外置盘未挂载";
    // 展示助手返回的真实原因（来源不一致、权限不足等也会走到这里），避免把所有失败都误判为“未插盘”。
    pathEl.textContent = nativeStatus?.error || targetDir || "请先连接外置磁盘";
    pathEl.title = [nativeStatus?.error, targetDir].filter(Boolean).join("\n");
    button.textContent = "停用";
  } else if (isError) {
    statusEl.textContent = "未连接";
    pathEl.textContent = nativeStatus?.error || "请先运行 native-host/install.sh 安装";
    pathEl.title = pathEl.textContent;
    button.textContent = "停用";
  } else {
    statusEl.textContent = "未启用";
    pathEl.textContent = "直写目标磁盘，免每次授权";
    pathEl.title = "启用后浮窗可直接读写目标磁盘，无需每次授权";
    button.textContent = "启用本地助手";
  }
  setDisabled(button, nativePending);
  syncDirectoryOverview();
}

async function refreshNativeStatus() {
  try {
    const res = await globalThis.chrome?.runtime?.sendMessage?.({ type: NATIVE_STATUS_MESSAGE });
    if (res?.ok) {
      nativeStatus = res;
    } else if (!nativeStatus) {
      nativeStatus = { permitted: false, connected: false, mounted: false, writable: false, libraryDir: "", saveDir: "", error: "" };
    }
  } catch {
    if (!nativeStatus) {
      nativeStatus = { permitted: false, connected: false, mounted: false, writable: false, libraryDir: "", saveDir: "", error: "" };
    }
  }
  renderNativeStatus();
}

/** 在用户手势中请求或撤销可选的 nativeMessaging 权限，并立刻 ping 刷新状态。 */
async function handleNativeToggle() {
  if (nativePending) return;
  const permsApi = globalThis.chrome?.permissions;
  if (!permsApi) {
    showToast("当前浏览器环境不支持可选本机通信权限。", "warning");
    return;
  }
  nativePending = true;
  renderNativeStatus();
  try {
    if (nativeStatus?.permitted) {
      await permsApi.remove({ permissions: ["nativeMessaging"] });
      await refreshNativeStatus();
      showToast("已停用本机写入助手，将回退至侧栏授权与 Chrome 默认下载。", "info");
      return;
    }
    const granted = await permsApi.request({ permissions: ["nativeMessaging"] });
    if (!granted) {
      showToast("未授予本机通信权限，保持原模式不变。", "info");
      return;
    }
    await refreshNativeStatus();
    if (nativeStatus?.connected && nativeStatus?.mounted) {
      showToast(`已启用本机写入助手：${nativeStatus.saveDir || nativeStatus.libraryDir}`, "success");
    } else if (nativeStatus?.connected && !nativeStatus?.mounted) {
      showToast(nativeStatus.error || "已启用本机助手，但外置盘未挂载，请先连接磁盘。", "warning");
    } else {
      showToast("已授权，但未检测到本机助手，请先运行 native-host/install.sh 安装。", "warning");
    }
  } catch (error) {
    showToast(readableError(error), "error");
  } finally {
    nativePending = false;
    renderNativeStatus();
  }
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
  if (busy || permissionPending || !pendingPanelIntent) return;
  const refreshOnly = pendingPanelIntent === "refresh-index";
  permissionPending = true;
  syncPanelIntentActionState();
  let authorized = false;
  try {
    const useSavedHandle = libraryHandle && ["prompt", "granted"].includes(lastLibraryPermission);
    if (useSavedHandle) {
      if (!await ensureLibraryPermission(libraryHandle, true)) {
        await refreshLibraryStatus();
        showToast("尚未取得漫画库读取权限，请重试或重新选择目录。", "warning");
        return;
      }
    } else {
      libraryHandle = await chooseLibraryDirectory();
    }
    if (refreshOnly || !useSavedHandle) await invalidateSessionArchive("正在刷新本地 ZIP 索引。");
    authorized = await refreshLocalArchiveIndex(false, [], { permissionAlreadyGranted: true });
    if (!authorized) {
      showToast("无法读取漫画库，请确认目录可用后重新选择。", "warning");
      return;
    }
    renderAll();
    if (refreshOnly && (await readSessionArchive()).snapshot) {
      pendingPanelIntent = null;
      directoryDrawerUserToggled = true;
      setDirectoryDrawerOpen(false);
      setPanelIntentBanner("本地 ZIP 索引已刷新，后续可直接在浮窗检查更新。", "success");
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
  if (busy || permissionPending || savePermissionPending) return;
  savePermissionPending = true;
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
      await invalidateSessionArchive();
      await refreshDirectoryStatus();
      directoryUpdated = true;
      showToast(`已选择目录：${directoryHandle.name}`, "success");
    }
    if (!busy && directoryUpdated && libraryHandle && await areSameDirectories(directoryHandle, libraryHandle) && !busy && !permissionPending) {
      const libraryReady = await refreshLocalArchiveIndex(false, [], { includeSave: true }).catch(() => false);
      if (libraryReady) renderAll();
    }
  } catch (error) {
    if (error?.name !== "AbortError") showToast(readableError(error), "error");
  } finally {
    savePermissionPending = false;
  }
}

async function refreshDirectoryStatus() {
  const handle = directoryHandle;
  const permission = await queryDirectoryPermission(handle);
  if (handle !== directoryHandle) return;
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
        const granted = await ensureLibraryPermission(libraryHandle, true);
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
      await invalidateSessionArchive();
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
  { permissionAlreadyGranted = false, includeSave = !savePermissionPending } = {}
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
  const root = libraryHandle;
  const { directoryRevision } = await readSessionArchive();
  const index = await scanLocalArchiveIndex(
    root,
    comicNames,
    "library"
  );
  if (includeSave && directoryHandle && lastDirectoryPermission === "granted") {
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
    showToast("漫画库未找到已下载 ZIP，请确认根目录和文件是否正确。", "warning");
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
  try {
    await saveSessionArchive(serializeArchiveIndex(index, { libraryName: root.name, directoryRevision }));
  } catch (error) {
    showToast(readableError(error), "warning");
  }
  return true;
}

async function handleWatchSubmit(event) {
  event.preventDefault();
  if (busy || permissionPending) return;
  const prefix = elements["watch-prefix-input"]?.value.trim();
  if (!prefix) return;

  const editingId = editingWatchId;
  try {
    requireNewWatchPrefix(state.watches, prefix, editingId);
  } catch (error) {
    showToast(readableError(error), "warning");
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
    const prepared = await prepareWatch({
      prefix, snapshot: currentPageSnapshot,
      previous: state.watches.find((watch) => watch.id === editingId), report: setScanProgress
    });
    const { watch, pagesScanned } = prepared;
    let imported = 0;
    await commitState((latest) => {
      imported = applyPreparedWatch(latest, prepared, {
        editingId, findLocalArchive: localArchiveFor, findLocalReplacement: localReplacementFor
      });
    });
    cancelWatchEdit();
    renderAll();
    showToast(
      imported > 0
        ? `已识别 ${pagesScanned || 1} 页，共 ${imported} 个章节。`
        : watch.baselineKind === "series"
          ? `基线已设为：${formatBaselineLabel(watch)}`
        : "20 页内未找到该漫画，已按当前最新 aid 建立时间边界。",
      imported > 0 || watch.baselineKind === "series" ? "success" : "warning"
    );
  } catch (error) {
    showToast(readableError(error), "error");
  } finally {
    setBusy(false);
  }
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

async function scanForUpdates(options = {}) {
  if (busy || permissionPending || panelScan) return;
  try {
    const result = await withScanLock(async () => {
      panelScan = true;
      try {
        return await scanFromPanel(options);
      } finally {
        panelScan = false;
        await persistDirSummaryNow();
      }
    });
    if (result?.state === "scan_busy") showToast("检查更新正在进行中。", "info");
  } catch (error) {
    showToast(readableError(error), "error");
  }
}

async function scanFromPanel({ allowPermissionRequest = true, skipLibraryIndexRefresh = false }) {
  const watches = state.watches.filter((watch) => watch.enabled);
  if (watches.length === 0) {
    showToast("请先添加并启用至少一个关注项。", "warning");
    return;
  }

  const scanIntent = activePanelIntent?.intent === "scan" ? activePanelIntent : null;
  pendingPanelIntent = null;
  if (!skipLibraryIndexRefresh) {
    setBusy(true, "正在核对本地漫画库…");
    try {
      let permissionAlreadyGranted = false;
      if (allowPermissionRequest && libraryHandle && await queryLibraryPermission(libraryHandle) === "prompt") {
        const granted = await ensureLibraryPermission(libraryHandle, true);
        if (!granted) {
          await refreshLibraryStatus();
          panelTaskCompleted = false;
          setBusy(false);
          if (activePanelIntent?.intent === "scan") {
            promptLibraryRead();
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
          promptLibraryRead();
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
  try {
    const result = await runUpdateScan({
      watches,
      sourceTabId: scanIntent?.sourceTabId || await resolveSnapshotTabId(),
      archiveIndex: localArchiveIndex,
      report: setScanProgress,
      commit: commitState
    });
    renderAll();
    showToast(
      result.collectionErrors
        ? `发现 ${result.totalAdded} 个更新，但有 ${result.collectionErrors} 个合集复查失败。`
        : result.incomplete
          ? `发现 ${result.totalAdded} 个更新，但扫描到 ${MAX_SCAN_PAGES} 页仍有基线未找到。`
          : `检查完成，发现 ${result.totalAdded} 个新章节。`,
      result.hasWarnings ? "warning" : "success"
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
  if (busy || permissionPending || savePermissionPending) return;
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
  let completedCount = 0;
  const totalCount = selected.length;
  const refreshedCollections = new Map();
  const inFlight = new Map();
  const comicWriteQueues = new Map();
  const runComicWriteSerial = (comicName, task) => {
    const queueKey = String(comicName || "").trim();
    const prev = comicWriteQueues.get(queueKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tail = next.catch(() => {});
    comicWriteQueues.set(queueKey, tail);
    tail.finally(() => {
      if (comicWriteQueues.get(queueKey) === tail) comicWriteQueues.delete(queueKey);
    });
    return next;
  };

  const processSelectedRecord = async (selectedRecord) => {
    let activeRecord = null;
    let activeKey = null;

    // 在状态写锁内原子校验并先标为 downloading，避免同版本被并发重复领取。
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

    if (!activeRecord) {
      completedCount += 1;
      setBatchDownloadProgress(inFlight, completedCount, totalCount, true);
      return;
    }

    inFlight.set(activeKey, { title: activeRecord.title, written: 0, total: 0 });
    setBatchDownloadProgress(inFlight, completedCount, totalCount, true);
    renderAll();

    try {
      let zipUrl = activeRecord.zipUrl;
      let nextDownloadPageUrl = activeRecord.downloadPageUrl;
      let server1FileKey = activeRecord.server1FileKey || null;
      let server1WorkerApi = activeRecord.server1WorkerApi || null;
      let server1FileName = activeRecord.server1FileName || null;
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
        server1FileKey = currentItem.server1FileKey || null;
        server1WorkerApi = currentItem.server1WorkerApi || null;
        server1FileName = currentItem.server1FileName || null;
      }
      if (zipUrl && !isAllowedDownloadUrl(zipUrl)) {
        throw new WnacgParseError("记录中的合集下载地址不受信任，请重新扫描。");
      }
      if (!zipUrl) {
        const downloadHtml = await fetchText(nextDownloadPageUrl);
        zipUrl = parseDownloadPageHtml(downloadHtml, {
          baseUrl: nextDownloadPageUrl
        });
        const server1Config = parseServer1ConfigText(downloadHtml);
        if (server1Config.server1FileKey) {
          server1FileKey = server1Config.server1FileKey;
          server1WorkerApi = server1Config.server1WorkerApi;
          server1FileName = server1Config.server1FileName;
        }
      }
      const expectedReplacement = activeRecord.replacement;
      const replacementRootHandle = expectedReplacement?.source === "library" ? libraryHandle
        : expectedReplacement?.source === "save" ? directoryHandle : null;

      // 将 ZIP 请求与完整流式读盘纳入共享按主机调度器：
      // - *.wcdn.date（Server 1）：3 路真并发、0ms 冷却，写前失败自动无缝降级 Server 2；
      // - *.wn01.download（Server 2）：1 路单主机连接 + 400ms 冷却 + 写前 503/429 最多 2 次退避重试；
      // - 一旦校验完 PK\x03\x04 进入写盘阶段后中途断流，绝不重试或降级二次落盘。
      const writeFromZipUrl = async (targetUrl, { isServer1 }) => panelZipScheduler.run(
        targetUrl,
        async ({ host }) => {
          const { response, reader, initialChunks } = await openValidatedZipStream(targetUrl, {
            host,
            allowFallback: isServer1,
            allowRetry: !isServer1
          });
          const replayBody = new ReadableStream({
            start(controller) {
              for (const chunk of initialChunks) controller.enqueue(chunk);
            },
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) {
                try { reader.releaseLock(); } catch {}
                controller.close();
              } else {
                controller.enqueue(value);
              }
            },
            async cancel(reason) {
              try { reader.releaseLock(); } catch {}
              await response.body?.cancel?.(reason).catch(() => {});
            }
          });
          const replayResponse = {
            ok: response.ok,
            status: response.status,
            headers: response.headers,
            body: replayBody
          };

          // 按 comicName 串行保护“洗版实盘重扫 + 文件名分配 + 建档写盘 + 旧档核验删除”临界区，
          // 防止同一漫画多话并发写盘时出现重名竞态或洗版校验失准。
          return runComicWriteSerial(
            activeRecord.comicName,
            async () => {
              let resolvedReplacement = null;
              try {
                // 从真实目录重新核对唯一旧档，缓存中的候选不能用来授权删除。
                if (expectedReplacement && replacementRootHandle) {
                  const index = await scanLocalArchiveIndex(
                    replacementRootHandle,
                    [activeRecord.comicName],
                    expectedReplacement.source
                  );
                  const live = findUncensoredReplacement(index, activeRecord.comicName, activeRecord.title);
                  if (
                    live?.relativePath === expectedReplacement.relativePath &&
                    live.size === expectedReplacement.size &&
                    live.lastModified === expectedReplacement.lastModified
                  ) {
                    resolvedReplacement = live;
                  }
                }
                await invalidateSessionArchive("扩展已修改本地 ZIP，请在侧栏刷新。");
                const saved = await writeZipReplacingArchive({
                  rootHandle: directoryHandle,
                  replacement: resolvedReplacement,
                  replacementRootHandle,
                  comicName: activeRecord.comicName,
                  title: activeRecord.title,
                  aid: activeRecord.aid,
                  response: replayResponse,
                  onProgress: ({ written: bytes, total }) => {
                    const entry = inFlight.get(activeKey);
                    if (!entry) return;
                    entry.written = bytes;
                    entry.total = total;
                    setBatchDownloadProgress(inFlight, completedCount, totalCount, false);
                  }
                });
                await invalidateSessionArchive("扩展已修改本地 ZIP，请在侧栏刷新。");
                const cleanupError = saved.replacementCleanupError
                  ? `旧版 ${resolvedReplacement.relativePath} 未删除：${readableError(saved.replacementCleanupError)}`
                  : expectedReplacement && !resolvedReplacement
                    ? `旧版 ${expectedReplacement.relativePath} 未删除：本地文件与检查结果不一致。`
                    : null;
                return { written: saved, replacement: resolvedReplacement, replacementCleanupError: cleanupError };
              } catch (error) {
                try { reader.releaseLock(); } catch {}
                await response.body?.cancel?.().catch(() => {});
                throw error;
              }
            }
          );
        },
        isServer1 ? { maxRetries: 0 } : {}
      );

      let downloadResult = null;
      if (server1FileKey) {
        const signed = await requestServer1DownloadUrl({
          fileKey: server1FileKey,
          fileName: server1FileName || `${activeRecord.title}.zip`,
          workerApi: server1WorkerApi
        });
        if (signed.ok) {
          try {
            downloadResult = await writeFromZipUrl(signed.url, { isServer1: true });
          } catch (error) {
            if (!isPreWriteFallbackError(error)) throw error;
          }
        }
      }
      if (!downloadResult) {
        downloadResult = await writeFromZipUrl(zipUrl, { isServer1: false });
      }
      const { written, replacement, replacementCleanupError } = downloadResult;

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
        replacement: replacementCleanupError ? expectedReplacement : null,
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
    } finally {
      inFlight.delete(activeKey);
      completedCount += 1;
      setBatchDownloadProgress(inFlight, completedCount, totalCount, true);
      renderAll();
    }
  };

  try {
    let nextIndex = 0;
    const workerCount = Math.min(BATCH_DOWNLOAD_CONCURRENCY, totalCount);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        if (currentIndex >= totalCount) break;
        await processSelectedRecord(selected[currentIndex]);
      }
    }));
  } finally {
    // 无论并发池内部发生任何同步或异步异常，确保解除忙碌态并处理挂起的外部存储同步。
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

function setBatchDownloadProgress(inFlight, completedCount, totalFiles, forceSync = false) {
  const safeTotal = Math.max(1, totalFiles);
  const activeCount = inFlight.size;
  let currentProgress = completedCount;
  let totalProgress = safeTotal;
  let label;
  let valueLabel;
  let statusText;

  if (activeCount === 1) {
    const [only] = inFlight.values();
    const knownTotal = Number.isFinite(only.total) && only.total > 0 ? only.total : 0;
    const progress = knownTotal > 0 ? Math.min(100, Math.round((only.written / knownTotal) * 100)) : null;
    // 缺少 Content-Length 时不得把当前文件进度画成假 100%，按已完成文件数与进行中偏移展示真实状态。
    if (knownTotal > 0 && totalFiles === 1) {
      currentProgress = only.written;
      totalProgress = knownTotal;
    } else {
      const fractional = knownTotal > 0
        ? Math.min(1, only.written / knownTotal)
        : (only.written > 0 ? 0.5 : 0);
      currentProgress = Math.min(completedCount + fractional, Math.max(0, safeTotal - 0.05));
    }
    const pctSuffix = progress === null ? (only.written ? ` · ${formatBytes(only.written)}` : "") : ` · ${progress}%`;
    label = `正在下载 1 项（已完成 ${completedCount}/${totalFiles}）`;
    valueLabel = progress === null ? (only.written ? formatBytes(only.written) : `${completedCount}/${totalFiles}`) : `${progress}%`;
    statusText = `${label} · ${only.title}${pctSuffix} · 侧栏任务进行中`;
  } else if (activeCount > 1) {
    let inFlightFraction = 0;
    for (const entry of inFlight.values()) {
      if (entry.total > 0) inFlightFraction += Math.min(1, entry.written / entry.total);
      else if (entry.written > 0) inFlightFraction += 0.5;
    }
    currentProgress = Math.min(completedCount + inFlightFraction, Math.max(0, safeTotal - 0.05));
    label = `正在下载 ${activeCount} 项（已完成 ${completedCount}/${totalFiles}）`;
    valueLabel = `${completedCount} / ${totalFiles}`;
    statusText = `${label} · 侧栏任务进行中`;
  } else {
    label = `正在下载（已完成 ${completedCount}/${totalFiles}）`;
    valueLabel = `${completedCount} / ${totalFiles}`;
    statusText = `${label} · 侧栏任务进行中`;
  }

  setProgressVisual(currentProgress, totalProgress, label, valueLabel);
  lastBusyText = label;
  lastProgressState = {
    current: currentProgress,
    total: totalProgress,
    label
  };
  if (elements["scan-status"]) {
    elements["scan-status"].textContent = statusText;
  }
  // 任务数量切换时立即同步一次，字节写入高频进度走节流，降低 storage.local 写入压力。
  scheduleDirSummarySync(forceSync);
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
