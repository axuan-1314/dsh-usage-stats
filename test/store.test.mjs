// dsh-usage-stats — 落盘层用例（SPEC §3/§8）。
// 每条测试独享 mkdtemp 临时目录（禁并行共享目录）；t.after 兜底 rm -rf，
// 异常路径也会执行，等价 finally 清理且不会漏。
import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, monthOf } from "../lib/store.js";

// 静音 logger；日志纪律由捕获型 logger 的用例专门断言，其余用例不关心日志
const silent = { info() {}, warn() {}, error() {} };

function captureLog() {
  const calls = { info: [], warn: [], error: [] };
  const push = (level) => (message) => calls[level].push(String(message));
  return { calls, info: push("info"), warn: push("warn"), error: push("error") };
}

function makeRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-usage-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** SPEC §3 record 形状（字段全名，不压缩）的最小合法样本。 */
function record(time, overrides = {}) {
  return {
    time,
    sessionId: "sid-1",
    provider: "deepseek",
    model: "deepseek-chat",
    turn: 3,
    step: 1,
    kind: "add",
    usage: { uncachedInputTokens: 123, outputTokens: 456, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ...overrides,
  };
}

test("store: monthOf 取本地时区月份，非法时间戳抛错", { timeout: 5000 }, () => {
  // 一律用本地分量构造 Date，断言与机器时区无关
  assert.equal(monthOf(new Date(2026, 0, 31, 23, 59).getTime()), "2026-01");
  assert.equal(monthOf(new Date(2026, 1, 1, 0, 0).getTime()), "2026-02");
  assert.equal(monthOf(new Date(2026, 9, 3, 12, 0).getTime()), "2026-10");
  assert.throws(() => monthOf(Number.NaN), /monthOf/);
});

test("store: append 两条不同月 → 两个文件各一行；readAllRecords 按月序+行序还原", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const store = createStore({ storageRoot: dir, log: silent });
  const r1 = record(new Date(2026, 8, 15, 12, 0).getTime()); // 本地 9 月
  const r2 = record(new Date(2026, 9, 1, 8, 30).getTime(), {
    kind: "replace",
    usage: { uncachedInputTokens: -20, outputTokens: -5, cacheReadTokens: 0, cacheWriteTokens: 0 }, // replace 负增量合法
  });
  store.append(r1);
  store.append(r2);

  const files = readdirSync(dir).filter((name) => name.startsWith("records-")).sort();
  assert.deepEqual(files, ["records-2026-09.jsonl", "records-2026-10.jsonl"]);
  assert.equal(readFileSync(join(dir, files[0]), "utf8").trimEnd().split("\n").length, 1);
  assert.equal(readFileSync(join(dir, files[1]), "utf8").trimEnd().split("\n").length, 1);
  assert.deepEqual(store.readAllRecords(), [r1, r2]); // 月文件序在前、行序在后
});

test("store: 坏行与非对象行跳过并 warn，好行照常还原", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const log = captureLog();
  const store = createStore({ storageRoot: dir, log });
  const r1 = record(new Date(2026, 9, 2, 10, 0).getTime());
  store.append(r1);
  // 手工塞入坏行：半截写崩溃的 JSON 残迹 + 合法 JSON 但不是记录对象
  appendFileSync(join(dir, "records-2026-10.jsonl"), "not json\nnull\n", "utf8");

  assert.deepEqual(store.readAllRecords(), [r1]);
  assert.equal(log.calls.warn.length, 2);
  assert.match(log.calls.warn[0], /跳过/);
  assert.match(log.calls.warn[1], /跳过/);
});

test("store: 锁互斥——持有中再 acquire 抛错，close 后可重获", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const a = createStore({ storageRoot: dir, log: silent });
  const b = createStore({ storageRoot: dir, log: silent });
  a.acquireLock();
  assert.throws(() => b.acquireLock(), /锁/);
  a.close();
  b.acquireLock();
  b.close();
});

test("store: 陈旧锁（utimesSync 拨旧 mtime ≥5min）接管成功；锁内容含 pid", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const lockPath = join(dir, "lock");
  const a = createStore({ storageRoot: dir, log: silent });
  a.acquireLock();
  assert.match(readFileSync(lockPath, "utf8"), new RegExp(`"pid":${process.pid}`));

  const stale = new Date(Date.now() - 6 * 60 * 1000);
  utimesSync(lockPath, stale, stale);
  const b = createStore({ storageRoot: dir, log: silent });
  b.acquireLock(); // 接管不抛
  assert.match(readFileSync(lockPath, "utf8"), new RegExp(`"pid":${process.pid}`));
  // 此处不得再 a.close()：锁文件已归 b，a 再删会误伤接管者
  b.close();
  assert.equal(existsSync(lockPath), false);
});

