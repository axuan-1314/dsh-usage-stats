// 回归测试：
//   ①live 采集过的会话经「重启 → 懒触发回填」不再整文件重折双计（水位法）
//   ②marker v1（无 watermarks）读兼容
//   ③close 的锁归属校验：他人锁不删
// 全部走 mock ctx 驱动真实 apply()，不改任何生产代码路径。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, utimesSync, readdirSync, renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { apply } from "../lib/index.js";
import { rebuildDaily } from "../lib/aggregate.js";

function test31(name, fn) {
  return test(name, { timeout: 10000 }, fn);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** mock logger：纯空实现（历史上的环境变量调试门控已移除，测试不再有任何日志旁路）。 */
const mockLogger = { info() {}, warn() {}, error() {} };

/** mock 宿主上下文：记录订阅/路由/生命周期，够 index.js apply 跑通采集→回填→清理全链。
 *  routes 捕获注册项，供测试直调 handler（懒触发回填需要经 GET 路由）。 */
function makeMockCtx() {
  const routes = [];
  const handlers = {};
  const disposers = [];
  return {
    routes,
    handlers,
    disposers,
    on: (type, fn) => { handlers[type] = fn; },
    inject: (_deps, fn) => {
      fn({
        webServer: { register: (route) => { routes.push(route); return () => {}; } },
        effect: (setup) => {
          const dispose = setup();
          if (typeof dispose === "function") disposers.push(dispose);
          return dispose;
        },
      });
    },
    effect: (setup) => {
      const dispose = setup();
      if (typeof dispose === "function") disposers.push(dispose);
      return dispose;
    },
    logger: mockLogger,
  };
}

function msgEvent(sid, seq, turn, input, time) {
  return {
    type: "assistant/message",
    seq,
    time,
    data: { turn, step: 1, message: { source: { kind: "model", provider: "prov", model: "m1" } }, usage: { inputTokens: input, outputTokens: 10, totalTokens: input + 10 } },
  };
}

/** 造一个会话文件（多帧 zstd 拼接的真实形态由 decompressSessionFile 兼容单帧）。 */
function writeSessionFile(sessionsRoot, ws, sid, events) {
  const dir = join(sessionsRoot, ws, sid);
  mkdirSync(dir, { recursive: true });
  const lines = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(join(dir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(lines, "utf8")));
}

/** 向既有会话文件追加事件（新 zstd 帧，模拟内核追加块写入形态）。 */
function appendSessionEvents(sessionsRoot, ws, sid, events) {
  const file = join(sessionsRoot, ws, sid, "session.v4.jsonl.zstd");
  const lines = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, Buffer.concat([readFileSync(file), zstdCompressSync(Buffer.from(lines, "utf8"))]));
}

