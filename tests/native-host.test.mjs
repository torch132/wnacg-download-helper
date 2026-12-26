import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_FOLDER_BYTES, sanitizeFileName, truncateUtf8 } from "../core.js";
import {
  MAX_ACTIVE_JOBS,
  SCAN_PAGE_MAX_BYTES,
  parseMountTable,
  validateTwoSegmentZipPath,
  verifyDirectoryMount
} from "../native-host/host.mjs";

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST_PATH = path.join(REPO_DIR, "native-host", "host.mjs");
const INSTALL_SH = path.join(REPO_DIR, "native-host", "install.sh");
const UNINSTALL_SH = path.join(REPO_DIR, "native-host", "uninstall.sh");
const TEST_EXT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_ORIGIN = `chrome-extension://${TEST_EXT_ID}/`;

/** 构造最小合法 ZIP 归档（含 1 个真实文件条目、本地头、中央目录和 EOCD）。 */
function buildValidZip(entryName = "001.jpg", contentText = "hello-wnacg-zip") {
  const nameBuf = Buffer.from(entryName, "utf8");
  const dataBuf = Buffer.from(contentText, "utf8");

  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(0, 8);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + dataBuf.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(0, 10);
  cdHeader.writeUInt32LE(0, 16);
  cdHeader.writeUInt32LE(dataBuf.length, 20);
  cdHeader.writeUInt32LE(dataBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt32LE(0, 42);
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, dataBuf, cdHeader, eocd]);
}

function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** 启动真实子进程并通过 4 字节小端长度前缀帧收发 Native Messaging 消息。 */
function spawnNativeHost(cmd, args, env = {}) {
  const child = spawn(cmd, args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let outBuf = Buffer.alloc(0);
  const frames = [];
  const waiters = [];
  let stderr = "";

  const flush = () => {
    while (outBuf.length >= 4) {
      const len = outBuf.readUInt32LE(0);
      if (outBuf.length < 4 + len) break;
      const body = outBuf.subarray(4, 4 + len);
      outBuf = outBuf.subarray(4 + len);
      const parsed = { rawBytes: body.length, msg: JSON.parse(body.toString("utf8")) };
      if (waiters.length) waiters.shift().resolve(parsed);
      else frames.push(parsed);
    }
  };

  child.stdout.on("data", (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    flush();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      while (waiters.length) waiters.shift().reject(new Error(`Host 已退出 (${code}/${signal}): ${stderr}`));
      resolve({ code, signal, stderr });
    });
  });

  const nextFrame = () => {
    if (frames.length) return Promise.resolve(frames.shift());
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };

  const send = async (msg) => {
    child.stdin.write(encodeFrame(msg));
    return (await nextFrame()).msg;
  };

  const close = async () => {
    child.stdin.end();
    return exitPromise;
  };

  return { child, send, nextFrame, close, exitPromise };
}

function makeTempFixture(configOverrides = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-host-test-"));
  const rootDir = path.join(base, "library");
  fs.mkdirSync(rootDir, { recursive: true });
  const configPath = path.join(base, "config.json");
  const config = {
    version: 1,
    libraryDir: rootDir,
    saveDir: rootDir,
    mountPoint: "/",
    allowedOrigin: TEST_ORIGIN,
    ...configOverrides
  };
  fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  return {
    base,
    rootDir,
    configPath,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true })
  };
}

test("parseMountTable 与 verifyDirectoryMount 准确识别 SMB 挂载并拦截未挂载外置盘", () => {
  const sample = [
    "/dev/disk3s3s1 on / (apfs, sealed, local, read-only, journaled)",
    "//torch@Unraid-NAS._smb._tcp.local/media on /Volumes/media (smbfs, nodev, nosuid, mounted by liulu)",
    "/dev/disk5s1 on /Volumes/My Backup 16 (apfs, local, nodev)"
  ].join("\n");
  const parsed = parseMountTable(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].mountPoint, "/Volumes/media");
  assert.equal(parsed[1].fsType, "smbfs");
  assert.equal(parsed[2].mountPoint, "/Volumes/My Backup 16");

  // 未挂载的 /Volumes 路径必须返回 mounted: false，且绝不创建目录
  const missingTarget = "/Volumes/wnacg-definitely-not-mounted-test/comic/韩漫";
  const res = verifyDirectoryMount(
    { libraryDir: missingTarget, saveDir: missingTarget, mountPoint: "/Volumes/wnacg-definitely-not-mounted-test", fsType: "smbfs" },
    missingTarget,
    sample
  );
  assert.equal(res.mounted, false);
  assert.equal(res.writable, false);
  assert.equal(fs.existsSync("/Volumes/wnacg-definitely-not-mounted-test"), false);
});