test("store: LOCK_LOST 后复位持有状态——他人新鲜锁下 acquire 抛错且不删他人锁，删除后可重获", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const lockPath = join(dir, "lock");
  const a = createStore({ storageRoot: dir, log: silent });
  a.acquireLock();
  const otherPayload = JSON.stringify({ pid: 888888, token: "other", at: Date.now() });
  writeFileSync(lockPath, otherPayload);
  assert.throws(() => a.touchLock(), (error) => error?.code === "LOCK_LOST");
  // 他人锁仍新鲜：必须完整走竞争流程并抛错（lockHeld 未复位会直接 return 假接管）
  assert.throws(() => a.acquireLock(), /锁/);
  assert.equal(readFileSync(lockPath, "utf8"), otherPayload, "acquire 失败不得改动他人锁文件");
  a.close();
  assert.equal(existsSync(lockPath), true, "close 不删他人锁");
  assert.equal(readFileSync(lockPath, "utf8"), otherPayload, "close 不改动他人锁文件");

  // 他人锁释放后：重新 O_EXCL 拿到锁，payload 含 pid 与实例 token
  rmSync(lockPath);
  a.acquireLock();
  const payload = JSON.parse(readFileSync(lockPath, "utf8"));
  assert.equal(payload.pid, process.pid);
  assert.equal(typeof payload.token, "string");
  assert.ok(payload.token.length > 0 && payload.token !== "other", "重建的锁写入本实例 token");
  assert.equal(typeof payload.at, "number");
  // touchLock 正常续期：拨旧后 touch 把 mtime 拨回当前
  const stale = new Date(Date.now() - 60 * 1000);
  utimesSync(lockPath, stale, stale);
  a.touchLock();
  assert.ok(statSync(lockPath).mtimeMs > stale.getTime() + 30 * 1000, "touchLock 续期生效");
  a.close();
  assert.equal(existsSync(lockPath), false, "token 匹配时 close 删除锁");
});

test("store: 锁文件丢失（ENOENT）时 touchLock 抛 LOCK_LOST 并复位，acquireLock 重新 O_EXCL 获锁", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const lockPath = join(dir, "lock");
  const a = createStore({ storageRoot: dir, log: silent });
  a.acquireLock();
  const first = JSON.parse(readFileSync(lockPath, "utf8"));

  rmSync(lockPath);
  assert.throws(() => a.touchLock(), (error) => error?.code === "LOCK_LOST");
  // 持有状态已复位：重新走 O_EXCL 拿锁，而不是被误当已持有直接返回（锁文件仍不存在）
  a.acquireLock();
  assert.equal(existsSync(lockPath), true);
  const payload = JSON.parse(readFileSync(lockPath, "utf8"));
  assert.equal(payload.pid, process.pid);
  assert.equal(payload.token, first.token, "重建锁写入本实例 token");
  assert.equal(typeof payload.at, "number");

  // 重新获锁后 touchLock 正常续期
  const stale = new Date(Date.now() - 60 * 1000);
  utimesSync(lockPath, stale, stale);
  a.touchLock();
  assert.ok(statSync(lockPath).mtimeMs > stale.getTime() + 30 * 1000, "touchLock 续期生效");
  a.close();
  assert.equal(existsSync(lockPath), false, "token 匹配时 close 删除锁");
});

test("store: 锁文件为空/损坏 JSON 时 touchLock 抛 LOCK_LOST 并复位，他人新鲜锁下 acquire 抛错、删除后可重获", { timeout: 5000 }, (t) => {
  for (const bad of ["", "{bad"]) {
    const dir = makeRoot(t);
    const lockPath = join(dir, "lock");
    const a = createStore({ storageRoot: dir, log: silent });
    a.acquireLock();
    writeFileSync(lockPath, bad);
    assert.throws(
      () => a.touchLock(),
      (error) => error?.code === "LOCK_LOST",
      `锁内容 ${JSON.stringify(bad)}：读取/解析失败按锁丢失抛出 LOCK_LOST`,
    );
    // 持有状态已复位：换成他人新鲜有效锁后 acquire 必须完整走竞争并抛错（残留 lockHeld 会直接 return 假接管）
    const otherPayload = JSON.stringify({ pid: 999999, token: "other", at: Date.now() });
    writeFileSync(lockPath, otherPayload);
    assert.throws(() => a.acquireLock(), /锁/, "他人新鲜锁下 acquire 必须抛错");
    assert.equal(readFileSync(lockPath, "utf8"), otherPayload, "acquire 失败不得改动他人锁文件");
    a.close();
    assert.equal(existsSync(lockPath), true, "close 不删他人锁");
    assert.equal(readFileSync(lockPath, "utf8"), otherPayload, "close 不改动他人锁文件");
    // 他人锁释放后：重新 O_EXCL 拿到锁并写入本实例 token
    rmSync(lockPath);
    a.acquireLock();
    const payload = JSON.parse(readFileSync(lockPath, "utf8"));
    assert.equal(payload.pid, process.pid);
    assert.notEqual(payload.token, "other", "重建的锁写入本实例 token");
    a.close();
    assert.equal(existsSync(lockPath), false, "本实例的锁正常释放");
  }
});

