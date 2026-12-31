// aggregate 层测试：rebuildDaily / summarize / heatmapDays / trendPoints / modelShares 的形状与口径。
// 本层纯同步无 IO，用例全部本地时区构造时间戳（不依赖运行机器的时区偏移）。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addDaysIso,
  applyRecordToDaily,
  emptyDaily,
  emptyModelSlot,
  heatmapDays,
  isoOf,
  modelShares,
  rebuildDaily,
  summarize,
  trendPoints,
  turnKeyOf,
} from "../lib/aggregate.js";

const D0 = "2026-10-01";

/** 本地时区构造某日某时的毫秒时间戳。 */
function ms(dateIso, hour = 0, minute = 0) {
  const [y, m, d] = dateIso.split("-").map(Number);
  return new Date(y, m - 1, d, hour, minute, 0, 0).getTime();
}

/** 造一条SPEC §3 形状的 record；usage 四桶按 [uncachedInput, output, cacheRead, cacheWrite] 给。 */
function rec({ date = D0, hour = 0, minute = 0, sid = "s1", provider = "deepseek", model = "deepseek-chat", turn = 1, step = 1, kind = "add", usage = [100, 200, 0, 0] }) {
  return {
    time: ms(date, hour, minute),
    sessionId: sid,
    provider,
    model,
    turn,
    step,
    kind,
    usage: { uncachedInputTokens: usage[0], outputTokens: usage[1], cacheReadTokens: usage[2], cacheWriteTokens: usage[3] },
  };
}

/** 快速造某日 daily：specs = [[provider, model, uncached, output, cacheRead, cacheWrite], ...]，每条一个独立会话。 */
function makeDaily(date, specs) {
  const records = specs.map(([provider, model, u, o, cr, cw], i) =>
    rec({ date, hour: 8 + i, sid: `s-${i}`, provider, model, turn: 1, usage: [u ?? 0, o ?? 0, cr ?? 0, cw ?? 0] }),
  );
  return rebuildDaily(records, date);
}

test("日期小工具：isoOf 本地语义 + addDaysIso 跨月跨年", { timeout: 5000 }, () => {
  assert.equal(isoOf(ms("2026-10-03", 23, 59)), "2026-10-03");
  assert.equal(isoOf(ms("2026-01-01", 0)), "2026-01-01");
  assert.equal(addDaysIso("2026-10-01", -1), "2026-09-30");
  assert.equal(addDaysIso("2026-09-30", 1), "2026-10-01");
  assert.equal(addDaysIso("2026-12-31", 1), "2027-01-01");
  assert.equal(addDaysIso("2026-10-03", -7), "2026-09-26");
});

test("emptyDaily：SPEC §4 形状逐字段", { timeout: 5000 }, () => {
  assert.deepEqual(emptyDaily("2026-10-03"), {
    version: 1,
    date: "2026-10-03",
    byModel: {},
    byHour: new Array(24).fill(0),
    sessions: {},
  });
});

test("emptyModelSlot：六字段形状且每次返回独立对象", { timeout: 5000 }, () => {
  const a = emptyModelSlot();
  assert.deepEqual(a, {
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    samples: 0,
    turns: 0,
  });
  const b = emptyModelSlot();
  assert.notEqual(a, b, "每次调用返回新对象（不能共享可变槽）");
  a.samples += 1;
  assert.equal(b.samples, 0, "改一个槽不影响另一个");
});

test("turnKeyOf：同 (sessionId,turn) 跨模型/step/kind 同键，不同 session 或 turn 异键", { timeout: 5000 }, () => {
  const base = rec({ hour: 9, sid: "s1", turn: 3, model: "m1" });
  assert.equal(turnKeyOf(base), turnKeyOf(rec({ hour: 9, minute: 1, sid: "s1", turn: 3, model: "m2", step: 2 })), "同 (sessionId,turn) 跨模型/step 同键");
  assert.equal(turnKeyOf(base), turnKeyOf(rec({ hour: 9, minute: 2, sid: "s1", turn: 3, kind: "replace" })), "同 (sessionId,turn) 与 kind 无关");
  assert.notEqual(turnKeyOf(base), turnKeyOf(rec({ sid: "s1", turn: 4 })), "换 turn → 异键");
  assert.notEqual(turnKeyOf(base), turnKeyOf(rec({ sid: "s2", turn: 3 })), "换 session → 异键");
});

