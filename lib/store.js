// dsh-usage-stats — 落盘层（SPEC §3）。
// 目录布局（storageRoot 默认 $DSH_HOME/usage-stats/，缺省 ~/.dsh/usage-stats/；测试注入临时目录）：
//   records-YYYY-MM.jsonl   笔级增量流水：按 record.time 本地月份归文件，一行一条 JSON 追加写
//   daily/YYYY-MM-DD.json   日聚合缓存（aggregate.js 的输入），原子写（tmp+rename）
//   lock                    单写者锁：O_EXCL 创建，写入 pid 与时间戳；持有期间再次获取会抛错
//                           （显式失败，是否降级由调用方决定）；mtime 距今 ≥5min 视为持有者已退出，可接管
//   backfill-marker.json    回填游标 v4 {done:[sid,…], watermarks:{sid:seq}, mtimes:{sid:mtimeMs}, updatedAt}
//                           watermarks 仅表示「bootstrap 基线」：仅由 mtime 标记与空会话
//                           分支写入起点 seq；常规记账水位不写入 marker——records 是唯一数据来源（每条
//                           record 带 seq），水位从 records 推导，live 完全不写 marker
// 写盘纪律：append 写失败不中断宿主事件循环——丢弃该条并内部计数（首条 warn、此后每满
// 连续 10 条升为 error，避免大量重复日志）；读失败按空数据处理但记 warn（可见降级，不静默失败）。
import { utimesSync, 
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const RECORDS_RE = /^records-\d{4}-\d{2}\.jsonl$/;
const DAILY_RE = /^\d{4}-\d{2}-\d{2}\.json$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/; // daily 文件名即日期；同时防止路径注入
const LOCK_STALE_MS = 5 * 60 * 1000;

/** 时间戳 → "YYYY-MM"（本地时区——月轮转与聚合的归档口径必须与用户感知的月份一致）。 */
export function monthOf(timeMs) {
  const date = new Date(timeMs);
  if (Number.isNaN(date.getTime())) throw new Error(`dsh-usage-stats: monthOf 收到非法时间戳 ${String(timeMs)}`);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function normalizeLog(log) {
  // 宿主 logger 可能缺失（独立工具或测试直接运行时）：降级到 console；日志本身不中断主流程
  const wrap = (level, fallback) => (message, error) => {
    try {
      if (log !== void 0 && log !== null && typeof log[level] === "function") log[level](message, error ?? "");
      else fallback(`[dsh-usage-stats] ${message}`, error ?? "");
    } catch {
      /* 日志不中断主流程 */
    }
  };
  return {
    info: wrap("info", console.log),
    warn: wrap("warn", console.warn),
    error: wrap("error", console.error),
  };
}

export function createStore({ storageRoot, log, now } = {}) {
  if (typeof storageRoot !== "string" || storageRoot.length === 0) {
    throw new Error("dsh-usage-stats: storageRoot 必须是非空字符串");
  }
  if (now !== void 0 && typeof now !== "function") throw new Error("dsh-usage-stats: now 必须是函数");
  const logger = normalizeLog(log);
  const clock = now ?? Date.now;
  const lockPath = join(storageRoot, "lock");
  const dailyDir = join(storageRoot, "daily");
  const markerPath = join(storageRoot, "backfill-marker.json");
  let lockHeld = false; // 只标记本实例是否持有；互斥本体由文件系统 O_EXCL 保证
  let consecutiveWriteFailures = 0;

  function assertDate(date) {
    if (typeof date !== "string" || !DATE_RE.test(date)) {
      throw new Error(`dsh-usage-stats: 非法日期 "${String(date)}"（应为 YYYY-MM-DD）`);
    }
  }

  /** 同目录 tmp + rename：rename 同盘原子，半途崩溃最多留 tmp 残片，正本不损。 */
  function atomicWriteJson(target, value) {
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), "utf8");
    renameSync(tmp, target);
  }

  /** 追加一条笔级增量到当月 JSONL。不抛出异常（写失败纪律见文件头）；返回是否落盘成功——
   *  调用方（index.js）据此决定是否推进折叠水位：落盘失败的事件不能标记为已记账。 */
  function append(record) {
    try {
      mkdirSync(storageRoot, { recursive: true });
      const file = join(storageRoot, `records-${monthOf(record?.time)}.jsonl`);
      appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
      if (consecutiveWriteFailures > 0) consecutiveWriteFailures = 0; // 恢复即清零，下次失败重新从首条计
      return true;
    } catch (error) {
      consecutiveWriteFailures += 1;
      if (consecutiveWriteFailures === 1) logger.warn("用量记录写盘失败，丢弃该条", error);
      else if (consecutiveWriteFailures % 10 === 0) logger.error(`用量记录已连续 ${consecutiveWriteFailures} 条写盘失败`, error);
      return false;
    }
  }

  /** 全量流水：文件名月份序 + 文件内行序。缺目录=无记录（首次装载常态，不算失败）。 */
  function readAllRecords() {
    let names;
    try {
      names = readdirSync(storageRoot);
    } catch (error) {
      if (error?.code !== "ENOENT") logger.warn("用量流水目录读取失败，按无记录处理", error);
      return [];
    }
    const records = [];
    for (const name of names.filter((item) => RECORDS_RE.test(item)).sort()) {
      let text;
      try {
        text = readFileSync(join(storageRoot, name), "utf8");
      } catch (error) {
        logger.warn(`用量流水 ${name} 读取失败，按空文件处理`, error);
        continue;
      }
      let lineNo = 0;
      for (const line of text.split("\n")) {
        lineNo += 1;
        const trimmed = line.trim();
        if (trimmed.length === 0) continue; // 末尾换行产生的空行不是坏行
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed === null || typeof parsed !== "object") throw new Error("不是记录对象");
          records.push(parsed);
        } catch (error) {
          // 损坏行是写入中断留下的残迹：跳过且不抛错，但必须记录日志
          logger.warn(`用量流水 ${name} 第 ${lineNo} 行损坏，跳过`, error);
        }
      }
    }
    return records;
  }

  /** 读日聚合缓存；无缓存（含读取失败）返回 null——聚合侧会以 records 全量重建，故 null 是合法的降级结果。 */
  function readDaily(date) {
    assertDate(date);
    let text;
    try {
      text = readFileSync(join(dailyDir, `${date}.json`), "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") logger.warn(`日聚合 ${date} 读取失败，按无缓存处理`, error);
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      logger.warn(`日聚合 ${date} 解析失败，按无缓存处理`, error);
      return null;
    }
  }

  /** 写日聚合缓存。与 append 不同：抛错给调用方（写缓存失败由调用方决定可见降级）。 */
  function writeDaily(date, obj) {
    assertDate(date);
    atomicWriteJson(join(dailyDir, `${date}.json`), obj);
  }

  /** 删除多余的日聚合文件（records 不再覆盖的日期）：ENOENT 视为已删除。 */
  function removeDaily(date) {
    assertDate(date);
    try {
      rmSync(join(dailyDir, `${date}.json`));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  /** 有聚合文件的日期（升序）；tmp 临时文件不匹配正式文件名规则，会被过滤。 */
  function listDailyDates() {
    let names;
    try {
      names = readdirSync(dailyDir);
    } catch (error) {
      if (error?.code !== "ENOENT") logger.warn("daily 目录读取失败，按无缓存处理", error);
      return [];
    }
    return names.filter((name) => DAILY_RE.test(name)).map((name) => name.slice(0, 10)).sort();
  }

  function acquireLock() {
    if (lockHeld) return; // 幂等：本实例已持有，不与自身互斥
    mkdirSync(storageRoot, { recursive: true });
    const payload = () => JSON.stringify({ pid: process.pid, at: clock() });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        writeFileSync(lockPath, payload(), { flag: "wx" }); // O_EXCL：互斥由文件系统原子保证
        lockHeld = true;
        return;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      let mtimeMs;
      try {
        mtimeMs = statSync(lockPath).mtimeMs;
      } catch (error) {
        if (error?.code === "ENOENT") continue; // 持有者刚好释放，重试抢占
        throw error;
      }
      if (clock() - mtimeMs < LOCK_STALE_MS) {
        throw new Error(`dsh-usage-stats: 另一实例持有锁 ${lockPath}（mtime 距今 <5min），拒绝并行写`);
      }
      rmSync(lockPath, { force: true }); // 陈旧锁接管：持有者 ≥5min 无活动，视为已退出
    }
    throw new Error(`dsh-usage-stats: 锁竞争重试耗尽 ${lockPath}`);
  }

  /** 心跳续期：持有中把锁文件 mtime 更新为当前时间——「陈旧」判定（mtime≥5min）等价于持有者已退出。
   *  写前校验归属：锁被陈旧接管（或消失）时抛 LockLost——不校验的话，被抢锁的
   *  原写者会以陈旧内存快照继续覆写 marker（双实例互相覆盖账本）且无任何感知。 */
  function touchLock() {
    if (!lockHeld) return;
    let owner;
    try {
      owner = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") error.code = "LOCK_LOST";
      throw error;
    }
    if (owner?.pid !== process.pid) {
      const err = new Error(`dsh-usage-stats: 锁已易主（pid ${owner?.pid}），本实例不再是写者`);
      err.code = "LOCK_LOST";
      throw err;
    }
    utimesSync(lockPath, new Date(clock()), new Date(clock()));
  }

  function close() {
    if (!lockHeld) return;
    lockHeld = false;
    try {
      // 锁归属校验：本实例的锁可能已被别的实例陈旧接管，删错会把接管者解锁成双写者
      const owner = JSON.parse(readFileSync(lockPath, "utf8"));
      if (owner?.pid !== process.pid) {
        logger.warn("锁已被其他进程接管，释放跳过（不删他人的锁）");
        return;
      }
    } catch {
      /* 锁文件读不到或解析失败：按已消失处理，执行下方 rm */
    }
    try {
      rmSync(lockPath);
    } catch {
      /* 锁文件已被接管/消失：释放动作不应中断关停流程 */
    }
  }

  /** 回填触发判据：任何月的流水文件存在即视为"已有数据"。 */
  function hasAnyRecords() {
    try {
      return readdirSync(storageRoot).some((name) => RECORDS_RE.test(name));
    } catch {
      return false; // 目录不存在=无记录
    }
  }

  /** 读回填游标（v4 形状：{done:[], watermarks:{sid:bootstrap基线}, mtimes:{sid:mtimeMs}, updatedAt}；
   *  兼容 v1 缺 watermarks/mtimes）。watermarks 值必须是有限数：损坏值（null 之类 Number()=0）会被
   *  当作合法基线导致错误折叠，因此宁可删除。 */
  function readBackfillMarker() {
    let text;
    try {
      text = readFileSync(markerPath, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") logger.warn("回填游标读取失败，按无游标处理", error);
      return null;
    }
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        if (!Array.isArray(parsed.done)) parsed.done = [];
        if (parsed.watermarks === void 0 || parsed.watermarks === null || typeof parsed.watermarks !== "object") parsed.watermarks = {};
        // 水位值必须是有限数：损坏值（null 之类 Number()=0）会被当作合法水位导致错误折叠，因此删除
        for (const key of Object.keys(parsed.watermarks)) {
          if (!Number.isFinite(Number(parsed.watermarks[key]))) delete parsed.watermarks[key];
        }
      }
      return parsed;
    } catch (error) {
      logger.warn("回填游标解析失败，按无游标处理（回填可能重跑）", error);
      return null;
    }
  }

  function writeBackfillMarker(obj) {
    atomicWriteJson(markerPath, obj);
  }

  return {
    storageRoot,
    append,
    readAllRecords,
    readDaily,
    writeDaily,
    removeDaily,
    listDailyDates,
    acquireLock,
    touchLock,
    hasAnyRecords,
    readBackfillMarker,
    writeBackfillMarker,
    close,
  };
}