test("store: 陈旧他人锁（mtime ≥5min）由 acquireLock rm 后重建接管", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const lockPath = join(dir, "lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 888888, token: "other", at: Date.now() }));
  const stale = new Date(Date.now() - 6 * 60 * 1000);
  utimesSync(lockPath, stale, stale);
  const a = createStore({ storageRoot: dir, log: silent });
  a.acquireLock();
  const payload = JSON.parse(readFileSync(lockPath, "utf8"));
  assert.equal(payload.pid, process.pid);
  assert.notEqual(payload.token, "other", "陈旧接管写入本实例 token");
  a.close();
  assert.equal(existsSync(lockPath), false);
});

test("store: 同进程同 pid 的两个 store——token 不同即非本实例锁，touchLock 抛 LOCK_LOST，close 不删", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const lockPath = join(dir, "lock");
  const a = createStore({ storageRoot: dir, log: silent });
  const b = createStore({ storageRoot: dir, log: silent });
  a.acquireLock();
  const stale = new Date(Date.now() - 6 * 60 * 1000);
  utimesSync(lockPath, stale, stale);
  b.acquireLock(); // 同 pid 的另一实例陈旧接管
  const bPayload = readFileSync(lockPath, "utf8");
  assert.throws(() => a.touchLock(), (error) => error?.code === "LOCK_LOST");
  a.close();
  assert.equal(existsSync(lockPath), true, "a 不删 b 的锁");
  assert.equal(readFileSync(lockPath, "utf8"), bPayload, "b 的锁 payload 原样保留");
  b.close();
  assert.equal(existsSync(lockPath), false);
});

test("store: writeDaily 原子写读回一致；listDailyDates 排序且过滤 tmp；坏缓存按 null 降级", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const log = captureLog();
  const store = createStore({ storageRoot: dir, log });

  assert.equal(store.readDaily("2026-10-03"), null); // 无缓存
  assert.equal(log.calls.warn.length, 0); // 文件不存在是常态，不算读失败

  const daily = { version: 1, date: "2026-10-03", byModel: {}, byHour: new Array(24).fill(0), sessions: {} };
  store.writeDaily("2026-10-03", daily);
  assert.deepEqual(store.readDaily("2026-10-03"), daily);
  store.writeDaily("2026-10-02", { version: 1, date: "2026-10-02" });
  assert.deepEqual(store.listDailyDates(), ["2026-10-02", "2026-10-03"]);

  store.writeDaily("2026-10-03", { version: 1, date: "2026-10-03", byModel: { "deepseek/deepseek-chat": { samples: 1 } } });
  assert.deepEqual(store.readDaily("2026-10-03").byModel, { "deepseek/deepseek-chat": { samples: 1 } }); // 覆盖写生效

  mkdirSync(join(dir, "daily"), { recursive: true });
  writeFileSync(join(dir, "daily", "2026-09-01.json.999.tmp"), "{}"); // 崩溃残留 tmp 不得进列表
  assert.deepEqual(store.listDailyDates(), ["2026-10-02", "2026-10-03"]);

  writeFileSync(join(dir, "daily", "2026-10-01.json"), "{oops");
  assert.equal(store.readDaily("2026-10-01"), null); // 坏缓存按无缓存降级
  assert.equal(log.calls.warn.length, 1); // 但必须留痕
});

test("store: 回填游标读写", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  const store = createStore({ storageRoot: dir, log: silent });
  assert.deepEqual(store.readAllRecords(), []); // 无记录读=空数组，不炸
  assert.equal(store.readBackfillMarker(), null);

  store.append(record(new Date(2026, 9, 3, 9, 0).getTime()));
  // v2 形状：read 给缺省 watermarks 补空对象；round-trip 保留 done 与 watermarks
  store.writeBackfillMarker({ done: ["sid-1"] });
  assert.deepEqual(store.readBackfillMarker(), { done: ["sid-1"], watermarks: {} });
  store.writeBackfillMarker({ done: ["sid-1", "sid-2"], watermarks: { "sid-2": 41 }, updatedAt: 7 });
  assert.deepEqual(store.readBackfillMarker(), { done: ["sid-1", "sid-2"], watermarks: { "sid-2": 41 }, updatedAt: 7 });
});

test("store: 写失败纪律——首条 warn 丢弃，连续第 10 条升 error，之后不再升级", { timeout: 5000 }, (t) => {
  const dir = makeRoot(t);
  // storageRoot 落在普通文件之下：mkdir 必失败，构造稳定的写失败路径
  const blocker = join(dir, "not-a-dir");
  writeFileSync(blocker, "x");
  const log = captureLog();
  const store = createStore({ storageRoot: join(blocker, "usage"), log });

  for (let i = 0; i < 9; i += 1) store.append(record(new Date(2020, 0, 1).getTime()));
  assert.equal(log.calls.warn.length, 1); // 只有首条 warn，不刷屏
  assert.equal(log.calls.error.length, 0);

  store.append(record(new Date(2020, 0, 1).getTime())); // 第 10 条
  assert.equal(log.calls.error.length, 1); // 连续满 10 升 error
  assert.equal(log.calls.warn.length, 1);

  store.append(record(new Date(2020, 0, 1).getTime())); // 第 11 条：仍失败但不重复升级
  assert.equal(log.calls.error.length, 1);
  assert.equal(log.calls.warn.length, 1);
});
