#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_FOLDER_BYTES, buildArchiveEntry, findUncensoredReplacement,
  hasZipLocalFileHeader, parseZip64EndOfCentralDirectory, parseZipEndOfCentralDirectory,
  sanitizeFileName, truncateUtf8, truncatedFileBase, validateZipCentralDirectory
} from "../core.js";

export const HOST_VERSION = "1.0.0";
export const MAX_IN_FRAME_BYTES = 768 * 1024;
export const MAX_OUT_FRAME_BYTES = 768 * 1024;
export const SCAN_PAGE_MAX_BYTES = 512 * 1024;
export const MAX_CHUNK_RAW_BYTES = 256 * 1024;
export const MAX_ACTIVE_JOBS = 6;

const MAX_ZIP_EOCD_SCAN_BYTES = 65_577;
const MAX_ZIP_CD_BYTES = 32 * 1024 * 1024;
const CURSOR_TTL_MS = 5 * 60 * 1000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const activeJobs = new Map();
const scanCursors = new Map();

const hostError = (code, message) => Object.assign(new Error(message), { code });
const logError = (tag, detail = "") => {
  try { process.stderr.write(`[wnacg-helper] ${tag}${detail ? `: ${detail}` : ""}\n`); } catch {}
};

function hasControlOrLoneSurrogate(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

export function validateSafeSegment(seg) {
  return typeof seg === "string" && seg.length > 0 && seg !== "." && seg !== ".." &&
    !seg.includes("/") && !seg.includes("\\") && !hasControlOrLoneSurrogate(seg) &&
    Buffer.byteLength(seg, "utf8") <= 255;
}

export function validateTwoSegmentZipPath(relPath) {
  if (typeof relPath !== "string" || !relPath || relPath.startsWith("/") || relPath.includes("\\")) return null;
  const parts = relPath.split("/");
  if (parts.length !== 2) return null;
  const [folderName, fileName] = parts;
  return validateSafeSegment(folderName) && validateSafeSegment(fileName) && /\.zip$/iu.test(fileName)
    ? { folderName, fileName } : null;
}

/** 解析 macOS `/sbin/mount` 输出：`<source> on <mountPoint> (<fsType>, <flags...>)`。 */
export function parseMountTable(output) {
  const entries = [];
  for (const raw of String(output || "").split(/\r?\n/u)) {
    const m = raw.trim().match(/^(.+) on (\/.*) \(([^)]+)\)$/u);
    if (!m) continue;
    const flags = m[3].split(",").map((s) => s.trim()).filter(Boolean);
    entries.push({ source: m[1].trim(), mountPoint: m[2], fsType: flags[0] || "", flags: flags.slice(1) });
  }
  return entries;
}

function loadConfig() {
  const configPath = process.env.WNACG_HELPER_CONFIG || path.join(os.homedir(), ".config", "wnacg-helper", "config.json");
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw hostError(error?.code === "ENOENT" ? "CONFIG_MISSING" : "CONFIG_INVALID",
      `无法读取本地助手配置：${error?.code || error?.message}`);
  }
  const libraryDir = typeof parsed?.libraryDir === "string" ? parsed.libraryDir.trim() : "";
  const saveDir = typeof parsed?.saveDir === "string" ? parsed.saveDir.trim() : libraryDir;
  if (!libraryDir || !path.isAbsolute(libraryDir) || hasControlOrLoneSurrogate(libraryDir) ||
      !saveDir || !path.isAbsolute(saveDir) || hasControlOrLoneSurrogate(saveDir)) {
    throw hostError("CONFIG_INVALID", "本地助手配置中的目录路径无效。");
  }
  return {
    libraryDir, saveDir,
    mountPoint: typeof parsed.mountPoint === "string" && parsed.mountPoint.trim() ? parsed.mountPoint.trim() : null,
    fsType: typeof parsed.fsType === "string" && parsed.fsType.trim() ? parsed.fsType.trim() : null,
    mountSource: typeof parsed.mountSource === "string" && parsed.mountSource.trim() ? parsed.mountSource.trim() : null,
    allowedOrigin: typeof parsed.allowedOrigin === "string" && parsed.allowedOrigin.trim() ? parsed.allowedOrigin.trim() : null
  };
}