test("重启后共享被挂到 /Volumes/<name>-N 时按共享来源识别，来源不同或无来源配置则仍判未挂载", () => {
  const name = `wnacg-rename-${process.pid}`;
  const source = "//torch@Unraid-NAS._smb._tcp.local/media";
  const dir = `/Volumes/${name}/comic/韩漫`;
  const base = { libraryDir: dir, saveDir: dir, mountPoint: `/Volumes/${name}`, fsType: "smbfs" };
  const table = (src, suffix) => `${src} on /Volumes/${name}${suffix} (smbfs, nodev, nosuid, mounted by liulu)`;

  // 来源一致：必须进入 /Volumes/<name>-1 的真实校验。该目录不存在，所以报“无法访问挂载点”，而不是“未挂载”。
  const hit = verifyDirectoryMount({ ...base, mountSource: source }, dir, table(source, "-1"));
  assert.equal(hit.mounted, false);
  assert.match(hit.error, new RegExp(`无法访问挂载点 /Volumes/${name}-1`, "u"));

  // 来源不同的共享、非数字后缀、配置里没有来源：都不能误认
  for (const [cfg, out] of [
    [{ ...base, mountSource: source }, table("//torch@other-nas.local/media", "-1")],
    [{ ...base, mountSource: source }, table(source, "-backup")],
    [{ ...base }, table(source, "-1")]
  ]) {
    const res = verifyDirectoryMount(cfg, dir, out);
    assert.equal(res.mounted, false);
    assert.match(res.error, /外置盘未挂载/u);
  }
  assert.equal(fs.existsSync(`/Volumes/${name}`), false);
  assert.equal(fs.existsSync(`/Volumes/${name}-1`), false);
});

test("Native Host 真实帧协议：支持拆包粘包、ping（已挂载/未挂载）与非法 origin/帧长拦截", async () => {
  const fixture = makeTempFixture();
  try {
    const host = spawnNativeHost(process.execPath, [HOST_PATH, TEST_ORIGIN], {
      WNACG_HELPER_CONFIG: fixture.configPath
    });
    // 拆包发送第 1 帧 + 粘包同时发送第 2 帧
    const f1 = encodeFrame({ v: 1, id: "p1", cmd: "ping" });
    const f2 = encodeFrame({ v: 1, id: "p2", cmd: "ping" });
    host.child.stdin.write(f1.subarray(0, 3));
    host.child.stdin.write(Buffer.concat([f1.subarray(3), f2]));
    const r1 = (await host.nextFrame()).msg;
    const r2 = (await host.nextFrame()).msg;
    assert.equal(r1.id, "p1");
    assert.equal(r1.ok, true);
    assert.equal(r1.mounted, true);
    assert.equal(r1.writable, true);
    assert.equal(r1.libraryDir, fixture.rootDir);
    assert.equal(r2.id, "p2");
    assert.equal(r2.ok, true);
    await host.close();

    // 错误扩展 origin 必须被拒绝
    const wrongOriginHost = spawnNativeHost(process.execPath, [HOST_PATH, "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/"], {
      WNACG_HELPER_CONFIG: fixture.configPath
    });
    const rejected = await wrongOriginHost.send({ v: 1, id: "bad-origin", cmd: "ping" });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "ORIGIN_MISMATCH");
    await wrongOriginHost.close();

    // 非法帧长（0 字节）必须立即退出
    const badFrameHost = spawnNativeHost(process.execPath, [HOST_PATH, TEST_ORIGIN], {
      WNACG_HELPER_CONFIG: fixture.configPath
    });
    const zeroLen = Buffer.alloc(4);
    zeroLen.writeUInt32LE(0, 0);
    badFrameHost.child.stdin.write(zeroLen);
    const exitInfo = await badFrameHost.exitPromise;
    assert.equal(exitInfo.code, 1);

    // 未挂载外置盘配置 ping 返回 mounted: false 且不新建目录
    const unmountedDir = "/Volumes/wnacg-unmounted-volume-xyz/韩漫";
    const unmountedCfg = path.join(fixture.base, "unmounted.json");
    fs.writeFileSync(unmountedCfg, JSON.stringify({
      version: 1,
      libraryDir: unmountedDir,
      saveDir: unmountedDir,
      mountPoint: "/Volumes/wnacg-unmounted-volume-xyz",
      allowedOrigin: TEST_ORIGIN
    }));
    const unmountedHost = spawnNativeHost(process.execPath, [HOST_PATH, TEST_ORIGIN], {
      WNACG_HELPER_CONFIG: unmountedCfg
    });
    const pingUnmounted = await unmountedHost.send({ v: 1, id: "u1", cmd: "ping" });
    assert.equal(pingUnmounted.ok, true);
    assert.equal(pingUnmounted.mounted, false);
    assert.equal(pingUnmounted.writable, false);
    const scanUnmounted = await unmountedHost.send({ v: 1, id: "u2", cmd: "scanArchives", prefixes: ["测试"] });
    assert.equal(scanUnmounted.ok, false);
    assert.equal(scanUnmounted.code, "VOLUME_NOT_MOUNTED");
    assert.equal(fs.existsSync("/Volumes/wnacg-unmounted-volume-xyz"), false);
    await unmountedHost.close();
  } finally {
    fixture.cleanup();
  }
});