function recordsOf(storageRoot) {
  const out = [];
  for (const name of ["records-2026-01.jsonl", "records-2026-02.jsonl"]) {
    const p = join(storageRoot, name);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

/** 全量流水（任意月份）：文件名序 + 行序——与 store.readAllRecords 同语义，测试侧独立实现。 */
function recordsAll(storageRoot) {
  const out = [];
  for (const name of readdirSync(storageRoot).sort()) {
    if (!/^records-\d{4}-\d{2}\.jsonl$/.test(name)) continue;
    for (const line of readFileSync(join(storageRoot, name), "utf8").split("\n")) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

/** 捕获路由的 mock ctx：与 makeMockCtx 同一实现（routes 供直调 handler 伪造 req/res）。 */
function makeRouteCaptureCtx() {
  return makeMockCtx();
}

/** 直调 exact 路由 handler（req/res 伪造同款），收 {status, body}。 */
function callRoute(route, method, url) {
  return new Promise((resolve) => {
    let status = 0;
    route.handler(
      { method, url, socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1" } },
      {
        writeHead: (s) => { status = s; },
        end: (b) => { resolve({ status, body: b }); },
      },
    );
  });
}

/** 计数型读盘探针：临时包裹 fs.readFileSync（经 syncBuiltinESMExports 把改动同步到 ESM 命名导入
 *  绑定——node:fs 的命名导入默认是快照，不 sync 则生产代码看不到包裹），统计路径命中 predicate
 *  的读文件调用；窗口内只跑被测路由/回填，结束（含抛错）立即还原。用于断言「缓存命中不再读盘」，
 *  不改任何公共接口。test 文件内用例串行执行，包裹期有限且无并发其它用例。 */
async function countReadFileCalls(predicate, fn) {
  const original = fs.readFileSync;
  const matched = [];
  fs.readFileSync = function wrappedReadFileSync(...args) {
    const target = args[0];
    if (typeof target === "string" && predicate(target)) matched.push(target);
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  try {
    const value = await fn();
    return { matched, value };
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
}

/** 计数型 marker 落盘探针：包裹 fs.renameSync（atomicWriteJson 的 tmp→正本一步），统计目标为
 *  backfill-marker.json 的落盘次数；窗口内只跑被测回填/卸载，结束（含抛错）立即还原。 */
async function countMarkerWrites(fn) {
  const original = fs.renameSync;
  let count = 0;
  fs.renameSync = function wrappedRenameSync(from, to) {
    if (typeof to === "string" && to.endsWith("backfill-marker.json")) count += 1;
    return original.apply(this, arguments);
  };
  syncBuiltinESMExports();
  try {
    const value = await fn();
    return { count, value };
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
}

const BACKFILL_URL = "/api/dsh-usage-stats/backfill";
const STATUS_URL = "/api/dsh-usage-stats/backfill/status";
const SUMMARY_URL = "/api/dsh-usage-stats/summary";
const HEATMAP_URL = "/api/dsh-usage-stats/heatmap";
const TREND_URL = "/api/dsh-usage-stats/trend";

/** 轮询 status 到 running=false，返回终态 status 对象。 */
async function waitBackfillIdle(ctx) {
  const statusRoute = ctx.routes.find((r) => r.path === STATUS_URL);
  assert.ok(statusRoute, "status 路由已注册");
  for (let i = 0; i < 200; i += 1) {
    const status = JSON.parse((await callRoute(statusRoute, "GET", STATUS_URL)).body);
    if (status.running === false) return status;
    await sleep(10);
  }
  throw new Error("等待回填完成超时（status.running 持续为 true）");
}

/** 模拟打开统计页：首个 GET（summary）懒触发回填，并等它跑完返回终态 status。 */
async function kickAutoBackfill(ctx) {
  const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
  assert.ok(summaryRoute, "summary 路由已注册");
  const res = await callRoute(summaryRoute, "GET", SUMMARY_URL);
  assert.equal(res.status, 200, "触发懒回填的 GET summary 正常返回");
  return waitBackfillIdle(ctx);
}

/** 毫秒 → 本地 "YYYY-MM-DD"（与 aggregate.isoOf 同口径，测试侧独立实现）。 */
function isoLocal(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const T0 = new Date(2026, 0, 15, 10, 0, 0).getTime(); // 2026-01-15 本地

test31("live 采集 → 重启 → auto-backfill 不双计（水位法）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-live-1";
    // 先放 3 条历史事件：首次打开统计页懒触发回填全量折
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 1000),
      msgEvent(sid, 3, 3, 300, T0 + 2000),
    ]);

    // —— 第一个实例：装载 → 首个统计 GET 懒触发回填（折 3 条）→ live 再采 1 条（seq 4）——
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    let records = recordsOf(storageRoot);
    assert.equal(records.length, 3, "首轮回填 3 条");
    const liveHandler = ctx1.handlers["session/event"];
    ctx1.handlers["session/event"]({ id: sid }, msgEvent(sid, 4, 4, 400, T0 + 3000));
    records = recordsOf(storageRoot);
    assert.equal(records.length, 4, "live 增量第 4 条");
    // 模拟优雅重启：生命周期清理（内部会强制 flush 脏水位/日档）
    for (const dispose of ctx1.disposers) await dispose();

    // —— 第二个实例：装载后首个统计 GET 懒触发回填。修复前：会话 B 不在 done → 整文件重折 → 7 条 ——
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    records = recordsOf(storageRoot);
    assert.equal(records.length, 4, `重启后回填只补水位后增量，仍 4 条（双计则会是 7）`);
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 100 + 200 + 300 + 400, "四桶求和 == 官方 totals 口径，无双计");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("live 续采的已回填会话重启后，尾部增量补齐且不双计（水位优先于 done）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it2-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-live-2";
    // 真实时序：装载后首次统计 GET 触发回填，文件只有 2 条 → 全量折+done → live 续采这 2 条 →
    // 用户继续对话，文件追加 3 条 → 重启 → 回填应按水位只补 3..5
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 1000),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1); // 懒触发回填：折 2 条，done+水位=2
    let records = recordsOf(storageRoot);
    assert.equal(records.length, 2, "首轮回填 2 条");
    // 用户继续对话：live 见新事件（seq3）同时文件尾部追加 3 条（live 期由 fold 终态续算，水位随事件推进）
    appendSessionEvents(sessionsRoot, ws, sid, [
      msgEvent(sid, 3, 3, 300, T0 + 2000),
      msgEvent(sid, 4, 4, 400, T0 + 3000),
      msgEvent(sid, 5, 5, 500, T0 + 4000),
    ]);
    ctx1.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 300, T0 + 2000));
    ctx1.handlers["session/event"]({ id: sid }, msgEvent(sid, 4, 4, 400, T0 + 3000));
    records = recordsOf(storageRoot);
    assert.equal(records.length, 4, "live 续采 seq3/4（终态续算，turn3/4 新键 add）");
    for (const dispose of ctx1.disposers) await dispose(); // 重启（清理强制落盘水位=4）
    // —— 新实例：水位=4，文件末尾=5 → 只补 seq5；随后 live 继续新轮次 seq6 ——
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    records = recordsOf(storageRoot);
    assert.equal(records.length, 5, `回填按水位只补 seq5，共 5 条（done 优先则会永远丢 5）`);
    ctx2.handlers["session/event"]({ id: sid }, msgEvent(sid, 6, 6, 600, T0 + 5000));
    records = recordsOf(storageRoot);
    assert.equal(records.length, 6, "重启后 live 新轮次正常记账");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 100 + 200 + 300 + 400 + 500 + 600, "无双计无丢失");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("marker v1（无 watermarks）读兼容：旧文件升级后回填走 done 跳过", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it3-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    mkdirSync(storageRoot, { recursive: true });
    const sid = "sess-old";
    writeFileSync(join(storageRoot, "backfill-marker.json"), JSON.stringify({ done: [sid], updatedAt: 1 }));
    writeSessionFile(sessionsRoot, "--ws--", sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
    ]);
    // 另一个未 done 的新会话：触发 marker 实际落盘（无变更不写盘）
    const sid2 = "sess-new";
    writeSessionFile(sessionsRoot, "--ws--", sid2, [
      { type: "session", version: 4, id: "y", createdAt: T0 },
      msgEvent(sid2, 1, 1, 700, T0),
    ]);
    const ctx = makeMockCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx);
    const records = recordsOf(storageRoot);
    assert.equal(records.length, 1, "done 会话不重折，只有新会话的 1 条");
    assert.equal(records[0].sessionId, sid2);
    const marker = JSON.parse(readFileSync(join(storageRoot, "backfill-marker.json"), "utf8"));
    assert.equal(marker.done.includes(sid), true, "v1 done 保留");
    assert.equal(marker.done.includes(sid2), true, "新会话入 done");
    assert.equal(Number(marker.watermarks[sid]), 1, "v1 done 会话经 bootstrap 建基线水位（marker v4：watermarks 语义=bootstrap 基线）");
    assert.equal(records[0].seq, 1, "新会话的记账水位由 records 推导（record 带 seq 字段），不再写进 marker.watermarks");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("替换窗跨进程边界——回填 fold 全文件重放，槽基线不丢", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it5-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-replace";
    const sameKey = (seq, input) => msgEvent(sid, seq, 1, input, T0 + seq * 10);
    // 时序：live 见 seq1（input 50，记账 add:50，水位=1）→ 同键替换样本 seq2（input 300）落入文件 → 进程死
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      sameKey(1, 50),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    ctx1.handlers["session/event"]({ id: sid }, sameKey(1, 50));
    appendSessionEvents(sessionsRoot, ws, sid, [sameKey(2, 300)]); // 死窗内落盘的替换样本
    // 不 dispose（模拟 SIGKILL）；锁拨旧让新实例直接接管
    const { utimesSync } = await import("node:fs");
    const lockPath = join(storageRoot, "lock");
    const old = new Date(Date.now() - 6 * 60 * 1000);
    utimesSync(lockPath, old, old);

    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    const records = recordsOf(storageRoot);
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 300, `增量流求和 == 官方 totals 300（基线丢失则 50+300=350）`);
    const replaceRow = records.find((r) => r.kind === "replace");
    assert.ok(replaceRow, "补的应是 replace 差值 250");
    assert.equal(replaceRow.usage.uncachedInputTokens, 250);
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("SIGKILL 后从 records 推导水位——重启回填不双计（架构解适配）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it6-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-kill";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    const markerPath = join(storageRoot, "backfill-marker.json");
    const markerAfterBackfill = readFileSync(markerPath, "utf8"); // 首轮回填后的盘上快照
    // live 采一条文件外新增（真实时序：先 append 文件再发事件）
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 3, 3, 300, T0 + 20)]);
    ctx1.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 300, T0 + 20));
    assert.equal(recordsOf(storageRoot).length, 3, "live 采 3 条");
    // live 完全不写 marker——record 已 appendFileSync 同步落盘，水位由 records 推导
    assert.equal(readFileSync(markerPath, "utf8"), markerAfterBackfill, "live 落 record 后盘上 marker 字节不变");
    // 不 dispose（SIGKILL）：盘上 marker 的水位没跟上 live 进度也无妨——records 每条同步落盘，
    // 重启从 records 推导水位=3；锁拨旧即接管
    const { utimesSync } = await import("node:fs");
    const lockPath = join(storageRoot, "lock");
    const old = new Date(Date.now() - 6 * 60 * 1000);
    utimesSync(lockPath, old, old);

    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    const records = recordsOf(storageRoot);
    assert.equal(records.length, 3, "重启回填从 records 推导水位，不重折不双计（崩溃窗零丢失）");
    assert.equal(records.filter((r) => r.seq === 3).length, 1, "推导水位=records 按 sid 聚合 max(seq)：崩溃前最后一条恰好记账一次");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 600, "总账 600 无双计");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("崩溃窗丢的防抖日档在下次启动自愈（daily 真源重建）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it7-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-daily";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    // live 采一条并立即强杀（不 dispose）——2s 防抖窗内 daily 未落盘，records/水位已同步落盘
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 3, 3, 300, T0 + 20)]);
    ctx1.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 300, T0 + 20));
    // 直接删掉 daily 模拟「崩溃窗防抖未落盘」（比掐时更确定性）：records 是唯一真源
    rmSync(join(storageRoot, "daily"), { recursive: true, force: true });
    const { utimesSync } = await import("node:fs");
    const lockPath = join(storageRoot, "lock");
    const old = new Date(Date.now() - 6 * 60 * 1000);
    utimesSync(lockPath, old, old);

    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    const dailyFiles = existsSync(join(storageRoot, "daily")) ? readdirSync(join(storageRoot, "daily")) : [];
    assert.ok(dailyFiles.length > 0, "重启后 daily 被按 records 重建");
    const daily = JSON.parse(readFileSync(join(storageRoot, "daily", dailyFiles[0]), "utf8"));
    const total = Object.values(daily.byModel).reduce((acc, b) => acc + (b.uncachedInputTokens || 0), 0);
    assert.equal(total, 100 + 200 + 300, `daily 从真源重建含全部记账（此前崩溃窗会永久丢 300）`);
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("装载后回填前的 live 事件不抹盘上 marker（清空窗：live 不写 marker）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it8-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    // 盘上预置 v2 marker：34 会话 done + 一个已知水位（模拟已有数据形态）
    const presetSids = Array.from({ length: 33 }, (_, i) => `preset-${i}`);
    const sid = "sess-live-now";
    mkdirSync(storageRoot, { recursive: true });
    const presetJson = JSON.stringify({
      done: [...presetSids, sid],
      watermarks: { [sid]: 2 },
      mtimes: {},
      updatedAt: 1,
    });
    const markerPath = join(storageRoot, "backfill-marker.json");
    writeFileSync(markerPath, presetJson);
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx = makeMockCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    // 关键时序：懒触发回填要等首个统计 GET 才跑，此事件更早——装载后回填前窗
    ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 300, T0 + 20));
    await kickAutoBackfill(ctx);
    // live 落 record 不再有 marker 写点；回填见该会话已有 live 痕迹（foldStates）直接跳过——
    // 盘上 marker 与预置字节级一致（清空窗不是被防住，是架构上不存在了）
    assert.equal(readFileSync(markerPath, "utf8"), presetJson, "live 落 record + 零变更回填后，盘上 marker 字节不变（无清空窗）");
    const marker = JSON.parse(presetJson);
    assert.ok(marker.done.length >= 34, "预置 done 完整（水位语义收窄为 bootstrap 基线后，live 会话的记账在 records 不在 marker）");
    const records = recordsOf(storageRoot);
    assert.equal(records.length, 1, "预置水位=2 已记账 seq1/2，唯一增量是 live 的 seq3");
    assert.equal(records[0].seq, 3, "record 带 seq 字段（推导水位的原料）");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 300, "全量重折则是 600，推导水位挡住");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("done-only 会话经 mtime 哨兵 bootstrap 水位，此后增量可补且不双计", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it9-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-doneonly";
    // v1 时代形态：marker 只有 done，无水位；文件已含 2 条历史
    mkdirSync(storageRoot, { recursive: true });
    writeFileSync(join(storageRoot, "backfill-marker.json"), JSON.stringify({ done: [sid], updatedAt: 1 }));
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    // 第一次装载 + 首次统计 GET：bootstrap（求 maxSeq 写水位，不 append）
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    let records = recordsOf(storageRoot);
    assert.equal(records.length, 0, "bootstrap 不补历史（宁漏不双计）");
    let marker = JSON.parse(readFileSync(join(storageRoot, "backfill-marker.json"), "utf8"));
    assert.equal(Number(marker.watermarks[sid]), 2, "水位已建=文件末尾 seq");
    for (const dispose of ctx1.disposers) await dispose();

    // 停用窗后重新启用 + 文件增长：水位路径正常补增量
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 3, 3, 300, T0 + 20)]);
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    records = recordsOf(storageRoot);
    assert.equal(records.length, 1, "bootstrap 后的增量可补");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 300, "补的正是停用窗那条");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("幽灵写者——锁被接管后同 pid 也不能续期，新鲜他人锁下无法假接管", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it10-"));
  try {
    const storageRoot = join(root, "stats");
    const lockPath = join(storageRoot, "lock");
    const { createStore } = await import("../lib/store.js");
    const log = { info() {}, warn() {}, error() {} };
    // 实例 A 持锁；模拟睡眠唤醒竞速后 B 接管（锁内容改为他人 token）
    const a = createStore({ storageRoot, log });
    a.acquireLock();
    const otherPayload = JSON.stringify({ pid: 888888, token: "other", at: Date.now() });
    writeFileSync(lockPath, otherPayload);
    // A 心跳：应抛 LOCK_LOST（不校验则成功拨他人锁=幽灵写者）
    let thrown = null;
    try {
      a.touchLock();
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown, "touchLock 对他人锁必须抛");
    assert.equal(thrown.code, "LOCK_LOST", "错误带 LOCK_LOST 类型码（降级联动判据）");
    // 即使 pid 与本进程相同，token 不同仍不是本实例的锁：重新 acquire 必须抛错，不得假接管
    assert.throws(() => a.acquireLock(), /锁/, "他人锁新鲜时 acquireLock 必须抛错");
    assert.equal(readFileSync(lockPath, "utf8"), otherPayload, "失败重试不改动他人锁文件");
    // 同 pid 但 token 不同的锁也不能被本实例续期或删除
    const samePidPayload = JSON.stringify({ pid: process.pid, token: "other-b", at: Date.now() });
    writeFileSync(lockPath, samePidPayload);
    const b = createStore({ storageRoot, log });
    assert.throws(() => b.acquireLock(), /锁/, "同 pid 他人锁同样拒绝");
    a.close();
    assert.equal(existsSync(lockPath), true, "a 释放不删他人锁");
    assert.equal(readFileSync(lockPath, "utf8"), samePidPayload, "他人锁 payload 原样保留");
    // 锁真正变陈旧后 A 才能重新 acquire 并正常续期
    const old = new Date(Date.now() - 6 * 60 * 1000);
    utimesSync(lockPath, old, old);
    a.acquireLock();
    const mine = JSON.parse(readFileSync(lockPath, "utf8"));
    assert.equal(mine.pid, process.pid);
    assert.notEqual(mine.token, "other-b", "重新 acquire 写入 A 的实例 token");
    a.touchLock(); // 真正持有：续期正常
    a.close();
    assert.equal(existsSync(lockPath), false, "A 的锁由 A 释放");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("apply 级：锁易主后心跳降级，他人新鲜锁下重试不假接管，锁释放后才真正接管并补回填", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dus-it10b-"));
  let ctx = null;
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const lockPath = join(storageRoot, "lock");
    const ws = "--ws--";
    const sid = "sess-locktake";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
    ]);
    ctx = makeRouteCaptureCtx();
    t.mock.timers.enable({ apis: ["setInterval"] });
    apply(ctx, { storageRoot, sessionsRoot });
    assert.equal(existsSync(lockPath), true, "装载即持锁");
    const otherPayload = JSON.stringify({ pid: 888888, token: "other", at: Date.now() });
    writeFileSync(lockPath, otherPayload);
    // 心跳发现易主 → 降级镜像并挂 60s 重试
    t.mock.timers.tick(60000);
    // 他人锁仍新鲜：连续两个重试周期都必须失败，不得把 writer 翻回 true
    t.mock.timers.tick(60000);
    t.mock.timers.tick(60000);
    assert.equal(readFileSync(lockPath, "utf8"), otherPayload, "重试失败期间不改动他人锁");
    // 镜像态：首个统计 GET 不触发自动回填、不写盘
    const summary = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const got = await callRoute(summary, "GET", SUMMARY_URL);
    assert.equal(got.status, 200, "镜像仍可读");
    await sleep(40);
    assert.equal(recordsAll(storageRoot).length, 0, "锁被他人占用期间不写盘");
    // 对方释放锁：下一次重试真正 acquire 成功 → 切回 writer 并补跑回填
    rmSync(lockPath);
    t.mock.timers.tick(60000);
    const final = await kickAutoBackfill(ctx);
    assert.equal(final.running, false, "接管补跑完成");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 1, "接管后补跑回填落盘 1 条");
    assert.equal(records[0].usage.uncachedInputTokens, 100, "补跑内容正确");
    const mine = JSON.parse(readFileSync(lockPath, "utf8"));
    assert.equal(mine.pid, process.pid);
    assert.notEqual(mine.token, "other", "接管后锁文件写入本实例 token");
  } finally {
    t.mock.timers.reset();
    if (ctx !== null) for (const dispose of ctx.disposers) await dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test31("apply 级：降级→另一实例写入→接管后无重复记账（陈旧索引与会话缓存失效）", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dus-it10c-"));
  let ctx = null;
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const lockPath = join(storageRoot, "lock");
    const ws = "--ws--";
    const sid = "sess-takeover-dup";
    // output 桶置 0，使 uncachedInputTokens 之和与 /summary 的 totalTokens 同为 300
    const msg = (seq, turn, input, time) => ({
      type: "assistant/message",
      seq,
      time,
      data: { turn, step: 1, message: { source: { kind: "model", provider: "prov", model: "m1" } }, usage: { inputTokens: input, outputTokens: 0, totalTokens: input } },
    });
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msg(1, 1, 100, T0),
    ]);
    ctx = makeRouteCaptureCtx();
    t.mock.timers.enable({ apis: ["setInterval"] });
    apply(ctx, { storageRoot, sessionsRoot });
    assert.equal(existsSync(lockPath), true, "装载即持锁");
    // a) 首个统计 GET 懒触发自动回填：A 记账 seq1，建立按日索引/推导水位，daily 落盘
    const initial = await kickAutoBackfill(ctx);
    assert.equal(initial.running, false, "首轮回填完成");
    let records = recordsAll(storageRoot);
    assert.equal(records.length, 1, "首轮回填记 1 条");
    assert.equal(records[0].seq, 1);
    assert.equal(existsSync(join(storageRoot, "daily", `${isoLocal(T0)}.json`)), true, "首轮 daily 落盘");
    // b) 锁被另一实例接管：A 心跳发现易主 → 降级只读镜像
    writeFileSync(lockPath, JSON.stringify({ pid: 888888, token: "other", at: Date.now() }));
    t.mock.timers.tick(60000);
    // c) B 接管后 live 写入同一会话 S 的 seq2：会话文件追加事件 + 流水直接追加对应 record（今日）
    const now = Date.now();
    const todayIso = isoLocal(now);
    const sessionFile = join(sessionsRoot, ws, sid, "session.v4.jsonl.zstd");
    appendSessionEvents(sessionsRoot, ws, sid, [msg(2, 2, 200, now)]);
    // 明确拨新会话文件 mtime：保证接管回填不因「mtime 哨兵未变」跳过重放路径
    const bumped = new Date(now + 5000);
    utimesSync(sessionFile, bumped, bumped);
    const bRecord = {
      time: now,
      seq: 2,
      sessionId: sid,
      provider: "prov",
      model: "m1",
      turn: 2,
      step: 1,
      kind: "add",
      usage: { uncachedInputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
    appendFileSync(join(storageRoot, `records-${todayIso.slice(0, 7)}.jsonl`), `${JSON.stringify(bRecord)}\n`, "utf8");
    // d) B 释放锁 → A 的重试真正获锁并启动 takeover 回填
    rmSync(lockPath);
    t.mock.timers.tick(60000);
    const final = await waitBackfillIdle(ctx);
    assert.equal(final.running, false, "接管补跑完成");
    // e) B 已记账的 seq2 不得被 A 用陈旧水位/索引重放双计
    records = recordsAll(storageRoot).filter((r) => r.sessionId === sid);
    assert.equal(records.filter((r) => r.seq === 2).length, 1, "seq2 只记账一次（陈旧水位会再重放一条 → 双计）");
    assert.equal(records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0), 300, "sum(uncachedInputTokens)===300（双计则 500）");
    const dailyDir = join(storageRoot, "daily");
    let dailyUncached = 0;
    for (const name of readdirSync(dailyDir)) {
      if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) continue;
      const daily = JSON.parse(readFileSync(join(dailyDir, name), "utf8"));
      for (const slot of Object.values(daily.byModel)) dailyUncached += slot.uncachedInputTokens;
    }
    assert.equal(dailyUncached, 300, "daily 汇总 300（双计则 500）");
    const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const summary = JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal(summary.totalTokens, 300, "/summary totalTokens===300（双计则 500）");
  } finally {
    t.mock.timers.reset();
    if (ctx !== null) for (const dispose of ctx.disposers) await dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test31("apply 级：降级镜像后不落盘旧写者脏日档，读取走盘上新值（dailyCache 失效）", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dus-it10d-"));
  let ctx = null;
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const lockPath = join(storageRoot, "lock");
    const ws = "--ws--";
    const sid = "sess-mirror-fresh";
    const day = isoLocal(T0);
    const dailyPath = join(storageRoot, "daily", `${day}.json`);
    const zeroOut = (seq, turn, input, time) => ({
      type: "assistant/message",
      seq,
      time,
      data: { turn, step: 1, message: { source: { kind: "model", provider: "prov", model: "m1" } }, usage: { inputTokens: input, outputTokens: 0, totalTokens: input } },
    });
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      zeroOut(1, 1, 100, T0),
    ]);
    ctx = makeRouteCaptureCtx();
    t.mock.timers.enable({ apis: ["setInterval"] });
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx); // 回填 seq1=100 → daily(T0)=100
    // A 以写者身份 live 采一条（会建 dailyCache 脏条目并挂起防抖落盘）
    ctx.handlers["session/event"]({ id: "sess-live-other" }, zeroOut(1, 1, 50, T0 + 500));
    // 锁被另一实例接管 → A 降级镜像
    writeFileSync(lockPath, JSON.stringify({ pid: 888888, token: "other", at: Date.now() }));
    t.mock.timers.tick(60000);
    // B 在盘上把该日 daily 更新为 300（它的账本：100 + 200）
    const bDaily = rebuildDaily(
      [
        { time: T0, sessionId: sid, provider: "prov", model: "m1", turn: 1, step: 1, kind: "add", usage: { uncachedInputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        { time: T0 + 500, sessionId: sid, provider: "prov", model: "m1", turn: 2, step: 1, kind: "add", usage: { uncachedInputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      ],
      day,
    );
    writeFileSync(dailyPath, JSON.stringify(bDaily), "utf8");
    // A 镜像 GET summary：必须读盘上新值 300；旧 dailyCache 不得被写回盘或顶替读取
    const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const summary = JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal(summary.totalTokens, 300, "镜像读取盘上 B 更新后的 daily（旧缓存 150 不得顶替）");
    assert.equal(JSON.parse(readFileSync(dailyPath, "utf8")).byModel["prov/m1"].uncachedInputTokens, 300, "镜像 GET 不得把旧写者脏日档写回盘");
  } finally {
    t.mock.timers.reset();
    if (ctx !== null) for (const dispose of ctx.disposers) await dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test31("回填期 append 失败不推水位——磁盘恢复后下轮补齐", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it11-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-diskfail";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
      msgEvent(sid, 3, 3, 300, T0 + 20),
    ]);
    // records 目标路径被同名目录占位 → append 全失败（模拟磁盘/权限故障）
    const { mkdirSync: mk } = await import("node:fs");
    mk(join(storageRoot, "records-2026-01.jsonl"), { recursive: true });
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    // 零固化断言：append 全失败时 marker 要么不存在要么无该 sid 水位/mtimes（写了=mtime 哨兵把故障窗固化）
    const markerPath = join(storageRoot, "backfill-marker.json");
    if (existsSync(markerPath)) {
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      assert.equal(Number(marker.watermarks?.[sid] ?? 0), 0, "append 全失败水位不推进（故障窗越过则=3）");
      assert.equal(Number.isFinite(Number(marker.mtimes?.[sid])), false, "append 全失败不写 mtime 哨兵（写了=故障窗固化）");
    }
    for (const dispose of ctx1.disposers) await dispose(); // 释放锁（模拟进程正常退出——不释放则 ctx2 降级镜像）
    // 磁盘恢复：删占位目录，重新装载回填 → 全部补齐
    rmSync(join(storageRoot, "records-2026-01.jsonl"), { recursive: true, force: true });
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    const records = recordsOf(storageRoot);
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 600, "恢复后下轮回填补齐全部（水位曾越过则永远 0）");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("close 锁归属校验：他人接管后的锁不被误删", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-it4-"));
  try {
    const storageRoot = join(root, "stats");
    const { createStore } = await import("../lib/store.js");
    const log = { info() {}, warn() {}, error() {} };
    const a = createStore({ storageRoot, log });
    a.acquireLock();
    // 模拟陈旧接管：把锁 mtime 拨旧，另一实例接管
    const lockPath = join(storageRoot, "lock");
    const old = new Date(Date.now() - 6 * 60 * 1000);
    utimesSync(lockPath, old, old);
    const b = createStore({ storageRoot, log });
    b.acquireLock(); // 接管成功
    // 保存 b 的真实锁 payload 字节（含实例 token）：a 释放后必须原样保留
    const bLockBytes = readFileSync(lockPath);
    a.close(); // a 苏醒释放：应检测到锁的 token 非己有而跳过
    assert.equal(existsSync(lockPath), true, "a 释放时不删他人的锁");
    assert.deepEqual(readFileSync(lockPath), bLockBytes, "b 的锁 payload 原样保留");
    b.close();
    assert.equal(existsSync(lockPath), false, "b 正常释放");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 记录真源架构：③水位推导 / ④条件重建 / ⑤按日索引 ----

test31("record 含 seq 字段——回填侧与 live 侧都带", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-seq-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-seq";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 1000),
    ]);
    const ctx = makeMockCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx);
    let records = recordsAll(storageRoot);
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((r) => r.seq), [1, 2], "回填侧 record 带 event.seq");
    ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 300, T0 + 2000));
    records = recordsAll(storageRoot);
    assert.equal(records.length, 3);
    assert.equal(records[2].seq, 3, "live 侧 record 带 event.seq");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("推导水位=records 聚合（含 live append）——整个 marker 删掉重启仍零双计", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-derive-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-derive";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 1000),
      msgEvent(sid, 3, 3, 300, T0 + 2000),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    ctx1.handlers["session/event"]({ id: sid }, msgEvent(sid, 4, 4, 400, T0 + 3000)); // live append 推高推导水位
    // 文件补上 seq4（file ⊇ live 已见）——最严酷形态：全量重放会看到全部 4 条
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 4, 4, 400, T0 + 3000)]);
    for (const dispose of ctx1.disposers) await dispose();
    // 摧毁 marker：基线/哨兵/done 全部丢失——正确性必须只靠 records 撑住（水位推导=records 聚合）
    const markerPath = join(storageRoot, "backfill-marker.json");
    rmSync(markerPath, { force: true });

    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const second = await kickAutoBackfill(ctx2);
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 4, "marker 全丢后从 records 推导水位=4，全量重放零追加（旧架构会重折出 7 条）");
    assert.deepEqual([...new Set(records.map((r) => r.seq))].sort(), [1, 2, 3, 4], "每条 seq 恰好一次");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, 1000, "总账 1000 无双计");
    assert.equal(second.records, 0, "零追加：本轮 records=0");
    // 新哨兵语义：扫描成功且零新增也写 done+mtime（marker 丢失只损失一轮解压，不损正确性）
    const rebuiltMarker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.equal(rebuiltMarker.done.includes(sid), true, "零新增也写回 done");
    assert.equal(
      Number(rebuiltMarker.mtimes?.[sid]),
      statSync(join(sessionsRoot, ws, sid, "session.v4.jsonl.zstd")).mtimeMs,
      "零新增也写回 mtime 哨兵（下次同 mtime 零解压跳过）",
    );
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("marker 瘦身——live 连落 10 条 record，盘上 marker 字节不变", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-marker-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-marker";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
    ]);
    const ctx = makeMockCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx); // 首轮回填：marker 落盘（done+mtime）
    const markerPath = join(storageRoot, "backfill-marker.json");
    const before = readFileSync(markerPath, "utf8");
    for (let i = 2; i <= 11; i += 1) {
      ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, i, i, 100 * i, T0 + i * 1000));
    }
    assert.equal(recordsAll(storageRoot).length, 11, "live 落 10 条 record");
    assert.equal(readFileSync(markerPath, "utf8"), before, "盘上 marker 字节不变（live 无 marker 写点；IO 与历史解耦）");
    for (const dispose of ctx.disposers) await dispose();
    assert.equal(readFileSync(markerPath, "utf8"), before, "dispose 兜底也不写 marker（markerDirty=false）");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("条件重建——produced=0 且日期集一致时 daily mtime 不变；produced>0 才重建", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-rebuild-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-rebuild";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 1000),
    ]);
    const dailyFile = join(storageRoot, "daily", isoLocal(T0) + ".json");
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    assert.equal(existsSync(dailyFile), true, "首轮回填 produced>0 → daily 重建");
    for (const dispose of ctx1.disposers) await dispose();
    await sleep(60);
    const mtime1 = statSync(dailyFile).mtimeMs;

    // 稳态重启：零新增且日期集一致 → 不重建，daily 原文件不动
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx2);
    for (const dispose of ctx2.disposers) await dispose();
    const mtime2 = statSync(dailyFile).mtimeMs;
    assert.equal(mtime2, mtime1, "produced=0 且日期集一致 → 零写盘（mtime 不变）");

    // 对照组：文件增长 → produced>0 → 重建触发
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 3, 3, 300, T0 + 2000)]);
    const ctx3 = makeMockCtx();
    apply(ctx3, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx3);
    for (const dispose of ctx3.disposers) await dispose();
    const mtime3 = statSync(dailyFile).mtimeMs;
    assert.ok(mtime3 > mtime2, "produced>0 → daily 重建（mtime 前进）");
    const daily = JSON.parse(readFileSync(dailyFile, "utf8"));
    const total = Object.values(daily.byModel).reduce((acc, b) => acc + (b.uncachedInputTokens || 0), 0);
    assert.equal(total, 600, "重建内容含新记录");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("recordsOfDate 索引路径与全量过滤一致（经 trend?days=1 黑盒断言）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-index-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-index";
    const now = new Date();
    const atHour = (h, min) => new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, 0).getTime();
    const today10 = atHour(10, 30);
    const today12 = atHour(12, 30);
    // 回填产昨日 records（另一日期桶），live 产今日 records——索引跨日期桶各归各
    const yesterday = today10 - 24 * 60 * 60 * 1000;
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: yesterday },
      msgEvent(sid, 1, 1, 100, yesterday),
    ]);
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx); // 昨日档回填
    ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, 2, 2, 300, today10));
    ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 400, today12));

    const trend = ctx.routes.find((r) => r.path === "/api/dsh-usage-stats/trend");
    assert.ok(trend, "trend 路由已注册");
    let body;
    trend.handler(
      { method: "GET", url: "/api/dsh-usage-stats/trend?days=1", socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1" } },
      { writeHead() {}, end: (b) => { body = b; } },
    );
    const payload = JSON.parse(body);
    assert.equal(payload.granularity, "hour");
    assert.equal(payload.points.length, 24);
    // 期望值 = 全量过滤语义（旧 recordsOfDate 实现）：recordsAll 过滤今日再按 模型×小时 聚合
    const todayIso = isoLocal(today10);
    const expected = new Map(); // `${hour}|${key}` -> tokens
    for (const record of recordsAll(storageRoot)) {
      if (isoLocal(record.time) !== todayIso) continue;
      const hour = new Date(record.time).getHours();
      const key = `${record.provider}/${record.model}`;
      const k = `${hour}|${key}`;
      expected.set(k, (expected.get(k) ?? 0) + record.usage.uncachedInputTokens + record.usage.outputTokens);
    }
    let totalFromPoints = 0;
    let matched = 0;
    payload.points.forEach((point, hour) => {
      for (const [key, tokens] of Object.entries(point.byModel)) {
        assert.equal(tokens, expected.get(`${hour}|${key}`), `索引路径与全量过滤一致（hour=${hour} key=${key}）`);
        matched += 1;
      }
      totalFromPoints += point.total;
    });
    assert.ok(matched >= 2, "今日两条 record 都被索引路径捞出");
    // 700 输入 + 每条 record 自带 outputTokens 10 → 四桶当量 720；昨日 110 不混入（索引按日期桶隔离）
    assert.equal(totalFromPoints, 720, "今日总量 720（昨日档不混入：索引按日期桶隔离）");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 回填 202 受理 + GET /backfill/status 进度路由 ----

test31("POST /backfill 立即 202 {ok,started:true}，任务后台完成落盘", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-bf202-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-bf202";
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    // 装载后再放会话文件：POST 触发的后台回填有真活干（mtime 哨兵不命中、非 done）
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const route = ctx.routes.find((r) => r.path === BACKFILL_URL);
    assert.ok(route, "backfill 路由已注册");
    const { status, body } = await callRoute(route, "POST", BACKFILL_URL);
    assert.equal(status, 202, "受理即返 202（不再挂起到跑完）");
    const payload = JSON.parse(body);
    assert.equal(payload.ok, true, "body.ok === true");
    assert.equal(payload.started, true, "body.started === true");
    assert.equal(recordsAll(storageRoot).length, 0, "202 返回瞬间后台回填尚未跑（下一拍才启动）");
    const conflict = await callRoute(route, "POST", BACKFILL_URL);
    assert.equal(conflict.status, 409, "已在跑时再 POST → 409");
    const final = await waitBackfillIdle(ctx);
    assert.equal(final.running, false, "后台回填跑完 running=false");
    assert.equal(final.records, 2, "后台回填完成：计数 records=2");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 2, "后台回填完成：2 条 record 落盘");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("status 路由 running=true→false，计数递增至终值（真实 runBackfill 跑临时目录）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-bfst-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-bfst";
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const bf = ctx.routes.find((r) => r.path === BACKFILL_URL);
    const st = ctx.routes.find((r) => r.path === STATUS_URL);
    assert.ok(bf && st, "backfill 与 status 路由都已注册");
    await callRoute(bf, "POST", BACKFILL_URL);
    // 受理即 running=true（POST 同步置位，早于下一拍启动的 runBackfill——首查不会误报已完成）
    const runningNow = JSON.parse((await callRoute(st, "GET", STATUS_URL)).body);
    assert.equal(runningNow.running, true, "受理后 status.running=true");
    assert.equal(runningNow.finishedAt, null, "进行中 finishedAt=null");
    // 轮询到 running=false（真实 runBackfill 在后台分片跑）
    let final = null;
    for (let i = 0; i < 50 && final?.running !== false; i += 1) {
      await sleep(20);
      final = JSON.parse((await callRoute(st, "GET", STATUS_URL)).body);
    }
    assert.ok(final !== null && final.running === false, "跑完置 running=false");
    assert.equal(final.scanned, 1, "scanned=会话清单长度");
    assert.equal(final.total, 1, "total=会话清单长度");
    assert.equal(final.backfilled, 1, "backfilled=补的会话数");
    assert.equal(final.records, 2, "records=落盘 record 数（与 recordsAll 一致）");
    assert.equal(final.lostFrames, 0, "完好文件零丢帧");
    assert.ok(Number.isFinite(final.startedAt), "startedAt=epoch ms");
    assert.ok(Number.isFinite(final.finishedAt), "finishedAt=epoch ms");
    assert.ok(final.finishedAt >= final.startedAt, "finishedAt 不早于 startedAt");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("镜像实例 status 恒 running:false（镜像无回填，进度对象按实例隔离）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-bfmir-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-bfmir";
    // 实例 A 先装载持锁（写者）；实例 B 同 storageRoot 装载 → 抢锁失败降级只读镜像
    const ctxA = makeRouteCaptureCtx();
    apply(ctxA, { storageRoot, sessionsRoot });
    const ctxB = makeRouteCaptureCtx();
    apply(ctxB, { storageRoot, sessionsRoot });
    // A 有真活可干：装载后再放会话文件并 POST A
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const bfA = ctxA.routes.find((r) => r.path === BACKFILL_URL);
    const bfB = ctxB.routes.find((r) => r.path === BACKFILL_URL);
    const stA = ctxA.routes.find((r) => r.path === STATUS_URL);
    const stB = ctxB.routes.find((r) => r.path === STATUS_URL);
    assert.ok(bfA && bfB && stA && stB, "两个实例都注册了路由（镜像不误伤读取面）");
    const mirrorPost = await callRoute(bfB, "POST", BACKFILL_URL);
    assert.equal(mirrorPost.status, 503, "镜像 B 手动 POST → 503 read-only mirror");
    await callRoute(bfA, "POST", BACKFILL_URL);
    const aNow = JSON.parse((await callRoute(stA, "GET", STATUS_URL)).body);
    const bNow = JSON.parse((await callRoute(stB, "GET", STATUS_URL)).body);
    assert.equal(aNow.running, true, "写者 A 受理后 running=true");
    assert.equal(bNow.running, false, "镜像 B 的 status 恒 running:false（进度对象在 apply 闭包内，跨实例不串台）");
    const aDone = await waitBackfillIdle(ctxA);
    assert.equal(aDone.running, false, "A 后台回填完成 running=false");
    assert.equal(aDone.records, 2, "A 计数到位");
    const bDone = JSON.parse((await callRoute(stB, "GET", STATUS_URL)).body);
    assert.equal(bDone.running, false, "镜像 B 经 GET 也不自动回填（writer=false 不触发）");
    assert.equal(bDone.finishedAt, null, "镜像 B 从未跑过回填（进度对象独立）");
    for (const dispose of ctxA.disposers) await dispose();
    for (const dispose of ctxB.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("status 是 GET——POST 打它 405；GET 返回逐字段SPEC形状", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-pin-bf405-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx); // 首个统计 GET 懒触发回填（空目录零活）
    const st = ctx.routes.find((r) => r.path === STATUS_URL);
    assert.ok(st, "status 路由已注册");
    const posted = await callRoute(st, "POST", STATUS_URL);
    assert.equal(posted.status, 405, "POST 打 status → 405");
    assert.match(JSON.parse(posted.body).error, /method not allowed/, "405 错误文案");
    const got = await callRoute(st, "GET", STATUS_URL);
    assert.equal(got.status, 200, "GET status → 200");
    const shape = JSON.parse(got.body);
    assert.equal(shape.running, false, "空闲态 running:false");
    for (const key of ["running", "startedAt", "scanned", "total", "backfilled", "records", "lostFrames", "finishedAt"]) {
      assert.ok(key in shape, `status 形状含 ${key}（响应形状SPEC逐字段）`);
    }
    // 懒触发 auto-backfill 已跑过一轮（空目录零活）：startedAt/finishedAt 已是「最近一轮」时刻，
    // startedAt=null 只在「本实例从未跑过回填」时成立（镜像实例 B 侧即此形态）
    assert.ok(Number.isFinite(shape.startedAt), "auto-backfill 已跑过一轮：startedAt=最近一轮时刻");
    assert.ok(Number.isFinite(shape.finishedAt), "auto-backfill 已收尾：finishedAt=最近一轮时刻");
    for (const key of ["scanned", "total", "backfilled", "records", "lostFrames"]) {
      assert.equal(shape[key], 0, `空目录轮计数归零：${key}=0`);
    }
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 懒触发（打开统计页才回填）+ 稳态 mtime 哨兵 ----

test31("仅 apply() 不触发回填：零 records、零 marker、零回填日志（未读取会话文件）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-lazy-applyonly-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-applyonly";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
    ]);
    const logs = [];
    const ctx = makeMockCtx();
    ctx.logger = {
      info: (...args) => logs.push(["info", ...args]),
      warn: (...args) => logs.push(["warn", ...args]),
      error: (...args) => logs.push(["error", ...args]),
    };
    apply(ctx, { storageRoot, sessionsRoot });
    await sleep(120); // 若有装载自动回填，这段时间足以跑完并留下 records/marker/日志痕迹
    assert.equal(recordsAll(storageRoot).length, 0, "未调统计路由：不产生 records");
    assert.equal(existsSync(join(storageRoot, "backfill-marker.json")), false, "不写 backfill-marker.json");
    assert.equal(existsSync(join(storageRoot, "daily")), false, "不写 daily");
    assert.deepEqual(logs, [], "无回填日志（runBackfill 未执行 → 会话文件未被读取）");
    assert.equal(ctx.routes.length, 6, "路由照常注册，等首个 GET 触发");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("首个 GET backfill/status 懒触发回填：同步响应 running:true，轮询至完成落盘", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-lazy-firststatus-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-firststatus";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const st = ctx.routes.find((r) => r.path === STATUS_URL);
    assert.ok(st, "status 路由已注册");
    // 客户端挂载首个请求就是 status：ensureAutoBackfill 同步置位，响应即 running:true
    const first = JSON.parse((await callRoute(st, "GET", STATUS_URL)).body);
    assert.equal(first.running, true, "首个 GET status 同步返回 running:true");
    assert.equal(first.finishedAt, null, "进行中 finishedAt=null");
    assert.ok(Number.isFinite(first.startedAt), "startedAt 已置位");
    assert.equal(recordsAll(storageRoot).length, 0, "响应返回瞬间后台回填尚未执行");
    const final = await waitBackfillIdle(ctx);
    assert.equal(final.running, false, "轮询至 running=false");
    assert.equal(final.scanned, 1, "scanned=会话清单长度");
    assert.equal(final.total, 1, "total=会话清单长度");
    assert.equal(final.backfilled, 1, "backfilled>0（单会话）");
    assert.equal(final.records, 2, "records=2");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 2, "records 已落盘");
    assert.deepEqual(records.map((r) => r.seq), [1, 2], "两条 record 均已记账");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("全部统计 GET 路由（summary/heatmap/trend/models/status）首个请求均触发懒回填", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-lazy-allgets-"));
  try {
    const paths = [
      "/api/dsh-usage-stats/summary",
      "/api/dsh-usage-stats/heatmap",
      "/api/dsh-usage-stats/trend",
      "/api/dsh-usage-stats/models",
      "/api/dsh-usage-stats/backfill/status",
    ];
    for (let i = 0; i < paths.length; i += 1) {
      const storageRoot = join(root, `stats-${i}`);
      const sessionsRoot = join(root, `sessions-${i}`);
      const sid = `sess-get-${i}`;
      writeSessionFile(sessionsRoot, "--ws--", sid, [
        { type: "session", version: 4, id: "x", createdAt: T0 },
        msgEvent(sid, 1, 1, 100, T0),
      ]);
      const ctx = makeRouteCaptureCtx();
      apply(ctx, { storageRoot, sessionsRoot });
      const route = ctx.routes.find((r) => r.path === paths[i]);
      assert.ok(route, `路由已注册 ${paths[i]}`);
      const first = await callRoute(route, "GET", paths[i]);
      assert.equal(first.status, 200, `首个 GET ${paths[i]} → 200`);
      const st = ctx.routes.find((r) => r.path === STATUS_URL);
      const runningNow = JSON.parse((await callRoute(st, "GET", STATUS_URL)).body);
      assert.equal(runningNow.running, true, `首个 GET ${paths[i]} 已同步触发回填（status running:true）`);
      const final = await waitBackfillIdle(ctx);
      assert.equal(final.records, 1, `${paths[i]} 触发的一轮完成落盘 1 条`);
      assert.equal(recordsAll(storageRoot).length, 1, `${paths[i]} 触发后 records 落盘`);
      for (const dispose of ctx.disposers) await dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("稳态 mtime 哨兵：mtimes 覆盖全部会话，二次装载懒触发 backfilled=0 且零新增", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-lazy-steady-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sidA = "sess-steady-a";
    const sidB = "sess-steady-b";
    writeSessionFile(sessionsRoot, ws, sidA, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sidA, 1, 1, 100, T0),
      msgEvent(sidA, 2, 2, 200, T0 + 10),
    ]);
    writeSessionFile(sessionsRoot, ws, sidB, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sidB, 1, 1, 300, T0 + 20),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    const first = await kickAutoBackfill(ctx1);
    assert.equal(first.backfilled, 2, "首轮回填两个会话");
    assert.equal(first.records, 3, "首轮落盘 3 条 record");
    const markerPath = join(storageRoot, "backfill-marker.json");
    const marker1 = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.ok(Array.isArray(marker1.done) && marker1.done.includes(sidA) && marker1.done.includes(sidB), "done 覆盖全部会话");
    for (const sid of [sidA, sidB]) {
      assert.ok(Number.isFinite(Number(marker1.mtimes?.[sid])), `mtime 哨兵覆盖 ${sid}`);
    }
    const recordsBefore = recordsAll(storageRoot);
    assert.equal(recordsBefore.length, 3);
    for (const dispose of ctx1.disposers) await dispose();

    // 二次装载（文件未变）：全部命中 mtime 哨兵 → 零解压、零新增
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const second = await kickAutoBackfill(ctx2);
    assert.equal(second.scanned, 2, "仍扫完会话清单");
    assert.equal(second.total, 2, "total 不变");
    assert.equal(second.backfilled, 0, "稳态零会话回填");
    assert.equal(second.records, 0, "稳态零新增 record");
    assert.equal(second.lostFrames, 0, "零解压零丢帧");
    assert.deepEqual(recordsAll(storageRoot), recordsBefore, "records 行数与内容不变");
    assert.deepEqual(JSON.parse(readFileSync(markerPath, "utf8")).mtimes, marker1.mtimes, "mtimes 哨兵原样保留");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("自动回填每实例仅触发一次；手动 POST 不受限（202 受理 / 409 已在跑）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-lazy-once-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-once";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: "x", createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
    ]);
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const autoFinal = await kickAutoBackfill(ctx);
    assert.equal(autoFinal.records, 1, "自动回填 1 条");
    assert.equal(recordsAll(storageRoot).length, 1);

    // 文件增长后再次 GET：autoBackfillStarted 已置位，不应再自动触发
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 2, 2, 200, T0 + 10)]);
    const st = ctx.routes.find((r) => r.path === STATUS_URL);
    const afterGet = JSON.parse((await callRoute(st, "GET", STATUS_URL)).body);
    assert.equal(afterGet.running, false, "后续 GET 不再自动触发回填");
    assert.equal(afterGet.finishedAt, autoFinal.finishedAt, "进度未被新的自动轮改写");
    await sleep(60);
    assert.equal(recordsAll(storageRoot).length, 1, "GET 之后没有自动补账");

    // 手动 POST 不受 autoBackfillStarted 限制：可重新回填并补齐增量
    const bf = ctx.routes.find((r) => r.path === BACKFILL_URL);
    const posted = await callRoute(bf, "POST", BACKFILL_URL);
    assert.equal(posted.status, 202, "手动 POST 202 受理");
    const conflict = await callRoute(bf, "POST", BACKFILL_URL);
    assert.equal(conflict.status, 409, "已在跑再 POST → 409");
    const manualFinal = await waitBackfillIdle(ctx);
    assert.equal(manualFinal.running, false);
    assert.equal(manualFinal.records, 1, "手动回填补了文件增长的那 1 条");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 2, "records 落盘 +1");
    assert.deepEqual(records.map((r) => r.seq), [1, 2], "seq 1/2 各一条");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 回填取消与 dispose 生命周期 ----

