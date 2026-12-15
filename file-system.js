import {
  extractChapterLabel,
  hasZipLocalFileHeader,
  hasZipSignature,
  normalizeTitle,
  parseUncensoredVersion,
  parseZip64EndOfCentralDirectory,
  parseZipEndOfCentralDirectory,
  sanitizeFileName,
  truncateUtf8,
  validateZipCentralDirectory
} from "./core.js";

const DB_NAME = "wnacg-directory-access";
const STORE_NAME = "handles";
const ROOT_KEY = "download-root";
const LIBRARY_KEY = "comic-library-root";
const PERMISSION_QUERY_TIMEOUT_MS = 2_000;
const MAX_FOLDER_BYTES = 80;
const MAX_FILE_BASE_BYTES = 180;
const UTF8_ENCODER = new TextEncoder();

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, operation) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, mode);
      const store = transaction.objectStore(STORE_NAME);
      const request = operation(store);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function getDirectoryHandle() {
  return withStore("readonly", (store) => store.get(ROOT_KEY));
}

export async function getLibraryDirectoryHandle() {
  return withStore("readonly", (store) => store.get(LIBRARY_KEY));
}

export async function chooseDirectory() {
  if (!("showDirectoryPicker" in window)) {
    throw new Error("当前 Chrome 不支持目录授权，请升级桌面版 Chrome。");
  }
  const handle = await window.showDirectoryPicker({ mode: "readwrite" });
  await withStore("readwrite", (store) => store.put(handle, ROOT_KEY));
  return handle;
}

export async function chooseLibraryDirectory() {
  if (!("showDirectoryPicker" in window)) {
    throw new Error("当前 Chrome 不支持目录授权，请升级桌面版 Chrome。");
  }
  // 漫画库仅用于查重；选择和后续权限均为只读，不得创建或修改文件。
  const handle = await window.showDirectoryPicker({ mode: "read" });
  await withStore("readwrite", (store) => store.put(handle, LIBRARY_KEY));
  return handle;
}

async function queryHandlePermission(handle, mode) {
  if (!handle) return "missing";
  let timeout;
  try {
    // 已存储的目录句柄可能一直等不到 Chrome 返回权限状态。
    return await Promise.race([
      handle.queryPermission({ mode }),
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve("unavailable"), PERMISSION_QUERY_TIMEOUT_MS);
      })
    ]);
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timeout);
  }
}

export function queryLibraryPermission(handle) {
  return queryHandlePermission(handle, "read");
}

export async function ensureLibraryPermission(handle, request = false) {
  if (!handle) return false;
  const current = await queryLibraryPermission(handle);
  if (current === "granted") return true;
  if (request && current === "prompt") {
    return (await handle.requestPermission({ mode: "read" })) === "granted";
  }
  return false;
}

export async function ensureLibraryWritePermission(handle, request = false) {
  if (!handle) return false;
  try {
    const options = { mode: "readwrite" };
    const current = await queryDirectoryPermission(handle);
    if (current === "granted") return true;
    return Boolean(request && current === "prompt" &&
      await handle.requestPermission(options) === "granted");
  } catch {
    return false;
  }
}

function normalizedArchiveStem(fileName) {
  return normalizeTitle(String(fileName).replace(/\.zip$/iu, ""))
    .replace(/ \(\d+\)$/u, "");
}

function normalizeChapterIdentity(label) {
  return normalizeTitle(label).replace(/^第/u, "").replace(/話/gu, "话").replace(/巻/gu, "卷");
}