test("scanArchives 兼容历史完整目录与 80B 截断目录，过滤伪 ZIP，并严格 <= 512 KiB 自动分页", async () => {
  const fixture = makeTempFixture();
  try {
    const validZip = buildValidZip();
    const longComic = "超长标题漫画名测试用于验证超过八十字节目录截断与原完整目录名同时兼容扫描行为_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const fullFolder = sanitizeFileName(longComic);
    const truncFolder = truncateUtf8(fullFolder, MAX_FOLDER_BYTES);
    assert.notEqual(fullFolder, truncFolder);

    fs.mkdirSync(path.join(fixture.rootDir, fullFolder), { recursive: true });
    fs.mkdirSync(path.join(fixture.rootDir, truncFolder), { recursive: true });
    fs.writeFileSync(path.join(fixture.rootDir, fullFolder, `${longComic} 第01话 [中国翻訳].zip`), validZip);
    fs.writeFileSync(path.join(fixture.rootDir, truncFolder, `${longComic} 第02话 [中国翻訳].zip`), validZip);
    // 伪造 ZIP（缺少 PK\x03\x04）和符号链接均应被忽略
    fs.writeFileSync(path.join(fixture.rootDir, truncFolder, "fake.zip"), "<html>not a zip</html>");
    fs.symlinkSync(path.join(fixture.rootDir, truncFolder, `${longComic} 第02话 [中国翻訳].zip`), path.join(fixture.rootDir, truncFolder, "link.zip"));

    // 构造需要分页的大漫画目录（超过 512 KiB JSON 元数据）
    const bigComic = "超多章节分页测试漫画";
    const bigDir = path.join(fixture.rootDir, bigComic);
    fs.mkdirSync(bigDir, { recursive: true });
    const totalBigChapters = 1800;
    for (let i = 1; i <= totalBigChapters; i += 1) {
      const name = `${bigComic} 第${String(i).padStart(4, "0")}话 很长的副标题用于拉高单条归档元数据体积 [中国翻訳] [DL版].zip`;
      fs.writeFileSync(path.join(bigDir, name), validZip);
    }

    const host = spawnNativeHost(process.execPath, [HOST_PATH, TEST_ORIGIN], {
      WNACG_HELPER_CONFIG: fixture.configPath
    });
    let cursor = null;
    let pageCount = 0;
    const merged = new Map();
    do {
      const req = cursor
        ? { v: 1, id: `scan-${pageCount}`, cmd: "scanArchives", cursor }
        : { v: 1, id: `scan-${pageCount}`, cmd: "scanArchives", prefixes: [longComic, bigComic, "不存在的漫画"] };
      host.child.stdin.write(encodeFrame(req));
      const { rawBytes, msg } = await host.nextFrame();
      assert.equal(msg.ok, true);
      assert.ok(rawBytes <= SCAN_PAGE_MAX_BYTES, `分页帧 ${rawBytes} 超出 512 KiB`);
      for (const [prefix, archives] of msg.entries) {
        if (!merged.has(prefix)) merged.set(prefix, []);
        merged.get(prefix).push(...archives);
      }
      cursor = msg.nextCursor;
      pageCount += 1;
    } while (cursor);

    assert.ok(pageCount >= 2, `预期触发多页分页，实际仅 ${pageCount} 页`);
    assert.equal(merged.get(longComic).length, 2);
    assert.equal(merged.get(bigComic).length, totalBigChapters);
    assert.deepEqual(merged.get("不存在的漫画"), []);
    assert.equal(merged.get(longComic)[0].source, "library");
    assert.equal(merged.get(longComic)[0].chapter.label, "01话");
    await host.close();
  } finally {
    fixture.cleanup();
  }
});