function checkCallerOrigin(config) {
  if (!config.allowedOrigin) return;
  const caller = process.argv.slice(2).find((arg) => arg.startsWith("chrome-extension://"));
  if (caller && caller !== config.allowedOrigin) {
    throw hostError("ORIGIN_MISMATCH", "扩展来源与本地助手注册配置不匹配。");
  }
}

/**
 * 重启后若 `/Volumes/<name>` 已被残留目录占用，macOS 会把同一共享挂到 `/Volumes/<name>-1` 等带数字后缀的挂载点。
 * 只在共享来源与配置完全一致时认定为同一卷，避免误写入其他共享。
 */
function findRenamedMount(entries, mountPoint, config) {
  if (!config.mountSource) return null;
  return entries.find((e) => e.mountPoint.startsWith(`${mountPoint}-`) &&
    /^\d+$/u.test(e.mountPoint.slice(mountPoint.length + 1)) &&
    e.source === config.mountSource && (!config.fsType || e.fsType === config.fsType)) || null;
}

/** 校验外置卷/SMB 挂载状态与设备号，绝不在断开时创建 `/Volumes/...` 幽灵目录。 */
export function verifyDirectoryMount(config, requestedDir, mountOutput) {
  let targetDir = requestedDir;
  const volumesMount = String(targetDir || "").match(/^(\/Volumes\/[^/]+)(?:\/|$)/u)?.[1] || null;
  let mountPoint = volumesMount || config.mountPoint || "/";
  const requireMount = Boolean(volumesMount) || mountPoint !== "/";
  let readOnlyFlag = false;
  let mountStat = null;
  let realMount = "/";

  if (requireMount) {
    let entries;
    try {
      const out = mountOutput ?? execFileSync("/sbin/mount", [], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
      entries = parseMountTable(out);
    } catch {
      return { mounted: false, writable: false, error: "无法读取系统挂载表，请检查磁盘连接。" };
    }
    let matched = entries.find((e) => e.mountPoint === mountPoint);
    const renamed = !matched && volumesMount ? findRenamedMount(entries, mountPoint, config) : null;
    if (renamed) {
      targetDir = renamed.mountPoint + targetDir.slice(mountPoint.length);
      mountPoint = renamed.mountPoint;
      matched = renamed;
    }
    if (!matched) return { mounted: false, writable: false, error: `外置盘未挂载，请先连接 ${mountPoint}。` };
    if (config.fsType && matched.fsType !== config.fsType) {
      return { mounted: false, writable: false, error: `挂载卷文件系统不匹配（当前 ${matched.fsType}）。` };
    }
    if (config.mountSource && matched.source !== config.mountSource) {
      return { mounted: false, writable: false, error: "挂载卷来源与已配置共享不一致。" };
    }
    readOnlyFlag = matched.flags.includes("read-only");
    try {
      mountStat = fs.lstatSync(mountPoint);
      if (!mountStat.isDirectory() || mountStat.dev === fs.lstatSync(path.dirname(mountPoint)).dev) {
        return { mounted: false, writable: false, error: `挂载点 ${mountPoint} 未指向独立卷。` };
      }
      realMount = fs.realpathSync(mountPoint);
    } catch {
      return { mounted: false, writable: false, error: `无法访问挂载点 ${mountPoint}。` };
    }
  }

  let realTarget, targetStat;
  try {
    realTarget = fs.realpathSync(targetDir);
    targetStat = fs.statSync(realTarget);
  } catch {
    return { mounted: false, writable: false, error: "目标漫画根目录不存在或外置盘未就绪。" };
  }
  if (!targetStat.isDirectory()) return { mounted: false, writable: false, error: "目标漫画根路径不是目录。" };
  if (requireMount && (targetStat.dev !== mountStat.dev ||
      (realTarget !== realMount && !realTarget.startsWith(realMount + path.sep)))) {
    return { mounted: false, writable: false, error: "目标目录不在已挂载卷范围内。" };
  }
  try { fs.accessSync(realTarget, fs.constants.R_OK | fs.constants.X_OK); }
  catch { return { mounted: false, writable: false, error: "目标目录缺少读取权限。" }; }
  let writable = false;
  if (!readOnlyFlag) {
    try { fs.accessSync(realTarget, fs.constants.W_OK | fs.constants.X_OK); writable = true; } catch {}
  }
  return { mounted: true, writable, realDir: realTarget, dev: targetStat.dev, error: "" };
}

function assertConfinedFolder(realRoot, rootDev, folderName) {
  if (!validateSafeSegment(folderName)) throw hostError("INVALID_PATH", "漫画目录名包含非法路径字符。");
  const folderPath = path.join(realRoot, folderName);
  const lst = fs.lstatSync(folderPath);
  if (lst.isSymbolicLink() || !lst.isDirectory() || lst.dev !== rootDev) {
    throw hostError("INVALID_PATH", "漫画目录不是目标卷内的真实目录。");
  }
  const realFolder = fs.realpathSync(folderPath);
  if (path.dirname(realFolder) !== realRoot || !realFolder.startsWith(realRoot + path.sep)) {
    throw hostError("INVALID_PATH", "漫画目录超出受信任根目录。");
  }
  return { folderPath: realFolder, stat: lst };
}

function readRangeSync(fd, offset, length) {
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

/** 复用 core.js 校验磁盘 ZIP 的 PK\\x03\\x04、EOCD、中央目录与首条目本地头。 */
export function verifyZipFileAtPath(filePath, expectedSize = null, expectedDev = null) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error("目标不是普通文件。");
    if (expectedDev !== null && st.dev !== expectedDev) throw new Error("文件所在设备已变化。");
    const totalSize = st.size;
    if (expectedSize !== null && totalSize !== expectedSize) {
      throw new Error(`ZIP 大小不匹配：预期 ${expectedSize} 字节，实际 ${totalSize} 字节。`);
    }
    if (!Number.isSafeInteger(totalSize) || totalSize < 22) throw new Error("ZIP 文件过小，缺少 EOCD。");
    if (!hasZipLocalFileHeader(readRangeSync(fd, 0, 4))) throw new Error("ZIP 缺少有效本地文件头（PK\\x03\\x04）。");
    const tailStart = Math.max(0, totalSize - MAX_ZIP_EOCD_SCAN_BYTES);
    let meta = parseZipEndOfCentralDirectory(readRangeSync(fd, tailStart, totalSize - tailStart), tailStart, totalSize);
    if (meta.isZip64) {
      meta = parseZip64EndOfCentralDirectory(
        readRangeSync(fd, meta.zip64EocdOffset, Math.min(56, totalSize - meta.zip64EocdOffset)),
        meta.zip64EocdOffset
      );
    }
    if (meta.cdSize <= 0 || meta.cdSize > MAX_ZIP_CD_BYTES ||
        meta.cdOffset < 0 || meta.cdOffset + meta.cdSize > meta.eocdAbsOffset) {
      throw new Error("ZIP 中央目录范围无效或超出文件边界。");
    }
    const validated = validateZipCentralDirectory(readRangeSync(fd, meta.cdOffset, meta.cdSize), meta.totalEntries, meta.cdOffset);
    if (validated.firstLocalHeaderOffset !== null &&
        !hasZipLocalFileHeader(readRangeSync(fd, validated.firstLocalHeaderOffset, 4))) {
      throw new Error("ZIP 首条目缺少有效本地文件头（PK\\x03\\x04）。");
    }
    return { stat: st, validated };
  } finally {
    fs.closeSync(fd);
  }
}