test("applyRecordToDaily：按 time 升序逐条应用与 rebuildDaily 逐字段等价（混合 provider/model/session/turn/kind/hour）", { timeout: 5000 }, () => {
  const records = [
    rec({ hour: 23, minute: 30, sid: "s2", provider: "openai", model: "gpt-x", turn: 2, usage: [1, 2, 3, 4] }),
    rec({ hour: 8, sid: "s1", provider: "deepseek", model: "deepseek-chat", turn: 1, step: 1, usage: [100, 20, 5, 0] }),
    rec({ hour: 8, minute: 10, sid: "s1", provider: "deepseek", model: "deepseek-chat", turn: 1, step: 2, usage: [50, 0, 0, 0] }),
    rec({ hour: 9, sid: "s1", provider: "deepseek", model: "deepseek-chat", turn: 1, kind: "replace", usage: [-30, -5, 0, 0] }),
    rec({ hour: 9, minute: 5, sid: "s1", provider: "openai", model: "gpt-x", turn: 1, step: 2, usage: [7, 0, 0, 0] }),
    rec({ hour: 12, minute: 40, sid: "s3", provider: "deepseek", model: "deepseek-chat", turn: 5, usage: [0, 0, 0, 0] }),
    rec({ hour: 12, minute: 45, sid: "s3", provider: "deepseek", model: "deepseek-reasoner", turn: 5, step: 2, usage: [9, 1, 0, 0] }),
    rec({ hour: 0, sid: "s1", provider: "openai", model: "gpt-x", turn: 3, usage: [2, 3, 0, 0] }),
    // 缺桶的畸形 usage：共享 reducer 与 rebuildDaily 同样按 ?? 0 处理（不得产生 NaN）
    { time: ms(D0, 14, 5), sessionId: "s4", provider: "prov", model: "sparse", turn: 1, step: 1, kind: "add", usage: { uncachedInputTokens: 5 } },
  ];
  const rebuilt = rebuildDaily(records, D0);
  const daily = emptyDaily(D0);
  const seenTurns = new Set();
  const sorted = [...records].sort((a, b) => a.time - b.time);
  for (const record of sorted) applyRecordToDaily(daily, record, seenTurns);
  assert.deepEqual(daily, rebuilt);
  assert.equal(Object.values(daily.byModel).reduce((acc, slot) => acc + slot.samples, 0), records.length, "每条记录一次采样");
  assert.equal(daily.byModel["prov/sparse"].uncachedInputTokens, 5, "缺桶按 0 补齐不产生 NaN");
  // daily 与 rebuilt 同源，若两边都算出 NaN 仍会 deepEqual 判等：直接断言缺桶记录的整槽确定值
  assert.deepEqual(daily.byModel["prov/sparse"], {
    uncachedInputTokens: 5,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    samples: 1,
    turns: 1,
  });
  assert.equal(Number.isFinite(daily.byHour[14]), true, "缺桶记录的小时桶为有限数（非 NaN）");
});