test("writeZip 覆盖有效写盘、同名不覆盖、坏 ZIP 拒删旧档、路径穿越拒绝、断线清 .part 及无修正替换边界", async () => {
  const fixture = makeTempFixture();
  try {
    const host = spawnNativeHost(process.execPath, [HOST_PATH, TEST_ORIGIN], {
      WNACG_HELPER_CONFIG: fixture.configPath
    });
    const comicName = "测试韩漫";
    const zipBytes = buildValidZip("page01.jpg", "valid-zip-payload-data");

    // 1. 分块写入有效 ZIP 并提交
    const b1 = await host.send({
      v: 1, id: "w1-b", cmd: "writeZip", stage: "begin",
      jobId: "job-valid-1", comicName, title: `${comicName} 第10话 [中国翻訳]`, aid: "10010",
      expectedBytes: zipBytes.length
    });
    assert.equal(b1.ok, true);
    const half = Math.floor(zipBytes.length / 2);
    const c1 = await host.send({
      v: 1, id: "w1-c0", cmd: "writeZip", stage: "chunk",
      jobId: "job-valid-1", seq: 0, data: zipBytes.subarray(0, half).toString("base64")
    });
    assert.equal(c1.ok, true);
    assert.equal(c1.nextSeq, 1);
    const c2 = await host.send({
      v: 1, id: "w1-c1", cmd: "writeZip", stage: "chunk",
      jobId: "job-valid-1", seq: 1, data: zipBytes.subarray(half).toString("base64")
    });
    assert.equal(c2.ok, true);
    assert.equal(c2.bytesWritten, zipBytes.length);
    const done1 = await host.send({
      v: 1, id: "w1-done", cmd: "writeZip", stage: "commit",
      jobId: "job-valid-1", bytesWritten: zipBytes.length
    });
    assert.equal(done1.ok, true);
    assert.equal(done1.relativePath, `${comicName}/${comicName} 第10话 [中国翻訳].zip`);
    const writtenPath1 = path.join(fixture.rootDir, done1.relativePath);
    assert.deepEqual(fs.readFileSync(writtenPath1), zipBytes);

    // 2. 再次写入同名文件，绝不覆盖，自动选 [aid-10011].zip
    await host.send({
      v: 1, id: "w2-b", cmd: "writeZip", stage: "begin",
      jobId: "job-collide-1", comicName, title: `${comicName} 第10话 [中国翻訳]`, aid: "10011"
    });
    await host.send({
      v: 1, id: "w2-c0", cmd: "writeZip", stage: "chunk",
      jobId: "job-collide-1", seq: 0, data: zipBytes.toString("base64")
    });
    const done2 = await host.send({
      v: 1, id: "w2-done", cmd: "writeZip", stage: "commit",
      jobId: "job-collide-1", bytesWritten: zipBytes.length
    });
    assert.equal(done2.ok, true);
    assert.match(done2.fileName, /\[aid-10011\]\.zip$/);
    assert.equal(fs.existsSync(writtenPath1), true);

    // 3. 路径穿越 replacement 被拒绝
    assert.equal(validateTwoSegmentZipPath("../evil/a.zip"), null);
    assert.equal(validateTwoSegmentZipPath("a/b/c.zip"), null);
    assert.equal(validateTwoSegmentZipPath("a/bad\x00.zip"), null);
    const badPathRes = await host.send({
      v: 1, id: "w-bad-path", cmd: "writeZip", stage: "begin",
      jobId: "job-bad-rep", comicName, title: `${comicName} 第10话 [無修正] [中国翻訳]`, aid: "10012",
      replacement: { relativePath: "../outside.zip", size: 100, mtimeMs: Date.now() }
    });
    assert.equal(badPathRes.ok, false);
    assert.equal(badPathRes.code, "INVALID_PATH");

    // 4. 仅 4 字节 PK\x03\x04 坏 ZIP 拒绝发布且保留旧档，同时删除 .part
    const oldStat1 = fs.statSync(writtenPath1);
    const badZip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    await host.send({
      v: 1, id: "w3-b", cmd: "writeZip", stage: "begin",
      jobId: "job-bad-zip", comicName, title: `${comicName} 第10话 [無修正] [中国翻訳]`, aid: "10013",
      replacement: { relativePath: done1.relativePath, size: oldStat1.size, mtimeMs: oldStat1.mtimeMs }
    });
    await host.send({
      v: 1, id: "w3-c0", cmd: "writeZip", stage: "chunk",
      jobId: "job-bad-zip", seq: 0, data: badZip.toString("base64")
    });
    const badCommit = await host.send({
      v: 1, id: "w3-done", cmd: "writeZip", stage: "commit",
      jobId: "job-bad-zip", bytesWritten: badZip.length
    });
    assert.equal(badCommit.ok, false);
    assert.equal(badCommit.code, "INVALID_ZIP");
    assert.equal(fs.existsSync(writtenPath1), true, "坏 ZIP 提交失败后必须保留旧档");
    assert.equal(fs.existsSync(path.join(fixture.rootDir, comicName, ".wnacg-job-bad-zip.part")), false);

    // 5. 有效无修正替换：唯一普通版精确匹配 -> 新版落盘后自动删除旧档
    const uncensoredZip = buildValidZip("001.jpg", "uncensored-edition-content");
    await host.send({
      v: 1, id: "w4-b", cmd: "writeZip", stage: "begin",
      jobId: "job-replace-ok", comicName, title: `${comicName} 第10话 [無修正] [中国翻訳]`, aid: "10014",
      replacement: { relativePath: done1.relativePath, size: oldStat1.size, mtimeMs: oldStat1.mtimeMs }
    });
    await host.send({
      v: 1, id: "w4-c0", cmd: "writeZip", stage: "chunk",
      jobId: "job-replace-ok", seq: 0, data: uncensoredZip.toString("base64")
    });
    const replaced = await host.send({
      v: 1, id: "w4-done", cmd: "writeZip", stage: "commit",
      jobId: "job-replace-ok", bytesWritten: uncensoredZip.length
    });
    assert.equal(replaced.ok, true);
    assert.equal(replaced.replacedFilePath, done1.relativePath);
    assert.equal(replaced.replacementCleanupError, null);
    assert.equal(fs.existsSync(writtenPath1), false, "匹配唯一的普通版旧档应已删除");
    assert.equal(fs.existsSync(path.join(fixture.rootDir, replaced.relativePath)), true);

    // 6. 旧档变动时保守保留旧档并返回 replacementCleanupError
    const oldEp11Path = path.join(fixture.rootDir, comicName, `${comicName} 第11话 [中国翻訳].zip`);
    fs.writeFileSync(oldEp11Path, zipBytes);
    const origEp11Stat = fs.statSync(oldEp11Path);
    await host.send({
      v: 1, id: "w5-b", cmd: "writeZip", stage: "begin",
      jobId: "job-replace-stale", comicName, title: `${comicName} 第11话 [無修正] [中国翻訳]`, aid: "10015",
      replacement: { relativePath: `${comicName}/${comicName} 第11话 [中国翻訳].zip`, size: origEp11Stat.size, mtimeMs: origEp11Stat.mtimeMs }
    });
    await host.send({
      v: 1, id: "w5-c0", cmd: "writeZip", stage: "chunk",
      jobId: "job-replace-stale", seq: 0, data: uncensoredZip.toString("base64")
    });
    // 模拟下载过程中旧档被外部修改（更新 mtime）
    const newerTime = new Date(origEp11Stat.mtimeMs + 5000);
    fs.utimesSync(oldEp11Path, newerTime, newerTime);
    const staleRes = await host.send({
      v: 1, id: "w5-done", cmd: "writeZip", stage: "commit",
      jobId: "job-replace-stale", bytesWritten: uncensoredZip.length
    });
    assert.equal(staleRes.ok, true);
    assert.equal(staleRes.replacedFilePath, null);
    assert.ok(staleRes.replacementCleanupError);
    assert.equal(fs.existsSync(oldEp11Path), true, "旧档变动时必须保留原文件");

    // 7. 断线（stdin EOF）自动清理未提交 .part
    await host.send({
      v: 1, id: "w6-b", cmd: "writeZip", stage: "begin",
      jobId: "job-eof-clean", comicName, title: `${comicName} 第12话 [中国翻訳]`, aid: "10016"
    });
    const partPath = path.join(fixture.rootDir, comicName, ".wnacg-job-eof-clean.part");
    assert.equal(fs.existsSync(partPath), true);
    await host.close();
    assert.equal(fs.existsSync(partPath), false, "进程 EOF 退出后必须清理未提交 .part");
  } finally {
    fixture.cleanup();
  }
});