function scanComicFolderArchives(realRoot, rootDev, comicName) {
  const folderNames = [...new Set([
    sanitizeFileName(comicName),
    truncateUtf8(sanitizeFileName(comicName), MAX_FOLDER_BYTES)
  ])].filter(validateSafeSegment);
  const seenDirs = new Set();
  const archives = [];
  for (const folderName of folderNames) {
    let checked;
    try { checked = assertConfinedFolder(realRoot, rootDev, folderName); }
    catch (err) { if (err?.code === "ENOENT" || err?.code === "INVALID_PATH") continue; throw err; }
    const key = `${checked.stat.dev}:${checked.stat.ino}`;
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    for (const fileName of fs.readdirSync(checked.folderPath)) {
      if (!/\.zip$/iu.test(fileName) || !validateSafeSegment(fileName)) continue;
      let fd;
      try {
        fd = fs.openSync(path.join(checked.folderPath, fileName), fs.constants.O_RDONLY | O_NOFOLLOW);
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.dev !== rootDev || st.size < 4) continue;
        if (!hasZipLocalFileHeader(readRangeSync(fd, 0, 4))) continue;
        archives.push(buildArchiveEntry({
          fileName, relativePath: `${folderName}/${fileName}`,
          size: st.size, lastModified: st.mtimeMs, source: "library", comicName
        }));
      } catch (err) {
        if (["ENOENT", "ELOOP", "EISDIR"].includes(err?.code)) continue;
        throw err;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
  }
  return archives;
}

function packScanPage(queue, responseId) {
  const entries = [];
  const placeholder = "c".repeat(32);
  const baseOverhead = Buffer.byteLength(JSON.stringify({
    v: 1, id: responseId, ok: true, entries: [], nextCursor: placeholder
  }), "utf8");
  let approxBytes = baseOverhead;
  const exactSize = () => Buffer.byteLength(JSON.stringify({
    v: 1, id: responseId, ok: true, entries, nextCursor: placeholder
  }), "utf8");

  while (queue.length) {
    const [prefix, archives] = queue[0];
    const prefixOverhead = Buffer.byteLength(JSON.stringify(prefix), "utf8") + 6;
    if (!archives.length) {
      if (approxBytes + prefixOverhead > SCAN_PAGE_MAX_BYTES && exactSize() + prefixOverhead > SCAN_PAGE_MAX_BYTES) break;
      entries.push([prefix, []]);
      if (exactSize() > SCAN_PAGE_MAX_BYTES) { entries.pop(); break; }
      approxBytes += prefixOverhead;
      queue.shift();
      continue;
    }
    const bucket = [prefix, []];
    entries.push(bucket);
    approxBytes += prefixOverhead;
    let moved = 0;
    while (moved < archives.length) {
      const itemBytes = Buffer.byteLength(JSON.stringify(archives[moved]), "utf8") + 1;
      if (approxBytes + itemBytes > SCAN_PAGE_MAX_BYTES) {
        approxBytes = exactSize();
        if (approxBytes + itemBytes > SCAN_PAGE_MAX_BYTES) break;
      }
      bucket[1].push(archives[moved]);
      approxBytes += itemBytes;
      moved += 1;
    }
    while (moved > 0 && exactSize() > SCAN_PAGE_MAX_BYTES) {
      bucket[1].pop();
      moved -= 1;
    }
    if (moved === 0) {
      entries.pop();
      if (!entries.length) throw hostError("FRAME_TOO_LARGE", "单条归档元数据超出分帧限制。");
      break;
    }
    if (moved === archives.length) queue.shift();
    else { queue[0] = [prefix, archives.slice(moved)]; break; }
  }
  return entries;
}

function cleanupJob(jobId) {
  const job = activeJobs.get(jobId);
  if (!job) return;
  activeJobs.delete(jobId);
  if (job.fd !== null) {
    try { fs.closeSync(job.fd); } catch {}
    job.fd = null;
  }
  if (job.partPath) {
    try { fs.unlinkSync(job.partPath); } catch {}
    job.partPath = null;
  }
}

function cleanupAllActiveJobs() {
  for (const jobId of [...activeJobs.keys()]) {
    cleanupJob(jobId);
  }
}

function pathExistsNoFollow(filePath) {
  try { fs.lstatSync(filePath); return true; }
  catch (err) { if (err?.code === "ENOENT") return false; throw err; }
}

function chooseNonExistingZipName(folderPath, title, aid) {
  const names = [`${truncatedFileBase(title, aid)}.zip`, `${truncatedFileBase(title, aid, ` [aid-${aid}]`)} [aid-${aid}].zip`];
  for (const name of names) {
    if (validateSafeSegment(name) && !pathExistsNoFollow(path.join(folderPath, name))) return name;
  }
  for (let i = 2; i < 1000; i += 1) {
    const suffix = ` [aid-${aid}-${i}]`;
    const name = `${truncatedFileBase(title, aid, suffix)}${suffix}.zip`;
    if (validateSafeSegment(name) && !pathExistsNoFollow(path.join(folderPath, name))) return name;
  }
  throw hostError("NAME_COLLISION", "无法生成不重复的 ZIP 文件名。");
}

function tryDeleteVerifiedReplacement(config, job, finalRelPath, publishedStat) {
  const rep = job.replacement;
  if (!rep) return { replacedFilePath: null, replacementCleanupError: null };
  if (rep.relativePath === finalRelPath) return { replacedFilePath: null, replacementCleanupError: "新旧文件路径相同，已保留原文件。" };
  const lib = verifyDirectoryMount(config, config.libraryDir);
  if (!lib.mounted || !lib.writable) return { replacedFilePath: null, replacementCleanupError: lib.error || "漫画库不可写，已保留旧版 ZIP。" };
  const parsed = validateTwoSegmentZipPath(rep.relativePath);
  if (!parsed) return { replacedFilePath: null, replacementCleanupError: "待替换旧档路径无效，已保留旧版 ZIP。" };
  try {
    const unique = findUncensoredReplacement(
      new Map([[job.comicName, scanComicFolderArchives(lib.realDir, lib.dev, job.comicName)]]),
      job.comicName, job.title
    );
    if (!unique || unique.relativePath !== rep.relativePath || unique.size !== rep.size || Math.abs(unique.lastModified - rep.mtimeMs) > 0.001) {
      return { replacedFilePath: null, replacementCleanupError: "原普通版 ZIP 已变动或存在多个候选，已保留旧版。" };
    }
    const { folderPath } = assertConfinedFolder(lib.realDir, lib.dev, parsed.folderName);
    const oldPath = path.join(folderPath, parsed.fileName);
    const { stat: oldStat } = verifyZipFileAtPath(oldPath, rep.size, lib.dev);
    if (oldStat.nlink !== 1 || oldStat.ino === publishedStat.ino || Math.abs(oldStat.mtimeMs - rep.mtimeMs) > 0.001) {
      return { replacedFilePath: null, replacementCleanupError: "原 ZIP 身份校验未通过，已保留旧版。" };
    }
    fs.unlinkSync(oldPath);
    return { replacedFilePath: rep.relativePath, replacementCleanupError: null };
  } catch (error) {
    return { replacedFilePath: null, replacementCleanupError: error?.message || "删除旧版 ZIP 失败，已保留旧版。" };
  }
}

function handlePing(msg, config) {
  const lib = verifyDirectoryMount(config, config.libraryDir);
  const save = config.saveDir === config.libraryDir ? lib : verifyDirectoryMount(config, config.saveDir);
  const mounted = Boolean(lib.mounted && save.mounted);
  return {
    v: 1, id: msg.id, ok: true, version: HOST_VERSION,
    libraryDir: config.libraryDir, saveDir: config.saveDir,
    mounted, writable: Boolean(mounted && save.writable),
    ...(mounted ? {} : { mountError: lib.error || save.error || "外置盘未挂载。" })
  };
}

function handleScanArchives(msg, config) {
  const mount = verifyDirectoryMount(config, config.libraryDir);
  if (!mount.mounted) throw hostError("VOLUME_NOT_MOUNTED", mount.error || "外置盘未挂载，请先连接目标磁盘。");
  const now = Date.now();
  for (const [k, v] of scanCursors) if (now - v.createdAt > CURSOR_TTL_MS) scanCursors.delete(k);
  while (scanCursors.size > 4) scanCursors.delete(scanCursors.keys().next().value);

  let queue;
  if (typeof msg.cursor === "string" && msg.cursor) {
    const saved = scanCursors.get(msg.cursor);
    if (!saved || saved.dev !== mount.dev || saved.realDir !== mount.realDir) {
      throw hostError("INVALID_CURSOR", "扫描分页游标已失效，请重新检查。");
    }
    scanCursors.delete(msg.cursor);
    queue = saved.queue;
  } else {
    if (!Array.isArray(msg.prefixes)) throw hostError("INVALID_REQUEST", "scanArchives 缺少 prefixes 数组。");
    const prefixes = [...new Set(msg.prefixes.map((s) => String(s ?? "").trim()).filter(Boolean))];
    queue = prefixes.map((prefix) => [prefix, scanComicFolderArchives(mount.realDir, mount.dev, prefix)]);
  }
  const entries = packScanPage(queue, msg.id);
  const nextCursor = queue.length ? crypto.randomBytes(16).toString("hex") : null;
  if (nextCursor) scanCursors.set(nextCursor, { queue, dev: mount.dev, realDir: mount.realDir, createdAt: Date.now() });
  return { v: 1, id: msg.id, ok: true, entries, nextCursor };
}

function handleWriteZip(msg, config) {
  const { stage } = msg;
  if (stage === "abort") {
    if (typeof msg.jobId === "string" && msg.jobId) cleanupJob(msg.jobId);
    else cleanupAllActiveJobs();
    return { v: 1, id: msg.id, ok: true, aborted: true };
  }
  if (stage === "begin") {
    if (activeJobs.size >= MAX_ACTIVE_JOBS) {
      throw hostError("JOB_BUSY", `并发写入任务已达上限（${MAX_ACTIVE_JOBS}），请等待已有任务完成。`);
    }
    const jobId = msg.jobId == null
      ? `job-${crypto.randomBytes(10).toString("hex")}`
      : (typeof msg.jobId === "string" ? msg.jobId : "");
    const comicName = typeof msg.comicName === "string" ? msg.comicName.trim() : "";
    const title = typeof msg.title === "string" ? msg.title.trim() : "";
    const aid = String(msg.aid ?? "").trim();
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(jobId) || !comicName || !title || !/^\d{1,12}$/.test(aid)) {
      throw hostError("INVALID_REQUEST", "writeZip.begin 参数无效。");
    }
    if (activeJobs.has(jobId)) {
      throw hostError("JOB_BUSY", "写入任务 ID 已被占用，请更换任务标识。");
    }
    const expectedBytes = msg.expectedBytes == null ? null : Number(msg.expectedBytes);
    if (expectedBytes !== null && (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0)) {
      throw hostError("INVALID_REQUEST", "expectedBytes 必须为正整数。");
    }
    let replacement = null;
    if (msg.replacement != null) {
      const r = msg.replacement;
      if (!r || !validateTwoSegmentZipPath(r.relativePath) || !Number.isSafeInteger(r.size) || r.size < 4 || !Number.isFinite(r.mtimeMs)) {
        throw hostError("INVALID_PATH", "待替换旧档参数无效。");
      }
      replacement = { relativePath: r.relativePath, size: r.size, mtimeMs: r.mtimeMs };
    }
    const mount = verifyDirectoryMount(config, config.saveDir);
    if (!mount.mounted) throw hostError("VOLUME_NOT_MOUNTED", mount.error || "外置盘未挂载，无法写入。");
    if (!mount.writable) throw hostError("NOT_WRITABLE", "目标保存目录不可写。");

    const folderName = truncateUtf8(sanitizeFileName(comicName), MAX_FOLDER_BYTES) || `漫画-${aid}`;
    if (!validateSafeSegment(folderName)) throw hostError("INVALID_PATH", "生成的漫画目录名无效。");
    const candidate = path.join(mount.realDir, folderName);
    if (!pathExistsNoFollow(candidate)) fs.mkdirSync(candidate, { mode: 0o755 });
    const { folderPath, stat: folderStat } = assertConfinedFolder(mount.realDir, mount.dev, folderName);
    const partPath = path.join(folderPath, `.wnacg-${jobId}.part`);
    const fd = fs.openSync(partPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    activeJobs.set(jobId, {
      jobId, comicName, title, aid, expectedBytes, replacement,
      folderName, folderPath, folderDev: folderStat.dev, folderIno: folderStat.ino,
      rootDev: mount.dev, partPath, fd, nextSeq: 0, bytesWritten: 0, headerBytes: []
    });
    return { v: 1, id: msg.id, ok: true, jobId, nextSeq: 0 };
  }
  if (stage === "chunk") {
    const job = typeof msg.jobId === "string" ? activeJobs.get(msg.jobId) : null;
    if (!job) throw hostError("JOB_NOT_FOUND", "写入任务不存在或已结束。");
    if (msg.seq !== job.nextSeq) throw hostError("SEQ_MISMATCH", `分块序号错乱：期望 ${job.nextSeq}。`);
    if (typeof msg.data !== "string" || !msg.data.length || msg.data.length % 4 !== 0 || !BASE64_PATTERN.test(msg.data)) {
      throw hostError("INVALID_CHUNK", "分块 Base64 数据无效。");
    }
    const chunk = Buffer.from(msg.data, "base64");
    if (chunk.byteLength === 0 || chunk.byteLength > MAX_CHUNK_RAW_BYTES) {
      throw hostError("INVALID_CHUNK", "分块大小超出 256 KiB 限制。");
    }
    if (job.headerBytes.length < 4) {
      for (let i = 0; i < chunk.byteLength && job.headerBytes.length < 4; i += 1) job.headerBytes.push(chunk[i]);
      if (job.headerBytes.length === 4 && !hasZipLocalFileHeader(job.headerBytes)) {
        cleanupJob(job.jobId);
        throw hostError("INVALID_ZIP", "写入内容缺少有效 ZIP 文件头（PK\\x03\\x04）。");
      }
    }
    try {
      for (let off = 0; off < chunk.byteLength;) off += fs.writeSync(job.fd, chunk, off, chunk.byteLength - off);
    } catch (error) {
      cleanupJob(job.jobId);
      throw error;
    }
    job.bytesWritten += chunk.byteLength;
    job.nextSeq += 1;
    return { v: 1, id: msg.id, ok: true, jobId: job.jobId, nextSeq: job.nextSeq, bytesWritten: job.bytesWritten };
  }
  if (stage === "commit") {
    const job = typeof msg.jobId === "string" ? activeJobs.get(msg.jobId) : null;
    if (!job) throw hostError("JOB_NOT_FOUND", "待提交的写入任务不存在。");
    if (msg.bytesWritten !== job.bytesWritten) {
      cleanupJob(job.jobId);
      throw hostError("SIZE_MISMATCH", `提交字节数不一致：客户端 ${msg.bytesWritten}，磁盘 ${job.bytesWritten}。`);
    }
    if (job.expectedBytes !== null && job.bytesWritten !== job.expectedBytes) {
      cleanupJob(job.jobId);
      throw hostError("SIZE_MISMATCH", `ZIP 下载不完整：预期 ${job.expectedBytes} 字节，实际 ${job.bytesWritten} 字节。`);
    }
    try {
      fs.fsyncSync(job.fd);
      fs.closeSync(job.fd);
      job.fd = null;
      verifyZipFileAtPath(job.partPath, job.bytesWritten, job.rootDev);
      const mount = verifyDirectoryMount(config, config.saveDir);
      if (!mount.mounted || !mount.writable || mount.dev !== job.rootDev) {
        throw hostError("VOLUME_NOT_MOUNTED", "提交前目标卷状态已变化，已中止发布。");
      }
      const curFolder = assertConfinedFolder(mount.realDir, mount.dev, job.folderName);
      if (curFolder.stat.dev !== job.folderDev || curFolder.stat.ino !== job.folderIno) {
        throw hostError("INVALID_PATH", "漫画目录在写入期间发生变化，已中止发布。");
      }
      const finalName = chooseNonExistingZipName(job.folderPath, job.title, job.aid);
      const finalPath = path.join(job.folderPath, finalName);
      if (pathExistsNoFollow(finalPath)) throw hostError("FILE_EXISTS", "目标 ZIP 文件已存在，拒绝覆盖。");
      fs.renameSync(job.partPath, finalPath);
      job.partPath = null;
      activeJobs.delete(job.jobId);

      const { stat: publishedStat } = verifyZipFileAtPath(finalPath, job.bytesWritten, job.rootDev);
      const finalRelativePath = `${job.folderName}/${finalName}`;
      const { replacedFilePath, replacementCleanupError } = tryDeleteVerifiedReplacement(config, job, finalRelativePath, publishedStat);
      return {
        v: 1, id: msg.id, ok: true, jobId: job.jobId,
        fileName: finalName, relativePath: finalRelativePath, bytesWritten: job.bytesWritten,
        replacedFilePath, replacementCleanupError
      };
    } catch (error) {
      cleanupJob(job.jobId);
      if (!error.code) error.code = "INVALID_ZIP";
      throw error;
    }
  }
  throw hostError("INVALID_REQUEST", `未知 writeZip 阶段：${String(stage)}`);
}

export function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.v !== 1 || typeof msg.id !== "string" || !msg.id) {
    return { v: 1, id: String(msg?.id || ""), ok: false, code: "INVALID_REQUEST", message: "消息协议头无效。" };
  }
  try {
    const config = loadConfig();
    checkCallerOrigin(config);
    if (msg.cmd === "ping") return handlePing(msg, config);
    if (msg.cmd === "scanArchives") return handleScanArchives(msg, config);
    if (msg.cmd === "writeZip") return handleWriteZip(msg, config);
    return { v: 1, id: msg.id, ok: false, code: "UNKNOWN_CMD", message: `不支持的命令：${String(msg.cmd)}` };
  } catch (error) {
    return { v: 1, id: msg.id, ok: false, code: error?.code || "HOST_ERROR", message: error?.message || "本机助手执行失败。" };
  }
}