function chapterIdentity(title, comicName) {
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

function aidFromArchiveStem(stem) {
  return stem.match(/(?:^wnacg-|\[aid-)(\d+)(?:-\d+)?\]?$/iu)?.[1] || null;
}

/**
 * 只读取授权漫画库的第一层漫画文件夹及其中 ZIP；不进入子目录、不写入文件。
 * 返回 Map<漫画名, Array<{fileName, relativePath, size, stem, aid, chapter}>>。
 */
export async function scanLocalArchiveIndex(rootHandle, comicNames = [], source = "library") {
  if (!rootHandle) throw new Error("尚未选择本地漫画库目录。");
  const index = new Map();
  for (const comicName of new Set(comicNames.map((name) => String(name).trim()).filter(Boolean))) {
    const folderNames = [...new Set([
      sanitizeFileName(comicName),
      truncateUtf8(sanitizeFileName(comicName), 80)
    ])];
    const archives = [];
    for (const folderName of folderNames) {
      let folder;
      try {
        folder = await rootHandle.getDirectoryHandle(folderName, { create: false });
      } catch (error) {
        if (error?.name === "NotFoundError") continue;
        throw error;
      }
      for await (const handle of folder.values()) {
        if (handle.kind !== "file" || !/\.zip$/iu.test(handle.name)) continue;
        const file = await handle.getFile();
        if (file.size < 4) continue;
        const signature = new Uint8Array(await file.slice(0, 4).arrayBuffer());
        if (!hasZipSignature(signature) || signature[2] !== 0x03 || signature[3] !== 0x04) {
          continue;
        }
        const stem = normalizedArchiveStem(handle.name);
        archives.push({
          fileName: handle.name,
          relativePath: `${folderName}/${handle.name}`,
          size: file.size,
          lastModified: file.lastModified,
          source,
          stem,
          aid: aidFromArchiveStem(stem),
          chapter: chapterIdentity(stem, comicName)
        });
      }
    }
    index.set(comicName, archives);
  }
  return index;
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

export async function removeLocalArchive(rootHandle, archive) {
  if (!rootHandle || !archive || !Number.isInteger(archive.size)) {
    throw new Error("无法确认待替换的本地 ZIP。");
  }
  const [folderName, fileName, ...extra] = String(archive.relativePath || "").split("/");
  if (extra.length || !folderName || fileName !== archive.fileName ||
      !/\.zip$/iu.test(fileName)) {
    throw new Error("待替换 ZIP 路径无效，已取消删除。");
  }
  const directory = await rootHandle.getDirectoryHandle(folderName, { create: false });
  const handle = await directory.getFileHandle(fileName, { create: false });
  const file = await handle.getFile();
  const signature = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (file.size !== archive.size ||
      (Number.isFinite(archive.lastModified) && file.lastModified !== archive.lastModified) ||
      !hasZipSignature(signature) ||
      signature[2] !== 0x03 || signature[3] !== 0x04) {
    throw new Error("原 ZIP 已变化，已取消删除。");
  }
  await directory.removeEntry(fileName);
}

export function queryDirectoryPermission(handle) {
  return queryHandlePermission(handle, "readwrite");
}

export async function ensureDirectoryPermission(handle, request = false) {
  if (!handle) return false;
  const current = await queryDirectoryPermission(handle);
  if (current === "granted") return true;
  if (request && current === "prompt") {
    return (await handle.requestPermission({ mode: "readwrite" })) === "granted";
  }
  return false;
}

async function existingFileSize(directory, name) {
  try {
    const handle = await directory.getFileHandle(name, { create: false });
    const file = await handle.getFile();
    return file.size;
  } catch (error) {
    if (error?.name === "NotFoundError") return null;
    throw error;
  }
}

function truncatedFileBase(title, aid, suffix = "") {
  const fallback = `wnacg-${aid}`;
  const rawBase = sanitizeFileName(title).replace(/\.zip$/iu, "") || fallback;
  const suffixBytes = UTF8_ENCODER.encode(suffix).byteLength;
  const budget = Math.max(16, MAX_FILE_BASE_BYTES - suffixBytes);
  return truncateUtf8(rawBase, budget) || truncateUtf8(fallback, budget) || "wnacg";
}

async function chooseAvailableName(directory, title, aid) {
  // 按 UTF-8 字节预算截断文件基名（上限 180B），避免在 APFS/ext4 上超过单组件 255B 硬限制。
  const primary = `${truncatedFileBase(title, aid)}.zip`;
  const primarySize = await existingFileSize(directory, primary);
  if (primarySize === null || primarySize === 0) return primary;

  const aidSuffix = ` [aid-${aid}]`;
  const withAid = `${truncatedFileBase(title, aid, aidSuffix)}${aidSuffix}.zip`;
  const withAidSize = await existingFileSize(directory, withAid);
  if (withAidSize === null || withAidSize === 0) return withAid;

  for (let index = 2; index < 1000; index += 1) {
    const indexedSuffix = ` [aid-${aid}-${index}]`;
    const candidate = `${truncatedFileBase(title, aid, indexedSuffix)}${indexedSuffix}.zip`;
    const candidateSize = await existingFileSize(directory, candidate);
    if (candidateSize === null || candidateSize === 0) return candidate;
  }
  throw new Error("无法生成不重复的文件名。");
}

const MAX_ZIP_EOCD_SCAN_BYTES = 65_577;

/**
 * 校验已落盘的 ZIP 文件结构完整性（EOCD、中央目录及至少一个有效文件条目）。
 * 仅在无法读取或结构不完整时抛出带中文原因的错误，绝不修改目标文件。
 */
export async function verifyWrittenZipIntegrity(fileHandle) {
  if (!fileHandle || typeof fileHandle.getFile !== "function") {
    throw new Error("无法读取已写入的 ZIP 文件，无法确认归档完整。");
  }
  const file = await fileHandle.getFile();
  const totalSize = Number(file?.size);
  if (!Number.isSafeInteger(totalSize) || totalSize < 22) {
    throw new Error("新版 ZIP 文件过小，缺少中央目录结束记录（EOCD）。");
  }
  const tailStart = Math.max(0, totalSize - MAX_ZIP_EOCD_SCAN_BYTES);
  const tailBytes = new Uint8Array(await file.slice(tailStart, totalSize).arrayBuffer());
  let meta = parseZipEndOfCentralDirectory(tailBytes, tailStart, totalSize);
  if (meta.isZip64) {
    const zip64End = Math.min(totalSize, meta.zip64EocdOffset + 56);
    const zip64Bytes = new Uint8Array(await file.slice(meta.zip64EocdOffset, zip64End).arrayBuffer());
    meta = parseZip64EndOfCentralDirectory(zip64Bytes, meta.zip64EocdOffset);
  }
  if (meta.cdSize <= 0 || meta.cdOffset < 0 || meta.cdOffset + meta.cdSize > meta.eocdAbsOffset) {
    throw new Error("新版 ZIP 中央目录范围无效或超出文件边界。");
  }
  const cdBytes = new Uint8Array(
    await file.slice(meta.cdOffset, meta.cdOffset + meta.cdSize).arrayBuffer()
  );
  const validated = validateZipCentralDirectory(cdBytes, meta.totalEntries, meta.cdOffset);
  if (validated.firstLocalHeaderOffset !== null) {
    const headerBytes = new Uint8Array(
      await file.slice(validated.firstLocalHeaderOffset, validated.firstLocalHeaderOffset + 4).arrayBuffer()
    );
    if (!hasZipLocalFileHeader(headerBytes)) {
      throw new Error("新版 ZIP 首条目缺少有效本地文件头（PK\\x03\\x04）。");
    }
  }
  return validated;
}

async function writeZipResponseWithHandle({
  rootHandle,
  comicName,
  title,
  aid,
  response,
  onProgress
}) {
  if (!response.ok) {
    throw new Error(`ZIP 请求失败（HTTP ${response.status}）。`);
  }
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType && !/(zip|octet-stream)/.test(contentType)) {
    throw new Error(`下载响应不是 ZIP 文件（${contentType}）。`);
  }
  if (!response.body) {
    throw new Error("浏览器未提供可读取的下载数据流。");
  }

  const reader = response.body.getReader();
  // 响应流首块可能不足 4 字节，需跨块收集前 4 字节确认完整本地文件头 PK\x03\x04 后再建文件。
  const initialChunks = [];
  let initialBytes = 0;
  try {
    while (initialBytes < 4) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) {
        initialChunks.push(value);
        initialBytes += value.byteLength;
      }
    }
  } catch (error) {
    reader.releaseLock();
    throw error;
  }

  const header = new Uint8Array(Math.min(initialBytes, 4));
  let headerOffset = 0;
  for (const chunk of initialChunks) {
    const take = Math.min(chunk.byteLength, 4 - headerOffset);
    header.set(chunk.subarray(0, take), headerOffset);
    headerOffset += take;
    if (headerOffset >= 4) break;
  }
  if (header.byteLength < 4 || !hasZipLocalFileHeader(header)) {
    reader.releaseLock();
    throw new Error("下载内容缺少有效 ZIP 文件头，已停止写入。");
  }

  // 目录名截断至 80B，与一键下载保持同一路径规则，同时 scanLocalArchiveIndex 兼容老目录查重。
  const directoryName =
    truncateUtf8(sanitizeFileName(comicName), MAX_FOLDER_BYTES) || `漫画-${aid}`;
  const comicDirectory = await rootHandle.getDirectoryHandle(directoryName, { create: true });
  const fileName = await chooseAvailableName(comicDirectory, title, aid);
  const fileHandle = await comicDirectory.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  const total = Number(response.headers.get("content-length")) || 0;
  let written = 0;

  try {
    for (const chunk of initialChunks) {
      await writable.write(chunk);
      written += chunk.byteLength;
      onProgress?.({ written, total });
    }
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      written += value.byteLength;
      onProgress?.({ written, total });
    }
    if (total && written !== total) {
      throw new Error(`ZIP 下载不完整：预期 ${total} 字节，实际 ${written} 字节。`);
    }
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  return {
    fileName,
    relativePath: `${directoryName}/${fileName}`,
    bytesWritten: written,
    fileHandle
  };
}

export async function writeZipResponse(options) {
  const { fileHandle: _fileHandle, ...result } = await writeZipResponseWithHandle(options);
  return result;
}

export async function writeZipReplacingArchive({ replacement, replacementRootHandle, ...download }) {
  const { fileHandle, ...written } = await writeZipResponseWithHandle(download);
  if (!replacement) return { ...written, replacementCleanupError: null };
  try {
    // 执行自动删除本地旧版前，必须证实已落盘的新版 ZIP 拥有完整 EOCD 与有效文件条目。
    await verifyWrittenZipIntegrity(fileHandle);
    await removeLocalArchive(replacementRootHandle, replacement);
    return { ...written, replacementCleanupError: null };
  } catch (error) {
    return { ...written, replacementCleanupError: error };
  }
}
