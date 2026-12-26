import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("manifest 使用 Side Panel 常驻管理界面", async () => {
  const manifest = JSON.parse(await read("manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, "1.6.0");
  assert.equal(manifest.minimum_chrome_version, "116");
  assert.deepEqual(manifest.permissions, [
    "storage",
    "activeTab",
    "scripting",
    "downloads",
    "sidePanel",
    "alarms",
    "offscreen",
  ]);
  assert.deepEqual(manifest.optional_permissions, ["nativeMessaging"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://www.wnacg.com/*",
    "https://*.wn01.download/*",
    "https://*.wcdn.date/*",
  ]);
  assert.equal(manifest.action.default_popup, undefined);
  assert.deepEqual(manifest.side_panel, { default_path: "app.html" });
  assert.deepEqual(manifest.action.default_icon, {
    16: "icons/icon-16.png",
    32: "icons/icon-32.png",
  });
  assert.deepEqual(manifest.icons, {
    16: "icons/icon-16.png",
    32: "icons/icon-32.png",
    48: "icons/icon-48.png",
    128: "icons/icon-128.png",
  });
  assert.equal(manifest.options_page, undefined);
  assert.deepEqual(manifest.background, {
    service_worker: "background.js",
    type: "module",
  });
  assert.deepEqual(manifest.content_scripts, [
    {
      matches: [
        "https://www.wnacg.com/",
        "https://www.wnacg.com/albums*",
        "https://www.wnacg.com/search/*",
      ],
      js: ["content-script.js"],
      css: ["content-script.css"],
      run_at: "document_idle",
    },
  ]);
  assert.ok(!manifest.content_scripts[0].matches.includes("https://www.wnacg.com/*"));
});

test("扩展图标使用有效的 wnACG favicon PNG 尺寸", async () => {
  for (const size of [16, 32, 48, 128]) {
    const bytes = await readFile(new URL(`../icons/icon-${size}.png`, import.meta.url));
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});

test("侧栏从当前活动 wnACG 列表页提取可见章节", async () => {
  const app = await read("app.js");
  assert.match(app, /chrome\.tabs\.query\(\{ active: true, currentWindow: true \}\)/);
  const scan = await read("update-scan.js");
  assert.match(scan, /chrome\.scripting\.executeScript/);
  assert.match(scan, /document\.querySelectorAll\("\.gallary_item"\)/);
  assert.match(app, /collectCurrentPageMatches/);
  assert.match(scan, /expandMatchedCollections/);
  assert.match(scan, /resolveDownloadItemsManifest/);
  assert.match(app, /async function refreshCurrentPageSnapshot\(\)/);
  assert.doesNotMatch(app, /请保持弹窗打开/);
});

test("下载页请求携带 wnACG 会话凭据，避免伪 404", async () => {
  const scan = await read("update-scan.js");
  const fetchStart = scan.indexOf("async function fetchText(url)");
  const fetchBody = scan.slice(fetchStart, scan.indexOf("async function resolveDownloadManifest", fetchStart));
  assert.match(fetchBody, /credentials:\s*"include"/);
  assert.match(fetchBody, /cache:\s*"no-store"/);
});

test("标签系列页跨页导入且最多扫描 15 页", async () => {
  const [app, scan] = await Promise.all([read("app.js"), read("update-scan.js")]);
  assert.match(scan, /const MAX_TAG_SCAN_PAGES = 15;/);
  assert.match(scan, /buildTagPageScanPlan\(/);
  assert.match(scan, /async function collectCurrentPageMatches/);
  assert.match(scan, /seenPageSignatures\.has\(signature\)/);
  assert.match(scan, /error instanceof WnacgParseError/);
  assert.match(app, /await prepareWatch\(\{[^}]*snapshot: currentPageSnapshot/);
  assert.match(scan, /includeCurrentPage: true/);
});

test("侧栏使用全宽全高响应式布局，不依赖新标签页", async () => {
  const [css, background] = await Promise.all([read("styles.css"), read("background.js")]);
  assert.match(css, /html\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;/s);
  assert.match(css, /body\s*\{[^}]*width:\s*100%;[^}]*min-height:\s*100vh;/s);
  assert.match(css, /body\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.doesNotMatch(css, /min-width:\s*760px/);
  assert.match(css, /@media \(max-width:\s*650px\)/);
  assert.match(css, /@media \(max-width:\s*400px\)/);
  assert.match(css, /\.updates-dock\s*\{[^}]*position:\s*sticky;/s);
  assert.match(background, /chrome\.sidePanel\.setPanelBehavior\(\{ openPanelOnActionClick: true \}\)/);
  const files = await Promise.allSettled([read("service-worker.js")]);
  assert.equal(files[0].status, "rejected");
});

test("管理页提供所有运行时控件且不加载远程资源", async () => {
  const html = await read("app.html");
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  const requiredIds = [
    "native-control-card",
    "toggle-native-btn",
    "choose-directory-btn",
    "choose-library-btn",
    "library-status",
    "watch-form",
    "watch-prefix-input",
    "watch-submit-btn",
    "watch-cancel-edit",
    "scan-btn",
    "scan-progress",
    "updates-list",
    "select-all-updates",
    "download-selected-btn",
    "ignore-selected-btn",
    "retry-failed-btn",
    "activity-list",
    "confirm-dialog",
  ];
  for (const id of requiredIds) {
    assert.match(html, new RegExp(`id=["']${id}["']`), `缺少 #${id}`);
  }
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]+(?:src|href)=["']https?:/i);
  assert.match(html, /<script type="module" src="app\.js"><\/script>/);
});

test("侧栏以本地 ZIP 核对待下载项，原始进度只做显示折叠", async () => {
  const app = await read("app.js");
  assert.match(app, /scanLocalArchiveIndex\(/);
  assert.match(app, /findLocalArchive\(/);
  assert.match(app, /findLocalArchive: localArchiveFor/g);
  assert.match(app, /function visibleUpdates\(\)\s*\{\s*return reconcileEquivalentChapterUpdates\(state\.updates\)/s);
  assert.doesNotMatch(app, /state\.updates\s*=\s*reconcileEquivalentChapterUpdates\(state\.updates\)/);
  assert.doesNotMatch(app, /state\.updates = state\.updates\.filter\(\(item\) => item\.watchId !== id\)/);
});

test("新增关注导入当前页面，下载选中不重复查重", async () => {
  const app = await read("app.js");
  assert.match(app, /applyPreparedWatch\(latest, prepared,/);
  const downloadStart = app.indexOf("async function downloadSelected()");
  const downloadEnd = app.indexOf("\nfunction updateKey", downloadStart);
  const downloadBody = app.slice(downloadStart, downloadEnd);
  assert.doesNotMatch(downloadBody, /refreshLocalArchiveIndex\(/,
    "下载选中不得重新扫描本地漫画库");
  assert.match(downloadBody, /actionableUpdates\(\)\.filter\(\(record\) => record\.selected\)/);
});

test("无修正版替换仅由侧栏触发，并在删除失败时显示警告", async () => {
  const [app, background] = await Promise.all([read("app.js"), read("background.js")]);
  assert.match(app, /findLocalReplacement: localReplacementFor/g);
  assert.match(await read("update-scan.js"), /filterAlbumsAfterBaselines\(expandedAlbums, watches, hasLocalReplacement\)/);
  assert.match(app, /ensureLibraryWritePermission\(libraryHandle, true\)/);
  assert.match(app, /writeZipReplacingArchive\(\{/);
  assert.match(app, /record\.replacementCleanupError/);
  assert.doesNotMatch(background, /writeZipReplacingArchive|removeLocalArchive/);
});

test("界面使用 Ink & Paper 与 Charcoal Ink 自动亮暗主题", async () => {
  const [css, contentCss] = await Promise.all([
    read("styles.css"),
    read("content-script.css"),
  ]);
  assert.match(css, /--bg-canvas:\s*#f5f5f2;/);
  assert.match(css, /--bg-surface:\s*#ffffff;/);
  assert.match(css, /--text-primary:\s*#18181b;/);
  assert.match(css, /--accent:\s*#0f766e;/);
  assert.match(
    css,
    /@media \(prefers-color-scheme: dark\)[\s\S]*color-scheme:\s*dark;[\s\S]*--bg-canvas:\s*#111214;[\s\S]*--bg-surface:\s*#18191c;[\s\S]*--text-primary:\s*#f4f4f5;[\s\S]*--accent:\s*#2dd4bf;/,
  );
  assert.match(contentCss, /--wnacg-helper-accent:\s*#0f766e;/);
  assert.match(
    contentCss,
    /@media \(prefers-color-scheme: dark\)[\s\S]*--wnacg-helper-accent:\s*#5eead4;/,
  );
  assert.doesNotMatch(css, /#8839ef|#cba6f7|#18211d|#edf0ed|#1f5140|#d1782c/iu);
  assert.doesNotMatch(contentCss, /#8839ef|#cba6f7|#b95f1f|#d1782c|#26332d/iu);
});

test("所有静态 DOM id 唯一", async () => {
  const html = await read("app.html");
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test("关注卡片被约束在左侧栏内", async () => {
  const [css, app] = await Promise.all([read("styles.css"), read("app.js")]);
  assert.match(css, /\.watch-section\s*\{[^}]*overflow:\s*hidden;/s);
  assert.match(css, /\.watch-list\s*\{[^}]*min-width:\s*0;/s);
  assert.match(css, /\.watch-item\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
  assert.match(css, /\.watch-item-main\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;/s);
  assert.match(css, /\.watch-copy\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;/s);
  assert.match(app, /formatBaselineLabel\(watch\)/);
  assert.doesNotMatch(app, /`基线：\$\{watch\.baselineTitle\}`/);
});

test("列表页下载图标注入日期区域并通过后台保存到漫画目录", async () => {
  const [content, css, background, core] = await Promise.all([
    read("content-script.js"),
    read("content-script.css"),
    read("background.js"),
    read("core.js"),
  ]);
  assert.match(content, /querySelector\("\.info > \.info_col"\)/);
  assert.match(content, /infoColumn\.append\(createButton\(info\)\)/);
  assert.match(content, /dataset\.wnacgHelperMounted/);
  assert.match(content, /WNACG_QUICK_DOWNLOAD/);
  assert.match(content, /event\.isTrusted/);
  assert.match(content, /MutationObserver/);
  assert.match(content, /highlightTitle\(info\.titleLink\)/);
  assert.match(content, /document\.createTextNode\(part\.text\)/);
  assert.doesNotMatch(content, /innerHTML\s*=/);
  assert.match(css, /\.wnacg-helper-download\s*\{/);
  assert.match(css, /\.wnacg-helper-title-token\.is-translation\s*\{[^}]*#ff677d;[^}]*#4a1822;/s);
  assert.match(css, /\.wnacg-helper-title-token\.is-dl\s*\{[^}]*#a8e6cf;[^}]*#24483d;/s);
  assert.match(css, /\.wnacg-helper-title-token\.is-uncensored\s*\{[^}]*#6a9cbb;[^}]*#142b38;/s);
  assert.match(css, /vertical-align:\s*middle/);
  assert.match(background, /resolveDownloadManifest/);
  assert.match(core, /parseDownloadItemsText/);
  assert.match(core, /parseDownloadTitleText/);
  assert.match(core, /parseCollectionChapterPage/);
  assert.doesNotMatch(background, /probeZip/);
  assert.match(background, /chrome\.downloads\.onDeterminingFilename/);
  assert.match(background, /suggest\(\{ filename: relativePath, conflictAction: "uniquify" \}\)/);
  assert.match(background, /chrome\.downloads\.download/);
  assert.match(background, /conflictAction:\s*"uniquify"/);
  assert.match(background, /relativePath = `\$\{folder\}\/\$\{fileBase\}\.zip`/);
  assert.match(background, /chrome\.downloads\.onChanged/);
  assert.match(background, /startFlights/);
  assert.match(background, /recoverQuickDownloads/);
  assert.match(background, /resumeCollectionBatch/);
  assert.match(background, /collectionBatchNeedsResume/);
  assert.match(background, /将从未完成话数继续/);
  assert.match(background, /chrome\.downloads\.removeFile/);
  assert.match(background, /state\.quickDownloads/);
  assert.match(background, /mutateAppState/);
  assert.match(content, /isCollection/);
});

test("侧栏使用相同的莫兰迪红绿高亮标题标签", async () => {
  const [app, css] = await Promise.all([read("app.js"), read("styles.css")]);
  assert.match(app, /appendHighlightedTitle\(titleLink, record\.title\)/);
  assert.match(app, /document\.createTextNode\(part\.text\)/);
  assert.doesNotMatch(app, /innerHTML\s*=/);
  assert.match(css, /\.title-token\.is-translation\s*\{[^}]*#ff677d;[^}]*#4a1822;/s);
  assert.match(css, /\.title-token\.is-dl\s*\{[^}]*#a8e6cf;[^}]*#24483d;/s);
  assert.match(css, /\.title-token\.is-uncensored\s*\{[^}]*#6a9cbb;/s);
});

test("更新话数按漫画默认收起并惰性渲染，清理废弃模板与死代码", async () => {
  const [app, css, html] = await Promise.all([
    read("app.js"),
    read("styles.css"),
    read("app.html"),
  ]);
  assert.match(app, /const expandedUpdateGroups = new Set\(\);/);
  assert.match(app, /addEventListener\("click", handleUpdateGroupToggle\)/);
  assert.match(app, /createElement\("button", "update-group-toggle"\)/);
  assert.match(app, /toggle\.type = "button";/);
  assert.match(app, /toggle\.setAttribute\("aria-expanded", String\(expanded\)\)/);
  assert.match(app, /toggle\.setAttribute\("aria-controls", rowsId\)/);
  assert.match(app, /rows\.hidden = !expanded;/);
  assert.match(app, /rows\.dataset\.rendered = String\(expanded\);/);
  assert.match(app, /expandedUpdateGroups\.add\(comicName\)/);
  assert.match(app, /expandedUpdateGroups\.delete\(comicName\)/);
  assert.match(css, /\.update-group-toggle\s*\{[^}]*width:\s*100%;/s);
  assert.match(css, /\.update-group-toggle:focus-visible\s*\{[^}]*outline:/s);
  assert.match(css, /\.update-group-toggle\[aria-expanded="true"\] \.update-group-chevron/s);
  assert.doesNotMatch(html, /<template\b/, "不应再残留未使用的 <template>");
  assert.doesNotMatch(html, /id="watch-form-error"/, "不应再残留未使用的 #watch-form-error");
  assert.doesNotMatch(app, /function actionButton\(/, "不应再残留死代码 actionButton");
  assert.doesNotMatch(css, /\.toast\.is-(?:success|warning|error)/, "不应再残留无用 .toast.is-* 选择器");
});

test("下载主按钮已置顶至更新队列上方，页面浮窗通过原生 Side Panel 协同且无旧弹窗代码残留", async () => {
  const [html, css, content, background, app] = await Promise.all([
    read("app.html"),
    read("styles.css"),
    read("content-script.js"),
    read("background.js"),
    read("app.js"),
  ]);
  const downloadBtnIndex = html.indexOf('id="download-selected-btn"');
  const updatesListIndex = html.indexOf('id="updates-list"');
  assert.ok(downloadBtnIndex !== -1 && updatesListIndex !== -1, "应同时存在下载按钮与更新列表");
  assert.ok(downloadBtnIndex < updatesListIndex, "#download-selected-btn 必须位于 #updates-list 之前");
  assert.match(html, /id="panel-intent-banner"/);
  assert.match(html, /id="panel-intent-action"/);
  assert.doesNotMatch(html, /<footer class="updates-dock"/, "不应再残留底部 updates-dock");

  assert.match(content, /attachShadow\(\{ mode: "open" \}\)/);
  assert.match(content, /wnacg-helper-floating-root/);
  assert.match(content, /WNACG_OPEN_SIDE_PANEL/);
  assert.match(content, /wnacg-state-write/);
  assert.match(content, /wnacgFloatingUiV1/);
  assert.match(content, /wnacgDirSummaryV1/);
  assert.match(content, /fp-header-check/);
  assert.match(content, /checkBtn\.setAttribute\("aria-label", "检查更新"\)/);
  assert.match(content, /fpOpenSidePanel\("scan"\)/);
  assert.match(content, /WNACG_FLOATING_BATCH_DOWNLOAD/);
  assert.match(content, /WNACG_BACKGROUND_ADD_WATCH/);
  assert.doesNotMatch(content, /fpOpenSidePanel\("(?:download|retry|add-watch)"\)/);
  for (const code of [content, app, await read("offscreen.js")]) {
    assert.doesNotMatch(code, /innerHTML\s*=/);
  }

  assert.match(background, /WNACG_OPEN_SIDE_PANEL/);
  const panelIntent = await readFile(new URL("../panel-intent.js", import.meta.url), "utf8");
  assert.match(panelIntent, /WNACG_SIDE_PANEL_INTENT/);
  assert.match(panelIntent, /wnacgSidePanelIntent/);
  assert.match(background, /chrome\.sidePanel\.open\(/);

  assert.match(await read("session-scan.js"), /wnacgDirSummaryV1/);
  assert.match(app, /receivePanelIntents/);

  // 零残留验证：所有运行时文件中不得再出现独立弹窗旧代码
  const runtimeBundle = [html, css, content, background, app].join("\n");
  for (const legacy of [
    /WNACG_OPEN_POPUP/,
    /WNACG_POPUP_INTENT/,
    /wnacgPopupWindowId/,
    /windows\.create/,
    /mode=popup/,
    /data-surface="popup"/,
    /popup-intent-banner/,
  ]) {
    assert.doesNotMatch(runtimeBundle, legacy, `运行时代码中不应残留旧弹窗标识：${legacy}`);
  }
});

test("列表卡片高亮标签盒模型对齐 60px/40px 容器边界，末行底部圆角不被裁切", async () => {
  const css = await read("content-script.css");
  const titleMatch = css.match(
    /\.gallary_item\s+\.info\s*>\s*\.title:has\(\.wnacg-helper-title-token\)\s*\{([^}]+)\}/s
  );
  assert.ok(titleMatch, "应为含高亮标签的 .gallary_item .info > .title 声明行高规则");
  const titleLineHeightMatch = titleMatch[1].match(/line-height:\s*(\d+(?:\.\d+)?)px\s*;/);
  assert.ok(titleLineHeightMatch, "含高亮标签的标题容器应显式收敛像素行高");
  const titleLineHeight = Number(titleLineHeightMatch[1]);
  assert.ok(titleLineHeight * 3 <= 60, `3 行总高 ${titleLineHeight * 3}px 不得超出列表页 max-height: 60px`);
  assert.ok(titleLineHeight * 2 <= 40, `2 行总高 ${titleLineHeight * 2}px 不得超出主页 max-height: 40px`);

  const tokenMatch = css.match(/(?:^|\n)\.wnacg-helper-title-token\s*\{([^}]+)\}/s);
  assert.ok(tokenMatch, "应存在 .wnacg-helper-title-token 规则");
  const tokenBody = tokenMatch[1];
  assert.match(tokenBody, /box-sizing:\s*border-box\s*;/);
  assert.match(tokenBody, /white-space:\s*nowrap\s*;/);
  assert.match(tokenBody, /border-radius:\s*4px\s*;/);

  const marginMatch = tokenBody.match(/margin:\s*(\d+(?:\.\d+)?)(?:px)?\s+\d+(?:\.\d+)?px\s+(\d+(?:\.\d+)?)(?:px)?\s+\d+(?:\.\d+)?px\s*;/);
  assert.ok(marginMatch, "应显式声明四向 margin");
  const verticalMargin = Number(marginMatch[1]) + Number(marginMatch[2]);
  assert.equal(verticalMargin, 0, "高亮标签上下 margin 应为 0，避免额外撑高行框");

  const padMatch = tokenBody.match(/padding:\s*(\d+(?:\.\d+)?)px\s+\d+(?:\.\d+)?px\s*;/);
  assert.ok(padMatch, "应显式声明上下与左右 padding");
  const padY = Number(padMatch[1]);
  assert.ok(padY > 0, "高亮标签应保留明确的上下内边距以呈现完整圆角");

  const fontScaleMatch = tokenBody.match(/font-size:\s*(\d+(?:\.\d+)?)em\s*;/);
  const tokenLineHeightMatch = tokenBody.match(/line-height:\s*(\d+(?:\.\d+)?)\s*;/);
  assert.ok(fontScaleMatch && tokenLineHeightMatch, "应声明相对字号与紧凑行高");
  const baseFontPx = 14;
  const tokenOuterHeight = baseFontPx * Number(fontScaleMatch[1]) * Number(tokenLineHeightMatch[1]) + padY * 2 + verticalMargin;
  assert.ok(
    tokenOuterHeight <= titleLineHeight - 1,
    `高亮标签外盒高度 ${tokenOuterHeight.toFixed(2)}px 必须小于容器行高 ${titleLineHeight}px 并留出至少 1px 安全余量`
  );
});

test("浮窗与侧栏批量下载共用按主机限流与有限退避调度模块", async () => {
  const [background, app, throttle] = await Promise.all([
    read("background.js"),
    read("app.js"),
    read("download-throttle.js"),
  ]);
  assert.match(background, /const FLOATING_BATCH_CONCURRENCY = 3;/);
  assert.match(background, /from "\.\/download-throttle\.js"/);
  assert.match(background, /floatingZipScheduler\.run\(/);
  assert.match(background, /requestServer1DownloadUrl\(/);
  assert.match(app, /const BATCH_DOWNLOAD_CONCURRENCY = 3;/);
  assert.match(app, /from "\.\/download-throttle\.js"/);
  assert.match(app, /panelZipScheduler\.run\(/);
  assert.match(app, /requestServer1DownloadUrl\(/);
  assert.match(throttle, /export const DEFAULT_MAX_PER_HOST = 1;/);
  assert.match(throttle, /export const DEFAULT_HOST_COOLDOWN_MS = 400;/);
  assert.match(throttle, /export const SERVER1_MAX_PER_HOST = 3;/);
  assert.match(throttle, /export const SERVER1_HOST_COOLDOWN_MS = 0;/);
  assert.match(throttle, /export const DEFAULT_MAX_RETRIES = 2;/);
  assert.match(throttle, /export async function requestServer1DownloadUrl\(/);
  assert.match(throttle, /export async function openValidatedZipStream\(/);
});