function writeFrame(payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.byteLength > MAX_OUT_FRAME_BYTES) throw new Error(`响应帧超出上限（${json.byteLength} 字节）。`);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(json.byteLength, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

function startStdioLoop() {
  let buffer = Buffer.alloc(0);
  let fatal = false;
  const terminate = (reason) => {
    if (fatal) return;
    fatal = true;
    cleanupAllActiveJobs();
    if (reason) logError("terminate", reason);
    process.exit(reason ? 1 : 0);
  };
  process.on("SIGTERM", () => terminate());
  process.on("SIGINT", () => terminate());
  process.on("uncaughtException", (err) => terminate(err?.code || "uncaught"));
  process.stdin.on("data", (chunk) => {
    if (fatal) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 4) {
      const frameLen = buffer.readUInt32LE(0);
      if (frameLen === 0 || frameLen > MAX_IN_FRAME_BYTES) return terminate(`invalid frame length ${frameLen}`);
      if (buffer.length < 4 + frameLen) break;
      const body = buffer.subarray(4, 4 + frameLen);
      buffer = buffer.subarray(4 + frameLen);
      let msg;
      try { msg = JSON.parse(UTF8_DECODER.decode(body)); }
      catch { return terminate("invalid utf8 or json frame"); }
      writeFrame(handleMessage(msg));
    }
  });
  process.stdin.on("end", () => terminate());
  process.stdin.on("error", () => terminate("stdin error"));
}

const isEntrypoint = process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) startStdioLoop();