test("applyRecordToDaily：同 (sessionId,turn) 跨模型/多 step 只计一次 turns，不同 turn/会话各计一次", { timeout: 5000 }, () => {
  const daily = emptyDaily(D0);
  const seen = new Set();
  applyRecordToDaily(daily, rec({ hour: 9, sid: "s1", turn: 1, model: "m1", step: 1, usage: [10, 0, 0, 0] }), seen);
  applyRecordToDaily(daily, rec({ hour: 9, minute: 1, sid: "s1", turn: 1, model: "m1", step: 2, usage: [20, 0, 0, 0] }), seen);
  applyRecordToDaily(daily, rec({ hour: 9, minute: 2, sid: "s1", turn: 1, model: "m2", step: 1, usage: [30, 0, 0, 0] }), seen);
  applyRecordToDaily(daily, rec({ hour: 9, minute: 3, sid: "s1", turn: 2, model: "m1", step: 1, usage: [40, 0, 0, 0] }), seen);
  applyRecordToDaily(daily, rec({ hour: 9, minute: 4, sid: "s2", turn: 1, model: "m1", step: 1, usage: [50, 0, 0, 0] }), seen);
  applyRecordToDaily(daily, rec({ hour: 9, minute: 5, sid: "s2", turn: 1, model: "m1", kind: "replace", usage: [-5, 0, 0, 0] }), seen);
  const m1 = daily.byModel["deepseek/m1"];
  const m2 = daily.byModel["deepseek/m2"];
  assert.equal(m1.turns, 3, "s1/turn1 首见 + s1/turn2 + s2/turn1；同轮 step2 与 replace 不加");
  assert.equal(m2.turns, 0, "同轮换模型：轮次记在首见模型名下，不重复计");
  assert.equal(m1.samples, 5, "m1 五条记录（含 replace）");
  assert.equal(m2.samples, 1, "m2 一条记录");
  assert.equal(seen.size, 3, "seenTurns 同步记录 3 个首见 (sid,turn)");
  assert.equal(seen.has(turnKeyOf(rec({ sid: "s1", turn: 1 }))), true);
});

test("applyRecordToDaily：已水合的 seenTurns 命中同轮 add 不重复计 turns", { timeout: 5000 }, () => {
  const daily = emptyDaily(D0);
  const seen = new Set([turnKeyOf(rec({ sid: "s1", turn: 1 }))]);
  applyRecordToDaily(daily, rec({ hour: 9, sid: "s1", turn: 1, step: 2, usage: [50, 0, 0, 0] }), seen);
  assert.equal(daily.byModel["deepseek/deepseek-chat"].turns, 0, "冷加载水合已含该轮：新 add 不重复计轮");
  assert.equal(daily.byModel["deepseek/deepseek-chat"].samples, 1, "样本仍照常计数");
  assert.equal(seen.size, 1, "去重集不扩张");
});

test("rebuildDaily：空输入 = emptyDaily", { timeout: 5000 }, () => {
  assert.deepEqual(rebuildDaily([], D0), emptyDaily(D0));
});

test("rebuildDaily：add+replace 混合求和，负桶值自然抵消", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 9, turn: 1, usage: [100, 200, 50, 30] }),
      rec({ hour: 9, minute: 1, turn: 1, kind: "replace", usage: [-40, -60, -50, -30] }),
      rec({ hour: 9, minute: 2, turn: 1, kind: "replace", usage: [10, 10, 5, 5] }),
    ],
    D0,
  );
  const slot = daily.byModel["deepseek/deepseek-chat"];
  assert.deepEqual(
    { u: slot.uncachedInputTokens, o: slot.outputTokens, r: slot.cacheReadTokens, w: slot.cacheWriteTokens },
    { u: 70, o: 150, r: 5, w: 5 },
  );
  assert.equal(slot.samples, 3); // add/replace 都是一次采样观测
  assert.equal(slot.turns, 1); // 同一轮：首见 add 计 1，replace 不计
  assert.equal(daily.byHour[9], 230); // 380 - 180 + 30
});

test("rebuildDaily：turns 去重——同 sid+turn 两条 add 只计 1，跨 sid/轮各计", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 9, sid: "s1", turn: 3, step: 1, usage: [10, 0, 0, 0] }),
      rec({ hour: 9, minute: 1, sid: "s1", turn: 3, step: 2, usage: [20, 0, 0, 0] }), // 同 sid+turn 第二条 add
      rec({ hour: 9, minute: 2, sid: "s1", turn: 3, step: 2, kind: "replace", usage: [-5, 0, 0, 0] }), // replace 不计轮
      rec({ hour: 9, minute: 3, sid: "s2", turn: 3, usage: [7, 0, 0, 0] }), // 换 sid → 新轮
      rec({ hour: 9, minute: 4, sid: "s2", turn: 4, usage: [8, 0, 0, 0] }), // 换 turn → 新轮
    ],
    D0,
  );
  assert.equal(daily.byModel["deepseek/deepseek-chat"].turns, 3);
});