test("writeZip 支持单进程多 jobId 交错并发、上限 JOB_BUSY、单任务隔离及 EOF 全量回收 .part", async () => {
  const fixture = makeTempFixture();
  try {
    const host = spawnNativeHost(process.execPath, [HOST_PATH, TEST_ORIGIN], {
      WNACG_HELPER_CONFIG: fixture.configPath
    });
    assert.ok(MAX_ACTIVE_JOBS >= 4, `MAX_ACTIVE_JOBS 应 >= 4，实际为 ${MAX_ACTIVE_JOBS}`);

    // 1. 同一连接 3 路并发 writeZip 交错发送 begin / chunk / commit（其中一路省略 jobId 由 Host 生成）
    const jobs = [
      { comicName: "并发韩漫A", title: "并发韩漫A 第01话 [中国翻訳]", aid: "20001", zip: buildValidZip("a01.jpg", "payload-alpha-1111") },
      { comicName: "并发韩漫B", title: "并发韩漫B 第02话 [中国翻訳]", aid: "20002", zip: buildValidZip("b02.jpg", "payload-beta-222222") },
      { comicName: "并发韩漫A", title: "并发韩漫A 第03话 [中国翻訳]", aid: "20003", zip: buildValidZip("a03.jpg", "payload-gamma-33333333") }
    ];
    const b0 = await host.send({
      v: 1, id: "c-b0", cmd: "writeZip", stage: "begin",
      jobId: "job-concurrent-1", comicName: jobs[0].comicName, title: jobs[0].title, aid: jobs[0].aid, expectedBytes: jobs[0].zip.length
    });
    const b1 = await host.send({
      v: 1, id: "c-b1", cmd: "writeZip", stage: "begin",
      jobId: "job-concurrent-2", comicName: jobs[1].comicName, title: jobs[1].title, aid: jobs[1].aid, expectedBytes: jobs[1].zip.length
    });
    const b2 = await host.send({
      v: 1, id: "c-b2", cmd: "writeZip", stage: "begin",
      comicName: jobs[2].comicName, title: jobs[2].title, aid: jobs[2].aid, expectedBytes: jobs[2].zip.length
    });
    assert.equal(b0.ok, true);
    assert.equal(b1.ok, true);
    assert.equal(b2.ok, true);
    assert.ok(b2.jobId && b2.jobId !== b0.jobId && b2.jobId !== b1.jobId);
    const jobIds = [b0.jobId, b1.jobId, b2.jobId];

    // 交错发送第 0 块与第 1 块
    for (let i = 0; i < 3; i += 1) {
      const half = Math.floor(jobs[i].zip.length / 2);
      const res = await host.send({
        v: 1, id: `c-c0-${i}`, cmd: "writeZip", stage: "chunk",
        jobId: jobIds[i], seq: 0, data: jobs[i].zip.subarray(0, half).toString("base64")
      });
      assert.equal(res.ok, true);
      assert.equal(res.nextSeq, 1);
    }
    for (let i = 2; i >= 0; i -= 1) {
      const half = Math.floor(jobs[i].zip.length / 2);
      const res = await host.send({
        v: 1, id: `c-c1-${i}`, cmd: "writeZip", stage: "chunk",
        jobId: jobIds[i], seq: 1, data: jobs[i].zip.subarray(half).toString("base64")
      });
      assert.equal(res.ok, true);
      assert.equal(res.bytesWritten, jobs[i].zip.length);
    }
    // 乱序 commit 全部 3 路
    for (const idx of [1, 2, 0]) {
      const committed = await host.send({
        v: 1, id: `c-done-${idx}`, cmd: "writeZip", stage: "commit",
        jobId: jobIds[idx], bytesWritten: jobs[idx].zip.length
      });
      assert.equal(committed.ok, true);
      const savedPath = path.join(fixture.rootDir, committed.relativePath);
      assert.deepEqual(fs.readFileSync(savedPath), jobs[idx].zip);
      assert.equal(
        fs.existsSync(path.join(fixture.rootDir, jobs[idx].comicName, `.wnacg-${jobIds[idx]}.part`)),
        false
      );
    }

    // 2. 超过 MAX_ACTIVE_JOBS 时返回 JOB_BUSY，且已有任务不受影响
    const slotIds = [];
    for (let i = 0; i < MAX_ACTIVE_JOBS; i += 1) {
      const res = await host.send({
        v: 1, id: `cap-b-${i}`, cmd: "writeZip", stage: "begin",
        jobId: `job-slot-${i}`, comicName: "并发槽位漫画", title: `并发槽位漫画 第${i + 1}话`, aid: String(21000 + i)
      });
      assert.equal(res.ok, true);
      slotIds.push(res.jobId);
    }
    const overflow = await host.send({
      v: 1, id: "cap-overflow", cmd: "writeZip", stage: "begin",
      jobId: "job-slot-overflow", comicName: "并发槽位漫画", title: "并发槽位漫画 第99话", aid: "21099"
    });
    assert.equal(overflow.ok, false);
    assert.equal(overflow.code, "JOB_BUSY");

    // 单任务 abort 只释放对应槽位，兄弟任务不受影响
    const aborted = await host.send({
      v: 1, id: "cap-abort-0", cmd: "writeZip", stage: "abort", jobId: slotIds[0]
    });
    assert.equal(aborted.ok, true);
    assert.equal(fs.existsSync(path.join(fixture.rootDir, "并发槽位漫画", `.wnacg-${slotIds[0]}.part`)), false);
    assert.equal(fs.existsSync(path.join(fixture.rootDir, "并发槽位漫画", `.wnacg-${slotIds[1]}.part`)), true);

    // 释放一个槽位后可立即接入新任务；坏 ZIP 提交失败拒删旧档且不干扰兄弟任务
    const oldZipPath = path.join(fixture.rootDir, "并发韩漫A", "并发韩漫A 第01话 [中国翻訳].zip");
    const oldStat = fs.statSync(oldZipPath);
    const badBegin = await host.send({
      v: 1, id: "iso-bad-b", cmd: "writeZip", stage: "begin",
      jobId: "job-iso-bad", comicName: "并发韩漫A", title: "并发韩漫A 第01话 [無修正] [中国翻訳]", aid: "22001",
      replacement: { relativePath: "并发韩漫A/并发韩漫A 第01话 [中国翻訳].zip", size: oldStat.size, mtimeMs: oldStat.mtimeMs }
    });
    assert.equal(badBegin.ok, true);
    const badZip = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    await host.send({
      v: 1, id: "iso-bad-c", cmd: "writeZip", stage: "chunk",
      jobId: "job-iso-bad", seq: 0, data: badZip.toString("base64")
    });
    const badCommit = await host.send({
      v: 1, id: "iso-bad-commit", cmd: "writeZip", stage: "commit",
      jobId: "job-iso-bad", bytesWritten: badZip.length
    });
    assert.equal(badCommit.ok, false);
    assert.equal(badCommit.code, "INVALID_ZIP");
    assert.equal(fs.existsSync(oldZipPath), true, "坏 ZIP 失败后旧档必须保留");
    assert.equal(fs.existsSync(path.join(fixture.rootDir, "并发韩漫A", ".wnacg-job-iso-bad.part")), false);

    // 兄弟任务 slotIds[1] 仍能正常写入并提交
    const siblingZip = buildValidZip("sib.jpg", "sibling-still-healthy");
    const sibChunk = await host.send({
      v: 1, id: "iso-sib-c", cmd: "writeZip", stage: "chunk",
      jobId: slotIds[1], seq: 0, data: siblingZip.toString("base64")
    });
    assert.equal(sibChunk.ok, true);
    const sibCommit = await host.send({
      v: 1, id: "iso-sib-done", cmd: "writeZip", stage: "commit",
      jobId: slotIds[1], bytesWritten: siblingZip.length
    });
    assert.equal(sibCommit.ok, true);
    assert.deepEqual(fs.readFileSync(path.join(fixture.rootDir, sibCommit.relativePath)), siblingZip);

    // 3. 剩余未提交的多路任务（slotIds[2..]）在 stdin EOF 时全量回收 .part
    const remainingParts = slotIds.slice(2).map((id) => path.join(fixture.rootDir, "并发槽位漫画", `.wnacg-${id}.part`));
    for (const partPath of remainingParts) {
      assert.equal(fs.existsSync(partPath), true);
    }
    await host.close();
    for (const partPath of remainingParts) {
      assert.equal(fs.existsSync(partPath), false, `stdin EOF 后未清理残留临时文件：${partPath}`);
    }
  } finally {
    fixture.cleanup();
  }
});