test31("dispose 取消尚未启动的回填：不落 records/marker、释放锁，新实例补齐无双计", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-a2-cancel-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    let expectedTotal = 0;
    for (let i = 0; i < 6; i += 1) {
      const sid = `sess-cancel-${i}`;
      const in1 = 100 + i * 10;
      const in2 = 200 + i * 10;
      expectedTotal += in1 + in2;
      writeSessionFile(sessionsRoot, ws, sid, [
        { type: "session", version: 4, id: sid, createdAt: T0 + i * 2000 },
        msgEvent(sid, 1, 1, in1, T0 + i * 2000),
        msgEvent(sid, 2, 2, in2, T0 + i * 2000 + 1000),
      ]);
    }
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const summary = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const res = await callRoute(summary, "GET", SUMMARY_URL);
    assert.equal(res.status, 200, "触发懒回填的 GET 正常返回");
    // 立即卸载：懒回填的 setImmediate 尚未执行，必须被取消
    for (const dispose of ctx.disposers) await dispose();
    await sleep(60);
    assert.equal(recordsAll(storageRoot).length, 0, "未启动的回填被取消：零 records");
    const markerPath = join(storageRoot, "backfill-marker.json");
    assert.equal(existsSync(markerPath), false, "回填未启动：marker 未写入");
    const lockPath = join(storageRoot, "lock");
    assert.equal(existsSync(lockPath), false, "dispose 释放锁文件");

    // 新实例正常接管并补齐全部记录，无双计
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    assert.equal(existsSync(lockPath), true, "新实例成功持锁");
    const final = await kickAutoBackfill(ctx2);
    assert.equal(final.records, 12, "新实例回填补齐 12 条");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 12, "records 总量 12 条");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, expectedTotal, "总量等于全部事件之和，无双计无丢失");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("回填中途 dispose：在让出边界停下不再写盘，释放锁，新实例补齐无双计", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-a2-mid-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    let expectedTotal = 0;
    for (let i = 0; i < 30; i += 1) {
      const sid = `sess-mid-${i}`;
      const in1 = 100 + i * 10;
      const in2 = 200 + i * 10;
      expectedTotal += in1 + in2;
      writeSessionFile(sessionsRoot, ws, sid, [
        { type: "session", version: 4, id: sid, createdAt: T0 + i * 3000 },
        msgEvent(sid, 1, 1, in1, T0 + i * 3000),
        msgEvent(sid, 2, 2, in2, T0 + i * 3000 + 1000),
      ]);
    }
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const summary = ctx.routes.find((r) => r.path === SUMMARY_URL);
    assert.equal((await callRoute(summary, "GET", SUMMARY_URL)).status, 200, "首个 GET 触发懒回填");
    const statusRoute = ctx.routes.find((r) => r.path === STATUS_URL);
    let observed = null;
    for (let i = 0; i < 400; i += 1) {
      const status = JSON.parse((await callRoute(statusRoute, "GET", STATUS_URL)).body);
      if (status.scanned >= 4) {
        observed = status;
        break;
      }
      await sleep(1);
    }
    assert.ok(observed !== null, "观察到至少一次让出（scanned>=4）");
    assert.equal(observed.running, true, "观测时回填仍在进行中");
    // 卸载：等待当前任务在让出边界停下
    for (const dispose of ctx.disposers) await dispose();
    const afterDispose = recordsAll(storageRoot);
    assert.ok(afterDispose.length > 0, "让出前已处理的会话已落盘");
    assert.ok(afterDispose.length < 60, "中途停止：未补齐全部 60 条（否则 dispose 未取消）");
    const markerPath = join(storageRoot, "backfill-marker.json");
    assert.equal(existsSync(markerPath), true, "已处理会话已写 marker");
    const markerAfter = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.ok(markerAfter.done.length < 30, "marker 不含未处理会话");
    await sleep(80);
    assert.deepEqual(recordsAll(storageRoot), afterDispose, "dispose 后 records 不再增长");
    const lockPath = join(storageRoot, "lock");
    assert.equal(existsSync(lockPath), false, "dispose 释放锁文件");

    // 新实例补齐全部记录，无双计
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const final = await kickAutoBackfill(ctx2);
    assert.equal(final.running, false, "新实例回填完成");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, 60, "新实例回填后共 60 条记录");
    const pairs = new Set(records.map((r) => `${r.sessionId}:${r.seq}`));
    assert.equal(pairs.size, 60, "每条 (sessionId,seq) 唯一，无重复");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, expectedTotal, "总量等于全部事件之和");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("dispose 清理写盘抛错仍释放锁（try/finally 保证 store.close）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-a2-cleanfail-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const sid = "sess-cleanfail";
    // daily 路径被同名普通文件占位 → atomicWriteJson 的 mkdirSync(daily) 必失败（跨平台确定性）
    mkdirSync(storageRoot, { recursive: true });
    writeFileSync(join(storageRoot, "daily"), "not-a-dir");
    const warns = [];
    const ctx = makeMockCtx();
    ctx.logger = { info() {}, warn: (m) => warns.push(String(m)), error() {} };
    apply(ctx, { storageRoot, sessionsRoot });
    const lockPath = join(storageRoot, "lock");
    assert.equal(existsSync(lockPath), true, "装载即持锁");
    // live 一条事件：record 同步落盘，dailyCache 置脏（2s 防抖未到，尚未写 daily）
    ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, 1, 1, 100, T0));
    assert.equal(recordsAll(storageRoot).length, 1, "live record 已同步落盘");
    // dispose：flushDirtyDaily 写 daily 必抛错，锁仍必须释放
    for (const dispose of ctx.disposers) await dispose();
    assert.equal(existsSync(lockPath), false, "flush 抛错仍释放锁（finally 执行 store.close）");
    assert.ok(warns.some((m) => /刷新日聚合/.test(m)), "清理写盘失败留痕 warn");

    // 新实例可正常 acquire
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    assert.equal(existsSync(lockPath), true, "新实例成功持锁");
    for (const dispose of ctx2.disposers) await dispose();
    assert.equal(existsSync(lockPath), false, "新实例正常释放");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- daily 内容陈旧自愈 ----