test("rebuildDaily：同轮换模型——轮次记在首见模型名下，全局去重", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 9, sid: "s1", turn: 1, model: "deepseek-chat", usage: [10, 0, 0, 0] }),
      rec({ hour: 9, minute: 1, sid: "s1", turn: 1, model: "deepseek-reasoner", usage: [5, 0, 0, 0] }),
    ],
    D0,
  );
  assert.equal(daily.byModel["deepseek/deepseek-chat"].turns, 1);
  assert.equal(daily.byModel["deepseek/deepseek-reasoner"].turns, 0);
});

test("rebuildDaily：byHour 恒 24 槽，各小时四桶总和", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 0, usage: [10, 0, 0, 0] }),
      rec({ hour: 8, usage: [0, 20, 0, 0] }),
      rec({ hour: 23, usage: [0, 0, 5, 5] }),
    ],
    D0,
  );
  assert.equal(daily.byHour.length, 24);
  const expected = new Array(24).fill(0);
  expected[0] = 10;
  expected[8] = 20;
  expected[23] = 10;
  assert.deepEqual(daily.byHour, expected);
});

test("rebuildDaily：sessions first/last 取自乱序输入的最小/最大 time", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 12, sid: "a", usage: [1, 0, 0, 0] }),
      rec({ hour: 9, sid: "a", usage: [1, 0, 0, 0] }),
      rec({ hour: 10, sid: "b", usage: [1, 0, 0, 0] }),
    ],
    D0,
  );
  assert.deepEqual(daily.sessions, {
    a: { firstMs: ms(D0, 9), lastMs: ms(D0, 12) },
    b: { firstMs: ms(D0, 10), lastMs: ms(D0, 10) },
  });
});

test("summarize：峰值日选取 / totalTokens 全期和 / since 数据起点", { timeout: 5000 }, () => {
  const dailies = [
    makeDaily("2026-10-01", [["deepseek", "deepseek-chat", 60, 40, 0, 0]]), // 100
    makeDaily("2026-10-02", [["deepseek", "deepseek-chat", 400, 100, 0, 0]]), // 500 峰值
    makeDaily("2026-10-03", [["deepseek", "deepseek-chat", 150, 50, 0, 0]]), // 200
  ];
  const summary = summarize(dailies, "2026-10-03");
  assert.equal(summary.totalTokens, 800);
  assert.deepEqual(summary.peakDay, { date: "2026-10-02", tokens: 500 });
  assert.equal(summary.since, "2026-10-01");
});

test("summarize：longestChatMs 按 (sessionId, date) 取最大跨度", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 10, sid: "s1", usage: [1, 0, 0, 0] }),
      rec({ hour: 10, minute: 5, sid: "s1", usage: [1, 0, 0, 0] }), // 5 分钟
      rec({ hour: 11, sid: "s2", usage: [1, 0, 0, 0] }),
      rec({ hour: 11, minute: 10, sid: "s2", usage: [1, 0, 0, 0] }), // 10 分钟 ← 最大
    ],
    D0,
  );
  const span5 = ms(D0, 10, 5) - ms(D0, 10); // 期望值用同一时钟算，避免机器夏令时偏移
  const span10 = ms(D0, 11, 10) - ms(D0, 11);
  assert.equal(summarize([daily], "2026-10-03").longestChatMs, span10);
  assert.ok(span10 > span5);
});

test("summarize：streak 三态——今天有 / 今天没有但昨天有 / 断档", { timeout: 5000 }, () => {
  // 今天有：从今天往回连续数（含今天）
  const hasToday = [
    makeDaily("2026-10-01", [["d", "m", 10, 0, 0, 0]]),
    makeDaily("2026-10-02", [["d", "m", 10, 0, 0, 0]]),
    makeDaily("2026-10-03", [["d", "m", 10, 0, 0, 0]]),
  ];
  assert.equal(summarize(hasToday, "2026-10-03").currentStreakDays, 3);
  // 今天没有：从昨天往回数
  const noToday = [hasToday[0], hasToday[1]];
  assert.equal(summarize(noToday, "2026-10-03").currentStreakDays, 2);
  // 断档：昨天往前有空档，只剩今天孤点
  const gap = [makeDaily("2026-09-30", [["d", "m", 10, 0, 0, 0]]), hasToday[2]];
  const summary = summarize(gap, "2026-10-03");
  assert.equal(summary.currentStreakDays, 1);
  assert.equal(summary.longestStreakDays, 1);
});