test("install.sh 与 uninstall.sh 在隔离 HOME 下正确部署、lockf 互斥并安全卸载", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "wnacg-home-test-"));
  const comicDir = path.join(fakeHome, "my-comics");
  fs.mkdirSync(comicDir, { recursive: true });
  const keepFile = path.join(comicDir, "keep.zip");
  fs.writeFileSync(keepFile, buildValidZip());

  try {
    // 非法扩展 ID 必须失败
    assert.throws(() => {
      execFileSync("/bin/sh", [INSTALL_SH, "--extension-id", "INVALID-ID", "--dir", comicDir], {
        env: { ...process.env, HOME: fakeHome },
        stdio: "pipe"
      });
    });

    // 正常安装
    execFileSync("/bin/sh", [INSTALL_SH, "--extension-id", TEST_EXT_ID, "--dir", comicDir], {
      env: { ...process.env, HOME: fakeHome },
      stdio: "pipe"
    });

    const configPath = path.join(fakeHome, ".config", "wnacg-helper", "config.json");
    const wrapperPath = path.join(fakeHome, ".local", "share", "wnacg-helper", "run-host.sh");
    const manifestPath = path.join(fakeHome, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts", "com.torch132.wnacg_helper.json");

    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(wrapperPath).mode & 0o777, 0o700);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.name, "com.torch132.wnacg_helper");
    assert.equal(manifest.path, wrapperPath);
    assert.deepEqual(manifest.allowed_origins, [TEST_ORIGIN]);

    // 模拟 Chrome 极简 PATH 启动包装脚本并完成 ping + 验证 lockf 单实例互斥
    const minimalEnv = { HOME: fakeHome, PATH: "/usr/bin:/bin" };
    const first = spawnNativeHost(wrapperPath, [TEST_ORIGIN], minimalEnv);
    const pingRes = await first.send({ v: 1, id: "inst-1", cmd: "ping" });
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.mounted, true);
    assert.equal(pingRes.libraryDir, comicDir);

    // 第二个并发实例必须立即被 lockf 拒绝退出
    const second = spawn(wrapperPath, [TEST_ORIGIN], { env: minimalEnv, stdio: ["pipe", "pipe", "pipe"] });
    const secondExit = await new Promise((resolve) => second.on("exit", (code) => resolve(code)));
    assert.notEqual(secondExit, 0, "并发第二个 Native Host 实例应被 lockf 拒绝");
    await first.close();

    // 不传 --dir 重复安装，应保留用户已有目录配置
    execFileSync("/bin/sh", [INSTALL_SH, "--extension-id", TEST_EXT_ID], {
      env: { ...process.env, HOME: fakeHome },
      stdio: "pipe"
    });
    const configAfter = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(configAfter.libraryDir, comicDir);

    // 卸载仅删除托管文件，绝不触碰漫画目录
    execFileSync("/bin/sh", [UNINSTALL_SH], {
      env: { ...process.env, HOME: fakeHome },
      stdio: "pipe"
    });
    assert.equal(fs.existsSync(manifestPath), false);
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(fs.existsSync(wrapperPath), false);
    assert.equal(fs.existsSync(keepFile), true, "卸载绝不能触碰漫画目录中的任何文件");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