test31("旧 daily 档在盘但内容陈旧时自愈：回填零新增仍按 records 重建", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-a3-stale-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-stale";
    const dailyFile = join(storageRoot, "daily", isoLocal(T0) + ".json");
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    const first = await kickAutoBackfill(ctx1);
    assert.equal(first.records, 2, "首轮回填 2 条");
    const staleDaily = JSON.parse(readFileSync(dailyFile, "utf8"));
    assert.equal(Object.values(staleDaily.byModel).reduce((acc, b) => acc + b.samples, 0), 2, "daily 与 records 一致（2 样本）");
    for (const dispose of ctx1.disposers) await dispose();

    // 制造「旧 daily 在盘但少一条」：records 追加第 3 条，daily 保持旧的 2 样本版本
    const extra = {
      time: T0 + 20,
      seq: 3,
      sessionId: sid,
      provider: "prov",
      model: "m1",
      turn: 3,
      step: 1,
      kind: "add",
      usage: { uncachedInputTokens: 300, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
    appendFileSync(join(storageRoot, "records-2026-01.jsonl"), `${JSON.stringify(extra)}\n`, "utf8");
    assert.equal(recordsAll(storageRoot).length, 3, "records 已有 3 条");

    // 新实例：会话文件未变（mtime 哨兵命中）→ produced=0、日期集相同，旧 daily 仍少计
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const second = await kickAutoBackfill(ctx2);
    assert.equal(second.backfilled, 0, "会话命中 mtime 哨兵零回填");
    assert.equal(second.records, 0, "本轮零新增（日期集相同，靠内容对账触发重建）");
    const rebuilt = JSON.parse(readFileSync(dailyFile, "utf8"));
    const total = Object.values(rebuilt.byModel).reduce((acc, b) => acc + (b.uncachedInputTokens || 0), 0);
    assert.equal(total, 600, "陈旧 daily 自愈重建：含缺失的第 300");
    assert.equal(Object.values(rebuilt.byModel).reduce((acc, b) => acc + b.samples, 0), 3, "样本数与 records 条数一致");
    assert.equal(recordsAll(storageRoot).length, 3, "records 无重复");
    const marker = JSON.parse(readFileSync(join(storageRoot, "backfill-marker.json"), "utf8"));
    assert.equal(marker.done.includes(sid), true, "marker 正常含 done");
    assert.equal(Number.isFinite(Number(marker.mtimes?.[sid])), true, "marker 正常含 mtime 哨兵");
    const summaryRoute = ctx2.routes.find((r) => r.path === SUMMARY_URL);
    const summary = JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal(summary.totalTokens, 110 + 210 + 310, "summary 读到重建后的全量（daily 与 records 一致）");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("daily 与 records 内容一致时稳态零写盘（mtime 与内容不变）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-a3-steady-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-steady3";
    const dailyFile = join(storageRoot, "daily", isoLocal(T0) + ".json");
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    for (const dispose of ctx1.disposers) await dispose();
    await sleep(60);
    const beforeContent = readFileSync(dailyFile, "utf8");
    const beforeMtime = statSync(dailyFile).mtimeMs;

    // 二次装载：produced=0、日期集一致、内容一致（samples 总和 == records 条数）→ 零写盘
    const ctx2 = makeMockCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const second = await kickAutoBackfill(ctx2);
    assert.equal(second.records, 0, "稳态零新增");
    assert.equal(statSync(dailyFile).mtimeMs, beforeMtime, "内容一致 → daily 不重写（mtime 不变）");
    assert.equal(readFileSync(dailyFile, "utf8"), beforeContent, "daily 内容不变");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("同实例 dailyCache 陈旧时按 records 重建并同步缓存（不依赖写后回读）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-a3-cache-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-cache3";
    const dailyFile = join(storageRoot, "daily", isoLocal(T0) + ".json");
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx); // 回填 2 条 → daily 2 样本
    // live 第 3 条：dailyCache 建立（从盘上 2 样本 + 增量 = 3 样本，dirty，2s 防抖未落盘）
    ctx.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 300, T0 + 20));
    // 另一条 record 直接进 records（模拟当天 records 比缓存多一条），随后手动回填（produced=0）
    const extra = {
      time: T0 + 30,
      seq: 4,
      sessionId: sid,
      provider: "prov",
      model: "m1",
      turn: 4,
      step: 1,
      kind: "add",
      usage: { uncachedInputTokens: 400, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
    appendFileSync(join(storageRoot, "records-2026-01.jsonl"), `${JSON.stringify(extra)}\n`, "utf8");
    const bf = ctx.routes.find((r) => r.path === BACKFILL_URL);
    const posted = await callRoute(bf, "POST", BACKFILL_URL);
    assert.equal(posted.status, 202, "手动回填受理");
    const final = await waitBackfillIdle(ctx);
    assert.equal(final.records, 0, "会话文件未变：本轮零新增记录");
    const rebuilt = JSON.parse(readFileSync(dailyFile, "utf8"));
    assert.equal(Object.values(rebuilt.byModel).reduce((acc, b) => acc + b.samples, 0), 4, "daily 重建为 4 样本");
    assert.equal(Object.values(rebuilt.byModel).reduce((acc, b) => acc + (b.uncachedInputTokens || 0), 0), 1000, "daily 含全部 4 条");
    // 读路径走 dailyCache：缓存对象已同步为重建结果，summary 不漏计
    const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const summary = JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal(summary.totalTokens, 110 + 210 + 310 + 410, "缓存同步后 summary 读到 4 条全量");
    for (const dispose of ctx.disposers) await dispose();
    const afterDispose = JSON.parse(readFileSync(dailyFile, "utf8"));
    assert.equal(Object.values(afterDispose.byModel).reduce((acc, b) => acc + b.samples, 0), 4, "dispose 兜底 flush 不回退内容");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- C1-1 daily 快照缓存 ----

test31("daily 快照缓存：内容未变时后续 GET 不再 readDaily（读盘计数为 0）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c1-snap-count-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-snap-count";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx); // 回填生成 daily 档
    const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
    // 预热 GET：回填后的首个 GET 建立 daily 快照（此时允许读盘一次）
    const warmer = await callRoute(summaryRoute, "GET", SUMMARY_URL);
    assert.equal(JSON.parse(warmer.body).totalTokens, 110 + 210, "回填后 summary 读到 320");
    const dailyDir = join(storageRoot, "daily");
    const isDailyFile = (file) => file.startsWith(dailyDir) && file.endsWith(".json");
    const { matched, value } = await countReadFileCalls(isDailyFile, () => callRoute(summaryRoute, "GET", SUMMARY_URL));
    assert.equal(matched.length, 0, `内容未变时后续 GET 不应再逐个 readDaily（实际读 ${matched.length} 次）`);
    assert.equal(JSON.parse(value.body).totalTokens, 110 + 210, "快照命中时返回内容仍正确");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("daily 快照缓存：外部修改/增删 daily 文件后 GET 反映最新内容（不返回旧值）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c1-snap-fresh-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-snap-fresh";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx);
    const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const heatmapRoute = ctx.routes.find((r) => r.path === HEATMAP_URL);
    const getSummary = async () => JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal((await getSummary()).totalTokens, 320, "初始 summary 320");
    assert.equal((await getSummary()).totalTokens, 320, "快照命中再读仍 320");

    // 外部直接改写 daily 文件（内容/规模变化）：不得被快照吞掉
    const dailyFile = join(storageRoot, "daily", isoLocal(T0) + ".json");
    await sleep(30);
    const dailyObj = JSON.parse(readFileSync(dailyFile, "utf8"));
    const modelKey = Object.keys(dailyObj.byModel)[0];
    dailyObj.byModel[modelKey].uncachedInputTokens += 700;
    writeFileSync(dailyFile, JSON.stringify(dailyObj), "utf8");
    assert.equal((await getSummary()).totalTokens, 320 + 700, "外部直接改 daily 后 GET 读到新值（不吞旧值）");

    // 外部新增另一天 daily 文件
    await sleep(30);
    const prevDate = isoLocal(T0 - 24 * 60 * 60 * 1000);
    const prevFile = join(storageRoot, "daily", `${prevDate}.json`);
    writeFileSync(
      prevFile,
      JSON.stringify({
        version: 1,
        date: prevDate,
        byModel: { "prov/m2": { uncachedInputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, samples: 1, turns: 1 } },
        byHour: new Array(24).fill(0),
        sessions: {},
      }),
      "utf8",
    );
    assert.equal((await getSummary()).totalTokens, 320 + 700 + 55, "外部新增 daily 文件后 GET 反映新日期");
    const heatmap = JSON.parse((await callRoute(heatmapRoute, "GET", `${HEATMAP_URL}?days=0`)).body);
    assert.ok(heatmap.days.some((day) => day.date === prevDate && day.tokens === 55), "heatmap 含新增日期档");

    // 外部删除 daily 文件
    await sleep(30);
    rmSync(prevFile);
    assert.equal((await getSummary()).totalTokens, 320 + 700, "外部删除 daily 文件后 GET 不再含该日");

    // 外部损坏 daily 文件：按 readDaily 返回 null 后过滤，不返回缓存旧值
    await sleep(30);
    writeFileSync(dailyFile, "{broken", "utf8");
    assert.equal((await getSummary()).totalTokens, 0, "损坏的 daily 被过滤（不返回快照旧值）");

    // 恢复：tmp+rename 原子替换（rename 覆盖）
    await sleep(30);
    writeFileSync(`${dailyFile}.tmp`, JSON.stringify(dailyObj), "utf8");
    renameSync(`${dailyFile}.tmp`, dailyFile);
    assert.equal((await getSummary()).totalTokens, 320 + 700, "tmp+rename 替换后 GET 读到新档");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("daily 快照缓存：mirror 下次 GET 看到 writer flush 的新值（不冻结）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c1-snap-mirror-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const sid = "sess-snap-mirror";
    const ctxA = makeRouteCaptureCtx();
    apply(ctxA, { storageRoot, sessionsRoot }); // A 持锁写者
    const ctxB = makeRouteCaptureCtx();
    apply(ctxB, { storageRoot, sessionsRoot }); // B 抢锁失败降级只读镜像
    const summaryA = ctxA.routes.find((r) => r.path === SUMMARY_URL);
    const summaryB = ctxB.routes.find((r) => r.path === SUMMARY_URL);

    // A live 一条 → A 调路由触发 flush 落盘
    ctxA.handlers["session/event"]({ id: sid }, msgEvent(sid, 1, 1, 100, T0));
    let a = JSON.parse((await callRoute(summaryA, "GET", SUMMARY_URL)).body);
    assert.equal(a.totalTokens, 110, "writer flush 后读到 110");
    await waitBackfillIdle(ctxA); // 等 A 的懒回填收尾，排除后台干扰
    const b1 = JSON.parse((await callRoute(summaryB, "GET", SUMMARY_URL)).body);
    assert.equal(b1.totalTokens, 110, "mirror 首次 GET 读到 writer 落盘数据");

    // 内容未变：mirror 第二次 GET 命中快照，不再读 daily 文件
    const dailyDir = join(storageRoot, "daily");
    const isDailyFile = (file) => file.startsWith(dailyDir) && file.endsWith(".json");
    const warm = await countReadFileCalls(isDailyFile, () => callRoute(summaryB, "GET", SUMMARY_URL));
    assert.equal(warm.matched.length, 0, `mirror 快照命中不再 readDaily（实际读 ${warm.matched.length} 次）`);
    assert.equal(JSON.parse(warm.value.body).totalTokens, 110, "快照命中值仍为 110");

    // A 同日再新增并 flush（tmp+rename 覆盖 daily 文件）→ B 下一次 GET 必须看到新值
    ctxA.handlers["session/event"]({ id: sid }, msgEvent(sid, 2, 2, 300, T0 + 1000));
    a = JSON.parse((await callRoute(summaryA, "GET", SUMMARY_URL)).body);
    assert.equal(a.totalTokens, 110 + 310, "writer flush 后读到 420");
    const fresh = await countReadFileCalls(isDailyFile, () => callRoute(summaryB, "GET", SUMMARY_URL));
    assert.ok(fresh.matched.length > 0, "mirror 检测到 daily 变化后重建快照（重读文件）");
    assert.equal(JSON.parse(fresh.value.body).totalTokens, 420, "mirror 下一次 GET 读到 A 新 flush 的值（不冻结）");

    // A 在另一天新增并 flush（新增 daily 文件）→ B 看到新日期档
    ctxA.handlers["session/event"]({ id: sid }, msgEvent(sid, 3, 3, 500, T0 + 24 * 60 * 60 * 1000));
    await callRoute(summaryA, "GET", SUMMARY_URL);
    const b2 = JSON.parse((await callRoute(summaryB, "GET", SUMMARY_URL)).body);
    assert.equal(b2.totalTokens, 420 + 510, "mirror 看到 writer 新增的日期档");
    for (const dispose of ctxA.disposers) await dispose();
    for (const dispose of ctxB.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- C1-2 回填单读 + 只重建需要日期 ----

test31("回填只重建需要的日期：仅第二天新增事件时第一天 daily 文件不动", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c1-rebuild-subset-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid1 = "sess-day1";
    const sid2 = "sess-day2";
    const T1 = T0 + 24 * 60 * 60 * 1000; // 2026-01-16 本地
    writeSessionFile(sessionsRoot, ws, sid1, [
      { type: "session", version: 4, id: sid1, createdAt: T0 },
      msgEvent(sid1, 1, 1, 100, T0),
    ]);
    writeSessionFile(sessionsRoot, ws, sid2, [
      { type: "session", version: 4, id: sid2, createdAt: T1 },
      msgEvent(sid2, 1, 1, 200, T1),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    const day1File = join(storageRoot, "daily", `${isoLocal(T0)}.json`);
    const day2File = join(storageRoot, "daily", `${isoLocal(T1)}.json`);
    assert.equal(existsSync(day1File), true, "第一天 daily 已生成");
    assert.equal(existsSync(day2File), true, "第二天 daily 已生成");
    for (const dispose of ctx1.disposers) await dispose();
    await sleep(60);
    const day1Before = readFileSync(day1File, "utf8");
    const day1Mtime = statSync(day1File).mtimeMs;
    const day2Mtime = statSync(day2File).mtimeMs;

    // 只给第二天会话文件追加新事件（第一天会话文件不变）
    appendSessionEvents(sessionsRoot, ws, sid2, [msgEvent(sid2, 2, 2, 400, T1 + 1000)]);
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const final = await kickAutoBackfill(ctx2);
    assert.equal(final.records, 1, "仅第二天新增 1 条记录");
    assert.equal(statSync(day1File).mtimeMs, day1Mtime, "第一天 daily 不重写（mtime 不变）");
    assert.equal(readFileSync(day1File, "utf8"), day1Before, "第一天 daily 内容不变");
    const day2 = JSON.parse(readFileSync(day2File, "utf8"));
    assert.equal(Object.values(day2.byModel).reduce((acc, b) => acc + b.samples, 0), 2, "第二天 daily 更新含新记录（2 样本）");
    assert.equal(Object.values(day2.byModel).reduce((acc, b) => acc + (b.uncachedInputTokens || 0), 0), 200 + 400, "第二天 daily 含新旧两条输入");
    assert.ok(statSync(day2File).mtimeMs > day2Mtime, "第二天 daily 被重写");
    const summaryRoute = ctx2.routes.find((r) => r.path === SUMMARY_URL);
    const summary = JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal(summary.totalTokens, 110 + 210 + 410, "summary 两天合计 730");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("回填 records 只读一遍：已有索引时 rebuildAllDaily 不重读流水文件", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c1-single-read-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-single-read";
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0),
      msgEvent(sid, 2, 2, 200, T0 + 10),
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    assert.equal(recordsAll(storageRoot).length, 2, "首轮回填 2 条");
    for (const dispose of ctx1.disposers) await dispose();

    // 会话文件增长 → 新一轮回填需要补 1 条；recordsIndex 先由 watermarkOf 建好，rebuildAllDaily 应复用
    appendSessionEvents(sessionsRoot, ws, sid, [msgEvent(sid, 3, 3, 300, T0 + 2000)]);
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const isRecordsFile = (file) => file.startsWith(storageRoot) && /records-\d{4}-\d{2}\.jsonl$/.test(file);
    const { matched, value: final } = await countReadFileCalls(isRecordsFile, () => kickAutoBackfill(ctx2));
    assert.equal(final.records, 1, "第二轮补 1 条");
    assert.equal(matched.length, 1, `已有索引时 records 只读一遍（实际读 ${matched.length} 次）`);
    const dailyFile = join(storageRoot, "daily", `${isoLocal(T0)}.json`);
    const daily = JSON.parse(readFileSync(dailyFile, "utf8"));
    assert.equal(Object.values(daily.byModel).reduce((acc, b) => acc + b.samples, 0), 3, "daily 更新为 3 样本");
    assert.equal(recordsAll(storageRoot).length, 3, "records 共 3 条无重复");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- C1-3 镜像 records 签名缓存 ----

test31("镜像 records 缓存：A 追加落盘后 B /trend?days=1 读到新值（缓存失效正确）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c1-mirror-records-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const sid = "sess-mirror-records";
    const now = new Date();
    const today10 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 30, 0).getTime();
    const ctxA = makeRouteCaptureCtx();
    apply(ctxA, { storageRoot, sessionsRoot }); // A 持锁写者
    const ctxB = makeRouteCaptureCtx();
    apply(ctxB, { storageRoot, sessionsRoot }); // B 抢锁失败降级只读镜像
    const trendB = ctxB.routes.find((r) => r.path === TREND_URL);
    const trendUrl = `${TREND_URL}?days=1`;
    const getTrendB = async () => JSON.parse((await callRoute(trendB, "GET", trendUrl)).body);
    const totalOf = (payload) => payload.points.reduce((acc, point) => acc + point.total, 0);

    // A live 一条今日记录（appendFileSync 同步落盘；B 走镜像路径应能读到）
    ctxA.handlers["session/event"]({ id: sid }, msgEvent(sid, 1, 1, 100, today10));
    const trend1 = await getTrendB();
    assert.equal(totalOf(trend1), 110, "镜像首次 /trend?days=1 读到 A 当日落盘的记录 110");
    assert.equal(trend1.points[10].byModel["prov/m1"], 110, "镜像读到当日模型桶（10 时 prov/m1=110）");

    // 同日重复请求：records 文件签名未变 → 复用缓存，不再全量读流水
    const isRecordsFile = (file) => file.startsWith(storageRoot) && /records-\d{4}-\d{2}\.jsonl$/.test(file);
    const warm = await countReadFileCalls(isRecordsFile, async () => totalOf(await getTrendB()));
    assert.equal(warm.matched.length, 0, `records 签名未变时不再全量读流水（实际读 ${warm.matched.length} 次）`);
    assert.equal(warm.value, 110, "缓存命中值仍为 110");

    // A 同日再追加一条落盘（文件 size 增长）→ B 下一次请求缓存失效并读到新值
    ctxA.handlers["session/event"]({ id: sid }, msgEvent(sid, 2, 2, 300, today10 + 60000));
    const fresh = await countReadFileCalls(isRecordsFile, async () => totalOf(await getTrendB()));
    assert.ok(fresh.matched.length > 0, "records 文件变化后缓存失效重读");
    assert.equal(fresh.value, 110 + 310, "镜像下一次 /trend?days=1 读到新值 420（不冻结）");
    const trend2 = await getTrendB();
    assert.equal(trend2.points[10].byModel["prov/m1"], 420, "同日同时段模型桶合并为 420");

    for (const dispose of ctxA.disposers) await dispose();
    for (const dispose of ctxB.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- C2-1 回填 marker 按批落盘 ----

test31("回填 marker 按批落盘：多会话跨批阈值只写少量次，done/mtimes/watermarks 完整且 records 无重复", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c2-batch-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const FRESH = 24; // > MARKER_FLUSH_EVERY(16)：强制至少一次中途批量 flush + 终态 flush
    const doneOnlySid = "sess-doneonly-batch";
    const emptySid = "sess-empty-batch";
    let expectedInput = 0;
    for (let i = 0; i < FRESH; i += 1) {
      const sid = `sess-batch-${String(i).padStart(2, "0")}`;
      const in1 = 100 + i * 10;
      const in2 = 200 + i * 10;
      expectedInput += in1 + in2;
      writeSessionFile(sessionsRoot, ws, sid, [
        { type: "session", version: 4, id: sid, createdAt: T0 + i * 3000 },
        msgEvent(sid, 1, 1, in1, T0 + i * 3000),
        msgEvent(sid, 2, 2, in2, T0 + i * 3000 + 1000),
      ]);
    }
    // v1 形态 done-only 会话：走 bootstrap 分支（只记基线水位 + mtime，不 append）
    writeSessionFile(sessionsRoot, ws, doneOnlySid, [
      { type: "session", version: 4, id: doneOnlySid, createdAt: T0 },
      msgEvent(doneOnlySid, 1, 1, 999, T0),
      msgEvent(doneOnlySid, 2, 2, 999, T0 + 10),
    ]);
    // 0 事件空会话：走空会话分支（done + 基线水位 0 + mtime）
    writeSessionFile(sessionsRoot, ws, emptySid, []);
    mkdirSync(storageRoot, { recursive: true });
    writeFileSync(join(storageRoot, "backfill-marker.json"), JSON.stringify({ done: [doneOnlySid], updatedAt: 1 }));

    const totalSessions = FRESH + 2;
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const { count: markerWrites, value: final } = await countMarkerWrites(() => kickAutoBackfill(ctx));
    assert.equal(final.running, false, "回填完成");
    assert.equal(final.records, FRESH * 2, "回填 records 数 = 24 个全新会话 × 2 条（bootstrap/空会话不 append）");
    assert.ok(markerWrites >= 1, "marker 至少落盘一次（终态）");
    assert.ok(markerWrites <= 4, `26 个会话的 marker 应批量落盘（实际 ${markerWrites} 次；逐会话写会 ≥26 次）`);

    const records = recordsAll(storageRoot);
    assert.equal(records.length, FRESH * 2, "records 总数等于全部新事件数（无重复）");
    const pairs = new Set(records.map((r) => `${r.sessionId}:${r.seq}`));
    assert.equal(pairs.size, FRESH * 2, "每条 (sessionId,seq) 唯一");
    const totalInput = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(totalInput, expectedInput, "总 token 等于全部事件之和");

    const marker = JSON.parse(readFileSync(join(storageRoot, "backfill-marker.json"), "utf8"));
    assert.equal(marker.done.length, totalSessions, "done 含全部会话（新会话 + done-only + 空会话）且无重复");
    assert.equal(new Set(marker.done).size, totalSessions, "done 无重复项");
    assert.equal(Object.keys(marker.mtimes ?? {}).length, totalSessions, "mtimes 覆盖全部会话");
    for (let i = 0; i < FRESH; i += 1) {
      const sid = `sess-batch-${String(i).padStart(2, "0")}`;
      assert.equal(marker.done.includes(sid), true, `done 含 ${sid}`);
      assert.equal(Number.isFinite(Number(marker.mtimes?.[sid])), true, `mtimes 含 ${sid}`);
      assert.equal(Object.prototype.hasOwnProperty.call(marker.watermarks ?? {}, sid), false, `正常全折会话 ${sid} 不写 bootstrap 水位`);
    }
    assert.equal(Number(marker.watermarks?.[doneOnlySid]), 2, "done-only 会话 bootstrap 基线水位 = 文件末尾 seq 2");
    assert.equal(marker.done.includes(doneOnlySid), true, "done-only 会话保留在 done");
    assert.equal(Number.isFinite(Number(marker.mtimes?.[doneOnlySid])), true, "done-only 会话写 mtime 哨兵");
    assert.equal(Number(marker.watermarks?.[emptySid]), 0, "空会话基线水位 0");
    assert.equal(marker.done.includes(emptySid), true, "空会话进入 done");
    assert.equal(Number.isFinite(Number(marker.mtimes?.[emptySid])), true, "空会话写 mtime 哨兵");
    assert.equal(records.some((r) => r.sessionId === doneOnlySid || r.sessionId === emptySid), false, "bootstrap/空会话不产生 record");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("回填按批落盘后中途 dispose：marker 不逐会话写，新实例补齐全部且无双计", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c2-middispose-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const COUNT = 40;
    const EVENTS = 6;
    const expectedPairs = COUNT * EVENTS;
    let expectedInput = 0;
    for (let i = 0; i < COUNT; i += 1) {
      const sid = `sess-bdis-${String(i).padStart(2, "0")}`;
      const events = [{ type: "session", version: 4, id: sid, createdAt: T0 + i * 5000 }];
      for (let k = 1; k <= EVENTS; k += 1) {
        const input = 100 + i * 10 + k;
        expectedInput += input;
        events.push(msgEvent(sid, k, k, input, T0 + i * 5000 + k * 1000));
      }
      writeSessionFile(sessionsRoot, ws, sid, events);
    }
    const markerPath = join(storageRoot, "backfill-marker.json");
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const summary = ctx.routes.find((r) => r.path === SUMMARY_URL);
    const statusRoute = ctx.routes.find((r) => r.path === STATUS_URL);
    let observed = null;
    const { count: markerWrites } = await countMarkerWrites(async () => {
      assert.equal((await callRoute(summary, "GET", SUMMARY_URL)).status, 200, "首个 GET 触发懒回填");
      for (let i = 0; i < 800; i += 1) {
        const status = JSON.parse((await callRoute(statusRoute, "GET", STATUS_URL)).body);
        if (status.scanned >= 4) {
          observed = status;
          break;
        }
        await sleep(1);
      }
      // 卸载：等待当前任务在让出边界停下（dispose 兜底落盘一次 marker）
      for (const dispose of ctx.disposers) await dispose();
    });
    assert.ok(observed !== null, "观察到至少一次让出（scanned>=4）");
    assert.equal(observed.running, true, "观测时回填仍在进行中");
    const afterDispose = recordsAll(storageRoot);
    assert.ok(afterDispose.length > 0, "让出前已处理的会话已落盘");
    assert.ok(afterDispose.length < expectedPairs, "中途停止：未补齐全部记录");
    assert.ok(markerWrites <= 4, `中途 marker 不逐会话落盘（实际 ${markerWrites} 次；逐会话写会随已处理会话线性增长）`);
    // 批量窗口内 marker.done 允许滞后于已落盘会话：正确性由 records 真源撑住（每条带 seq）
    const markerMid = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, "utf8")) : { done: [] };
    assert.ok(new Set(markerMid.done ?? []).size < COUNT, "中途 marker.done 未包含全部会话");

    // 新实例重新回填：补齐全部且无双计
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const final = await kickAutoBackfill(ctx2);
    assert.equal(final.running, false, "新实例回填完成");
    const records = recordsAll(storageRoot);
    assert.equal(records.length, expectedPairs, `新实例补齐后共 ${expectedPairs} 条（未逐会话落 marker 不造成重复计数）`);
    const pairs = new Set(records.map((r) => `${r.sessionId}:${r.seq}`));
    assert.equal(pairs.size, expectedPairs, "每条 (sessionId,seq) 唯一");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, expectedInput, "总量等于全部事件之和");
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.equal(new Set(marker.done).size, COUNT, "终态 done 覆盖全部会话");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("回填期 append 失败会话不进 marker.done：多会话混合场景（失败 sid 不漏进 done）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c2-appendfail-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const FAIL = 10;
    const OK = 10;
    // 失败组事件落在 2026-02：records-2026-02.jsonl 被同名目录占位 → append 全失败
    mkdirSync(join(storageRoot, "records-2026-02.jsonl"), { recursive: true });
    const T_FAIL = new Date(2026, 1, 10, 10, 0, 0).getTime(); // 2026-02-10 本地
    for (let i = 0; i < FAIL; i += 1) {
      const sid = `sess-a-fail-${String(i).padStart(2, "0")}`;
      writeSessionFile(sessionsRoot, ws, sid, [
        { type: "session", version: 4, id: sid, createdAt: T_FAIL + i * 1000 },
        msgEvent(sid, 1, 1, 500 + i, T_FAIL + i * 1000),
        msgEvent(sid, 2, 2, 600 + i, T_FAIL + i * 1000 + 500),
      ]);
    }
    let expectedInput = 0;
    for (let i = 0; i < OK; i += 1) {
      const sid = `sess-b-ok-${String(i).padStart(2, "0")}`;
      const in1 = 100 + i;
      const in2 = 200 + i;
      expectedInput += in1 + in2;
      writeSessionFile(sessionsRoot, ws, sid, [
        { type: "session", version: 4, id: sid, createdAt: T0 + i * 1000 },
        msgEvent(sid, 1, 1, in1, T0 + i * 1000),
        msgEvent(sid, 2, 2, in2, T0 + i * 1000 + 500),
      ]);
    }
    const ctx = makeMockCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const final = await kickAutoBackfill(ctx);
    assert.equal(final.records, OK * 2, "只有成功组落盘");
    assert.equal(final.backfilled, FAIL + OK, "失败组也计入已扫描完成（原有口径不变）");
    // records-2026-02.jsonl 是被目录占位的失败目标，只能读成功组所在的 2026-01 流水
    const records = readFileSync(join(storageRoot, "records-2026-01.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    assert.equal(records.length, OK * 2, "records 全为成功组");
    assert.equal(records.every((r) => r.sessionId.startsWith("sess-b-ok-")), true, "失败组零 record");
    const total = records.reduce((acc, r) => acc + r.usage.uncachedInputTokens, 0);
    assert.equal(total, expectedInput, "成功组总账正确");
    const marker = JSON.parse(readFileSync(join(storageRoot, "backfill-marker.json"), "utf8"));
    for (let i = 0; i < FAIL; i += 1) {
      const sid = `sess-a-fail-${String(i).padStart(2, "0")}`;
      assert.equal(marker.done.includes(sid), false, `append 失败会话 ${sid} 不进 marker.done`);
      assert.equal(Number.isFinite(Number(marker.mtimes?.[sid])), false, `append 失败会话 ${sid} 不写 mtime 哨兵`);
      assert.equal(Number.isFinite(Number(marker.watermarks?.[sid])), false, `append 失败会话 ${sid} 不写水位`);
    }
    for (let i = 0; i < OK; i += 1) {
      const sid = `sess-b-ok-${String(i).padStart(2, "0")}`;
      assert.equal(marker.done.includes(sid), true, `成功会话 ${sid} 进入 marker.done`);
    }
    assert.equal(marker.done.length, OK, "done 只含成功组");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- C2-2 共享日聚合 reducer + seenTurns 水合 + turnKey 统一 ----

test31("重启后同 session 同 turn 新 step 不重复计 turns（dailyEntry 冷加载水合 seenTurns）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c2-hydrate-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const ws = "--ws--";
    const sid = "sess-turns-hydrate";
    const dayFile = join(storageRoot, "daily", `${isoLocal(T0)}.json`);
    writeSessionFile(sessionsRoot, ws, sid, [
      { type: "session", version: 4, id: sid, createdAt: T0 },
      msgEvent(sid, 1, 1, 100, T0), // turn=1 step=1
    ]);
    const ctx1 = makeMockCtx();
    apply(ctx1, { storageRoot, sessionsRoot });
    await kickAutoBackfill(ctx1);
    for (const dispose of ctx1.disposers) await dispose(); // 刷盘并释放锁（模拟重启）
    const day1 = JSON.parse(readFileSync(dayFile, "utf8"));
    assert.equal(day1.byModel["prov/m1"].turns, 1, "首轮回填：turn=1 计 1 轮");
    assert.equal(day1.byModel["prov/m1"].samples, 1, "首轮回填 1 样本");

    // 重启（新进程 fold 状态为空）：同 session 同 turn=1 的新 step=2 产生 kind=add 记录
    const ctx2 = makeRouteCaptureCtx();
    apply(ctx2, { storageRoot, sessionsRoot });
    const step2Event = msgEvent(sid, 2, 1, 200, T0 + 1000);
    step2Event.data.step = 2;
    ctx2.handlers["session/event"]({ id: sid }, step2Event);
    const recordsAfterLive = recordsAll(storageRoot);
    assert.equal(recordsAfterLive.length, 2, "live 新增 1 条记录");
    const liveRecord = recordsAfterLive[1];
    assert.equal(liveRecord.sessionId, sid);
    assert.equal(liveRecord.turn, 1);
    assert.equal(liveRecord.step, 2);
    assert.equal(liveRecord.kind, "add", "新进程 fold 状态为空 → 新 step 为 add（正是重复计轮诱因）");

    // 触发一次路由 GET：consistentDailies flush 落盘
    const summaryRoute = ctx2.routes.find((r) => r.path === SUMMARY_URL);
    const summary = JSON.parse((await callRoute(summaryRoute, "GET", SUMMARY_URL)).body);
    assert.equal(summary.totalTokens, 110 + 210, "tokens 正确包含两条记录之和");
    await waitBackfillIdle(ctx2);
    const day2 = JSON.parse(readFileSync(dayFile, "utf8"));
    assert.equal(day2.byModel["prov/m1"].turns, 1, "同 (sessionId,turn) 重启后新 step 不重复计 turns（修复前为 2）");
    assert.equal(day2.byModel["prov/m1"].samples, 2, "两条记录均入采样");
    assert.equal(day2.byModel["prov/m1"].uncachedInputTokens, 300, "输入桶为两条之和");
    assert.equal(day2.byModel["prov/m1"].outputTokens, 20, "输出桶为两条之和");
    assert.equal(day2.byHour[10], 320, "byHour 10 时槽为两条之和");
    for (const dispose of ctx2.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test31("live 增量日聚合与 rebuildDaily 同源一致（防双轨漂移回归）", async () => {
  const root = mkdtempSync(join(tmpdir(), "dus-c2-live-eq-"));
  try {
    const storageRoot = join(root, "stats");
    const sessionsRoot = join(root, "sessions");
    const sid = "sess-live-eq";
    const ctx = makeRouteCaptureCtx();
    apply(ctx, { storageRoot, sessionsRoot });
    const send = (event) => ctx.handlers["session/event"]({ id: sid }, event);
    const mk = (seq, turn, step, input, model, time) => ({
      type: "assistant/message",
      seq,
      time,
      data: { turn, step, message: { source: { kind: "model", provider: "prov", model } }, usage: { inputTokens: input, outputTokens: 10, totalTokens: input + 10 } },
    });
    send(mk(1, 1, 1, 100, "m1", T0));
    send(mk(2, 1, 1, 160, "m1", T0 + 1000)); // 同键替换 → replace +60
    send(mk(3, 1, 2, 200, "m2", T0 + 2000)); // 同轮换模型 → add，不重复计轮
    send(mk(4, 2, 1, 300, "m1", T0 + 3000)); // 新轮
    const summaryRoute = ctx.routes.find((r) => r.path === SUMMARY_URL);
    await callRoute(summaryRoute, "GET", SUMMARY_URL);
    await waitBackfillIdle(ctx);
    const date = isoLocal(T0);
    const liveDaily = JSON.parse(readFileSync(join(storageRoot, "daily", `${date}.json`), "utf8"));
    const records = recordsAll(storageRoot).filter((r) => isoLocal(r.time) === date);
    assert.equal(records.length, 4, "4 条 live 记录（add/replace 混合）");
    assert.deepEqual(liveDaily, rebuildDaily(records, date), "live 日聚合与 rebuildDaily(records) 逐字段一致");
    assert.equal(liveDaily.byModel["prov/m1"].turns, 2, "m1 turns=2（turn1 首见于 m1、turn2 首见于 m1）");
    assert.equal(liveDaily.byModel["prov/m2"].turns, 0, "同轮换模型不重复计轮");
    for (const dispose of ctx.disposers) await dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