test("summarize：longestStreak 可大于 current（历史最长段在今天之前）", { timeout: 5000 }, () => {
  const dailies = [
    makeDaily("2026-09-30", [["d", "m", 10, 0, 0, 0]]),
    makeDaily("2026-10-01", [["d", "m", 10, 0, 0, 0]]), // 09-30..10-01 连续 2 天
    makeDaily("2026-10-03", [["d", "m", 10, 0, 0, 0]]), // 10-02 断档
  ];
  const summary = summarize(dailies, "2026-10-03");
  assert.equal(summary.currentStreakDays, 1);
  assert.equal(summary.longestStreakDays, 2);
});

test("summarize：空数据形状逐字段断言", { timeout: 5000 }, () => {
  assert.deepEqual(summarize([], "2026-10-03"), {
    since: "2026-10-03",
    totalTokens: 0,
    peakDay: null,
    longestChatMs: 0,
    currentStreakDays: 0,
    longestStreakDays: 0,
  });
});

test("heatmapDays：since 过滤 + tokens/turns 口径 + 含 0 日 + 不给 since 全量升序", { timeout: 5000 }, () => {
  const d1 = rebuildDaily(
    [
      rec({ date: "2026-10-01", hour: 9, sid: "s1", turn: 1, usage: [10, 20, 3, 2] }), // 35
      rec({ date: "2026-10-01", hour: 10, sid: "s1", turn: 2, usage: [1, 1, 0, 0] }), // 2 → 37
    ],
    "2026-10-01",
  );
  const d2 = rebuildDaily([rec({ date: "2026-10-02", hour: 9, sid: "s2", turn: 5, usage: [5, 5, 0, 0] })], "2026-10-02");
  const d3 = rebuildDaily([rec({ date: "2026-10-03", hour: 9, sid: "s3", turn: 1, usage: [0, 0, 0, 0] })], "2026-10-03");

  const full = heatmapDays([d3, d1, d2]); // 乱序输入
  assert.deepEqual(full.days.map((d) => d.date), ["2026-10-01", "2026-10-02", "2026-10-03"]);
  assert.deepEqual(full.days[0], { date: "2026-10-01", tokens: 37, turns: 2 });

  const windowed = heatmapDays([d1, d2, d3], "2026-10-02");
  assert.deepEqual(windowed.days.map((d) => d.date), ["2026-10-02", "2026-10-03"]);
  // 0 用量但有档的日照常返回（SPEC「含 0 日」）；usage 全零的 add 也算一次首见轮——turns 口径独立于 tokens 是否为 0
  assert.deepEqual(windowed.days[1], { date: "2026-10-03", tokens: 0, turns: 1 });
});

test("trendPoints：days=7 窗口只含窗口内日期，窗口内缺档补零点", { timeout: 5000 }, () => {
  const dailies = [
    makeDaily("2026-09-25", [["deepseek", "deepseek-chat", 999, 0, 0, 0]]), // 窗口外，不得出现
    makeDaily("2026-09-27", [["deepseek", "deepseek-chat", 10, 20, 0, 0]]),
    // 09-28..10-02 无档 → 补零点
    makeDaily("2026-10-03", [["deepseek", "deepseek-chat", 1, 2, 3, 4]]),
  ];
  const res = trendPoints(dailies, 7, undefined, "2026-10-03");
  assert.equal(res.granularity, "day");
  assert.deepEqual(
    res.points.map((p) => p.date),
    ["2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03"],
  );
  assert.equal(res.points[0].total, 30);
  assert.deepEqual(res.points[1], { date: "2026-09-28", byModel: {}, total: 0 });
  assert.equal(res.points[6].total, 10);
});

test("trendPoints：days=1 恒 24 点，label 逐个断言，无 records 时 total 退回 byHour", { timeout: 5000 }, () => {
  const daily = rebuildDaily(
    [
      rec({ hour: 0, usage: [5, 0, 0, 0] }),
      rec({ hour: 23, usage: [0, 7, 0, 0] }),
    ],
    D0,
  );
  const res = trendPoints([daily], 1); // 不传 todayIso → 窗口锚定输入里的最新日期
  assert.equal(res.granularity, "hour");
  assert.equal(res.points.length, 24);
  for (let hour = 0; hour < 24; hour++) assert.equal(res.points[hour].label, `${hour}时`);
  assert.equal(res.points[0].total, 5);
  assert.equal(res.points[23].total, 7);
  assert.equal(res.points[12].total, 0);
  assert.deepEqual(res.points[0].byModel, {}); // 没有 records 级数据 → byModel 只能为空
});

