import assert from "node:assert/strict";
import { test } from "node:test";
import { findLocalArchive, findUncensoredReplacement, scanLocalArchiveIndex } from "../file-system.js";
import {
  DIR_SUMMARY_KEY, SESSION_INDEX_KEY, invalidateSessionArchive, readSessionArchive,
  restoreArchiveIndex, saveSessionArchive, serializeArchiveIndex
} from "../session-scan.js";

function mockStorage(data = {}) {
  return {
    data,
    async get() { return structuredClone(data); },
    async set(patch) { Object.assign(data, structuredClone(patch)); },
    async remove(key) { delete data[key]; }
  };
}

test("真实 ZIP 索引 JSON 往返保留标题、aid、唯一话数与洗版查重语义，并检查覆盖和目录修订", async () => {
  const bytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1]);
  const names = ["索引漫画 1話.zip", "wnacg-202.zip", "索引漫画 第3話.zip"];
  const root = {
    async getDirectoryHandle(comic) {
      if (comic !== "索引漫画") throw Object.assign(new Error("缺目录"), { name: "NotFoundError" });
      return { async *values() {
        for (const name of names) {
          yield { kind: "file", name, async getFile() { return new File([bytes], name, { lastModified: 17 }); } };
        }
      } };
    }
  };
  const input = await scanLocalArchiveIndex(root, ["索引漫画", "空目录"]);
  const snapshot = JSON.parse(JSON.stringify(serializeArchiveIndex(input, { libraryName: "漫画库", directoryRevision: "d1" })));
  const restored = restoreArchiveIndex(snapshot, "d1", [{ prefix: "空目录", enabled: true }]);
  assert.deepEqual(restored, input);
  assert.equal(snapshot.archiveCount, 3);
  for (const [title, aid, matchKind] of [["索引漫画 1話", "999", "title"], ["索引漫画 2話", "202", "aid"], ["索引漫画 3話", "203", "chapter"]]) {
    assert.equal(findLocalArchive(restored, "索引漫画", title, aid)?.matchKind, matchKind);
  }
  assert.equal(findUncensoredReplacement(restored, "索引漫画", "索引漫画 1話 [無修正]")?.relativePath, "索引漫画/索引漫画 1話.zip");
  assert.equal(restoreArchiveIndex(snapshot, "d2"), null);
  assert.equal(restoreArchiveIndex(snapshot, "d1", [{ prefix: "新关注", enabled: true }]), null);
});

test("目录改动使旧索引无法重新发布，超出配额时完整清除索引并报告", async () => {
  const session = mockStorage();
  const local = mockStorage();
  globalThis.chrome = { storage: { local, session } };
  const meta = { libraryName: "漫画库", directoryRevision: "initial" };
  const initial = serializeArchiveIndex(new Map([["漫画", []]]), meta);
  assert.equal(await saveSessionArchive(initial), true);
  assert.equal(local.data[DIR_SUMMARY_KEY].sessionIndexReady, true);
  await invalidateSessionArchive("已更换目录");
  assert.equal(await saveSessionArchive(initial), false);
  assert.equal((await readSessionArchive()).snapshot, undefined);
  const { directoryRevision } = await readSessionArchive();
  const oversized = serializeArchiveIndex(new Map([["漫画", [{ fileName: "a".repeat(10 * 1024 * 1024) }]]]), {
    ...meta, directoryRevision
  });
  await assert.rejects(saveSessionArchive(oversized), /10 MB/);
  assert.equal(session.data[SESSION_INDEX_KEY], undefined);
  assert.equal(local.data[DIR_SUMMARY_KEY].sessionIndexReady, false);
  assert.match(local.data[DIR_SUMMARY_KEY].sessionIndexError, /10 MB/);
});