test("trendPoints：days=1 带当日 records 时 byModel 按模型×小时聚合，total 与 byModel 同源", { timeout: 5000 }, () => {
  const dayRecords = [
    rec({ hour: 9, sid: "s1", turn: 1, provider: "deepseek", model: "deepseek-chat", usage: [10, 20, 0, 0] }),
    rec({ hour: 9, minute: 30, sid: "s1", turn: 2, provider: "openai", model: "gpt-x", usage: [1, 2, 3, 4] }),
    rec({ hour: 10, sid: "s2", turn: 1, provider: "deepseek", model: "deepseek-chat", usage: [100, 0, 0, 0] }),
  ];
  const res = trendPoints([rebuildDaily(dayRecords, D0)], 1, dayRecords, D0);
  assert.deepEqual(res.points[9].byModel, { "deepseek/deepseek-chat": 30, "openai/gpt-x": 10 });
  assert.equal(res.points[9].total, 40); // total === ΣbyModel（同源，不和 byHour 混算）
  assert.deepEqual(res.points[10].byModel, { "deepseek/deepseek-chat": 100 });
  assert.deepEqual(res.points[5].byModel, {});
  assert.equal(res.points[5].total, 0);
});

test("modelShares：tokens 降序 + key 拆 provider/model + 窗口外不计入", { timeout: 5000 }, () => {
  const dailies = [
    makeDaily("2026-09-20", [["deepseek", "deepseek-chat", 99999, 0, 0, 0]]), // 窗口外
    makeDaily("2026-10-01", [["deepseek", "deepseek-chat", 80, 20, 0, 0]]), // 100
    makeDaily("2026-10-03", [["deepseek", "deepseek-chat", 100, 100, 0, 0], ["openai", "gpt-x", 150, 50, 0, 0]]), // 200 / 200
  ];
  const res = modelShares(dailies, 7, "2026-10-03");
  assert.equal(res.total, 500);
  assert.deepEqual(
    res.models.map((m) => m.key),
    ["deepseek/deepseek-chat", "openai/gpt-x"], // 300 > 200，降序
  );
  assert.deepEqual(res.models[0], { key: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat", tokens: 300, share: 0.6 });
  assert.equal(res.models[1].provider, "openai");
  assert.equal(res.models[1].model, "gpt-x");
});

test("modelShares：share 各自 0-1 且总和≈1（4 位小数舍入误差内）", { timeout: 5000 }, () => {
  const dailies = [
    makeDaily("2026-10-02", [["a", "m1", 333, 0, 0, 0], ["b", "m2", 333, 0, 0, 0]]),
    makeDaily("2026-10-03", [["a", "m1", 1, 0, 0, 0]]), // 667/334 非整除，逼出舍入
  ];
  const res = modelShares(dailies, 7, "2026-10-03");
  const sum = res.models.reduce((acc, m) => acc + m.share, 0);
  for (const model of res.models) {
    assert.ok(model.share > 0 && model.share <= 1);
    assert.equal(model.share, Math.round((model.tokens / res.total) * 10000) / 10000);
  }
  assert.ok(Math.abs(sum - 1) < 0.001, `share 总和 ${sum} 应≈1`);
});

test("modelShares：超 6 模型不在此层截断——「其他模型」归并是 client（SPEC §6）的职责", { timeout: 5000 }, () => {
  const specs = Array.from({ length: 8 }, (_, i) => [`p${i}`, `m${i}`, 10, 0, 0, 0]);
  const res = modelShares([makeDaily("2026-10-03", specs)], 7, "2026-10-03");
  assert.equal(res.models.length, 8, "聚合层必须全量返回，截断/归并留给渲染层");
  assert.equal(res.models.every((m) => m.tokens > 0), true);
});
