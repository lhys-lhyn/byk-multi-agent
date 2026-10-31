/**
 * byk_role 的用量计量 + 每日预算账本。
 *
 * Token 用量从哪来：这版 DSH 的 SubagentResult **没有** usage / token 字段
 * （只有 output / structured / diagnostic / stopReason）。真值在子会话日志的
 * assistant/message 事件上：event.data.usage = { inputTokens, outputTokens,
 * cacheReadTokens?, cacheWriteTokens?, reasoningTokens?, totalTokens? }
 * （TokenUsage 的定义在宿主 @deepseek-ai/dsh-llm）。子会话通过
 * run.localAgent.session 拿到，用 ownEvents()/snapshotEvents() 读事件。
 *
 * 账本默认落盘 C:\coding\DSH Home\byk\usage.json，可用环境变量
 * BYK_USAGE_PATH 覆盖（测试一律注入临时路径，不碰真文件）。
 * 结构按日期分桶：
 *   {
 *     "2026-10-31": {
 *       "total_cny": 1.23,
 *       "roles": {
 *         "code": { "calls": 2, "input_tokens": 1000, "output_tokens": 500,
 *                   "cache_read_tokens": 0, "cache_write_tokens": 0,
 *                   "cost_cny": 0.006, "unpriced_calls": 0, "unmeasured_calls": 0,
 *                   "updated_at": "..." }
 *       }
 *     }
 *   }
 *
 * 读失败绝不把调用搞崩：坏文件先备份成 usage.json.bak，再重建空账本并 warn。
 * 写入走「临时文件 + rename」并加目录锁，并发写互不撕裂。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { estimateCost } from "./pricing.js";

/** 默认账本路径。测试用 BYK_USAGE_PATH 注入临时路径。 */
export const DEFAULT_USAGE_PATH = "C:\\coding\\DSH Home\\byk\\usage.json";

/** 环境变量优先，没给就用默认路径。 */
export function usagePath(env) {
  const e = env && typeof env === "object" ? env : {};
  const raw = e.BYK_USAGE_PATH === undefined || e.BYK_USAGE_PATH === null
    ? ""
    : String(e.BYK_USAGE_PATH).trim();
  return raw || DEFAULT_USAGE_PATH;
}

/** 本地日期键 YYYY-MM-DD（按用户所在时区的「今天」分桶，不用 UTC）。 */
export function dayKey(date) {
  const d = date instanceof Date ? date : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 金额保留 6 位小数，避免浮点累加出现 0.30000000000000004。 */
export function roundCny(v) {
  return Math.round(num(v) * 1e6) / 1e6;
}

/** 展示金额：两位小数（预算拦截文案用）。 */
export function formatCny(v) {
  return (Math.round(num(v) * 100) / 100).toFixed(2);
}

/** 展示小额费用：最多 6 位小数并去掉末尾 0（单次调用常常只有几厘钱，两位小数会显示成 0.00）。 */
export function formatCnyFine(v) {
  return String(Math.round(num(v) * 1e6) / 1e6);
}

/** 损坏文件备份到 <path>.bak；返回备份路径与给用户看的中文 warn。 */
function backupCorrupt(path, why) {
  const backup = path + ".bak";
  try {
    copyFileSync(path, backup);
    return { backup, warn: "用量账本损坏（" + why + "），已备份到 " + backup + " 并重建空账本：" + path };
  } catch (err) {
    return {
      backup: "",
      warn: "用量账本损坏（" + why + "），备份到 " + backup + " 也失败（" +
        String((err && err.message) || err) + "）；本次按空账本继续：" + path,
    };
  }
}

/**
 * 读账本。文件不存在 = 合法空账本；坏 JSON / 非对象 = 备份后重建，返回 warn。
 * @returns {{usage:object, corrupted:boolean, warn:string, backupPath:string, path:string}}
 */
export function readUsage(filePath) {
  const path = String(filePath || "");
  const out = { usage: {}, corrupted: false, warn: "", backupPath: "", path };
  if (!path || !existsSync(path)) return out;
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    out.corrupted = true;
    const b = backupCorrupt(path, "读不出来：" + String((err && err.message) || err));
    out.backupPath = b.backup;
    out.warn = b.warn;
    return out;
  }
  let parsed;
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    parsed = JSON.parse(text);
  } catch (err) {
    out.corrupted = true;
    const b = backupCorrupt(path, "不是合法 JSON：" + String((err && err.message) || err));
    out.backupPath = b.backup;
    out.warn = b.warn;
    rebuildEmpty(path);
    return out;
  }
  if (!isPlainObject(parsed)) {
    out.corrupted = true;
    const what = parsed === null ? "null" : Array.isArray(parsed) ? "数组" : typeof parsed;
    const b = backupCorrupt(path, "顶层必须是对象，实际是 " + what);
    out.backupPath = b.backup;
    out.warn = b.warn;
    rebuildEmpty(path);
    return out;
  }
  out.usage = parsed;
  return out;
}

function rebuildEmpty(path) {
  try {
    writeUsage(path, {});
  } catch {
    /* 重建失败也继续：调用方拿到空账本，下一次写入还会再试。 */
  }
}

/** 原子写：同目录临时文件 + rename。目录不存在自动创建。 */
export function writeUsage(filePath, content) {
  const path = String(filePath || "");
  if (!path) throw new Error("usage 路径为空");
  const dir = dirname(path);
  if (dir) mkdirSync(dir, { recursive: true });
  const tmp = path + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
  writeFileSync(tmp, JSON.stringify(content === undefined ? {} : content, null, 2) + "\n", "utf8");
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    throw err;
  }
}

function sleep(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

/** 目录锁：mkdir 原子；拿不到最多等 timeoutMs，超时就无锁继续（容忍并发，不把调用搞崩）。 */
function acquireLock(path, timeoutMs) {
  const lock = path + ".lock";
  const deadline = Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : 800);
  // 先保证父目录存在；锁本身必须用非 recursive 的 mkdir（recursive:true 遇到已存在不报 EEXIST，
  // 那样锁就形同虚设）。
  try { mkdirSync(dirname(path), { recursive: true }); } catch { return ""; }
  for (;;) {
    try {
      mkdirSync(lock);
      return lock;
    } catch (err) {
      if (err && err.code !== "EEXIST") return "";
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10000) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch { /* 锁刚被释放，继续抢 */ }
      if (Date.now() >= deadline) return "";
      sleep(15);
    }
  }
}

function ensureDay(usage, date) {
  const key = String(date || "");
  if (!isPlainObject(usage[key])) usage[key] = { total_cny: 0, roles: {} };
  const day = usage[key];
  day.total_cny = roundCny(day.total_cny);
  if (!isPlainObject(day.roles)) day.roles = {};
  return day;
}

function ensureRole(day, role) {
  const key = String(role || "");
  if (!isPlainObject(day.roles[key])) {
    day.roles[key] = {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      cost_cny: 0,
      unpriced_calls: 0,
      unmeasured_calls: 0,
    };
  }
  const rec = day.roles[key];
  for (const k of ["calls", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_cny", "unpriced_calls", "unmeasured_calls"]) {
    rec[k] = roundCny(rec[k]);
  }
  rec.calls = Math.trunc(rec.calls);
  rec.input_tokens = Math.trunc(rec.input_tokens);
  rec.output_tokens = Math.trunc(rec.output_tokens);
  rec.cache_read_tokens = Math.trunc(rec.cache_read_tokens);
  rec.cache_write_tokens = Math.trunc(rec.cache_write_tokens);
  rec.unpriced_calls = Math.trunc(rec.unpriced_calls);
  rec.unmeasured_calls = Math.trunc(rec.unmeasured_calls);
  return rec;
}

/** 当日总花费。total_cny 缺失/为 0 时回退成各角色 cost_cny 之和（兼容手写账本）。 */
export function totalCnyFor(usage, date) {
  const src = isPlainObject(usage) ? usage : {};
  const day = src[String(date || "")];
  if (!isPlainObject(day)) return 0;
  const total = Number(day.total_cny);
  if (Number.isFinite(total) && total > 0) return roundCny(total);
  if (!isPlainObject(day.roles)) return Number.isFinite(total) ? roundCny(total) : 0;
  let sum = 0;
  for (const rec of Object.values(day.roles)) {
    if (isPlainObject(rec)) sum += num(rec.cost_cny);
  }
  return roundCny(sum);
}

/**
 * 记一次调用。用量没测到也记账（unmeasured_calls += 1），但不会编 token 数。
 * @param entry {date, role, provider, model, inputTokens, outputTokens,
 *   cacheReadTokens, cacheWriteTokens, costCny, measured}
 * @returns {ok, error?, usage?, day?, roleRec?}
 */
export function recordUsage(filePath, entry) {
  const path = String(filePath || "");
  const e = entry && typeof entry === "object" ? entry : {};
  const date = String(e.date || dayKey(new Date()));
  const role = String(e.role || "unknown");
  const measured = e.measured === true;
  let lock = "";
  try {
    lock = acquireLock(path);
  } catch {
    lock = "";
  }
  try {
    let lastError = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const read = readUsage(path);
        const usage = read.usage;
        const day = ensureDay(usage, date);
        const roleRec = ensureRole(day, role);
        roleRec.calls += 1;
        if (measured) {
          roleRec.input_tokens += Math.max(0, Math.trunc(num(e.inputTokens)));
          roleRec.output_tokens += Math.max(0, Math.trunc(num(e.outputTokens)));
          roleRec.cache_read_tokens += Math.max(0, Math.trunc(num(e.cacheReadTokens)));
          roleRec.cache_write_tokens += Math.max(0, Math.trunc(num(e.cacheWriteTokens)));
          // null / undefined = 没单价（unpriced），0 = 真免费：两者必须分开。
          const rawCost = e.costCny;
          const cost = rawCost === null || rawCost === undefined || rawCost === "" ? NaN : Number(rawCost);
          if (Number.isFinite(cost) && cost >= 0) {
            roleRec.cost_cny = roundCny(roleRec.cost_cny + cost);
            day.total_cny = roundCny(day.total_cny + cost);
          } else {
            roleRec.unpriced_calls += 1;
          }
        } else {
          roleRec.unmeasured_calls += 1;
        }
        roleRec.updated_at = new Date().toISOString();
        writeUsage(path, usage);
        return { ok: true, usage, day, roleRec, warn: read.warn };
      } catch (err) {
        lastError = String((err && err.message) || err);
        if (attempt < 2) sleep(10);
      }
    }
    return { ok: false, error: lastError || "写用量账本失败" };
  } finally {
    if (lock) {
      try { rmSync(lock, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  }
}

/** 预算拦截文案：必须同时说清「今日已用金额」和「预算」。 */
export function budgetRejectedText(role, usedCny, budgetCny) {
  return "【" + role + "】今日已用金额 " + formatCny(usedCny) + " 元 / 预算 " +
    formatCny(budgetCny) + " 元，已达每日预算（daily_budget_cny），已拒绝本次执行" +
    "（尚未发起模型调用）。";
}

/** 单次输出超限文案：写明上限与实测值，不静默截断。 */
export function overOutputLimitText(role, limit, actual) {
  const over = Math.max(0, Math.trunc(actual) - Math.trunc(limit));
  return "【" + role + "】单次输出超过上限：max_output_tokens = " + Math.trunc(limit) +
    "，本次实际输出 " + Math.trunc(actual) + " token（超出 " + over +
    "）。未截断，完整产出照常返回。";
}

/**
 * 发起调用前的预算闸门（纯读，不写账本）。
 * 预算 <= 0 / 未设置 = 不限制；当日总花费（usage.json 的 total_cny，
 * 缺失时回退成各角色 cost_cny 之和）>= 该助手的 daily_budget_cny 就拒绝。
 * 即：阈值是每个助手自己的，比较对象是当天所有 byk_role 的总花费。
 * @returns {allowed, usedCny, budgetCny, text, warn}
 */
export function preflightBudget(args) {
  const a = args && typeof args === "object" ? args : {};
  const read = readUsage(a.path);
  const used = totalCnyFor(read.usage, a.date);
  const budget = Number(a.budgetCny);
  const hasBudget = Number.isFinite(budget) && budget > 0;
  if (!hasBudget) {
    return { allowed: true, usedCny: used, budgetCny: 0, text: "", warn: read.warn };
  }
  if (used >= budget) {
    return {
      allowed: false,
      usedCny: used,
      budgetCny: budget,
      text: budgetRejectedText(String(a.role || "unknown"), used, budget),
      warn: read.warn,
    };
  }
  return { allowed: true, usedCny: used, budgetCny: budget, text: "", warn: read.warn };
}

/**
 * 从子会话事件里汇总 TokenUsage。
 * 只认 assistant/message 事件的 data.usage；没有就 measured=false，绝不编数。
 */
export function extractUsage(events) {
  const list = Array.isArray(events) ? events : [];
  const out = {
    measured: false,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    source: "子会话 assistant/message 事件的 data.usage",
  };
  for (const event of list) {
    if (!event || event.type !== "assistant/message") continue;
    const u = event.data && event.data.usage;
    if (!u || typeof u !== "object") continue;
    const input = Number(u.inputTokens);
    const output = Number(u.outputTokens);
    if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
    out.measured = true;
    out.calls += 1;
    out.inputTokens += Math.max(0, input);
    out.outputTokens += Math.max(0, output);
    if (Number.isFinite(Number(u.cacheReadTokens))) out.cacheReadTokens += Math.max(0, Number(u.cacheReadTokens));
    if (Number.isFinite(Number(u.cacheWriteTokens))) out.cacheWriteTokens += Math.max(0, Number(u.cacheWriteTokens));
    if (Number.isFinite(Number(u.reasoningTokens))) out.reasoningTokens += Math.max(0, Number(u.reasoningTokens));
  }
  for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
    out[k] = Math.trunc(out[k]);
  }
  return out;
}

/** 计费输入 = 未命中缓存 + 缓存读取 + 缓存写入（宿主 TokenUsage 三者互斥）。 */
export function billedInputTokens(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  return Math.max(0, num(u.inputTokens)) + Math.max(0, num(u.cacheReadTokens)) + Math.max(0, num(u.cacheWriteTokens));
}

/** 从 run.localAgent.session 读用量；拿不到会话就返回 measured=false + 中文原因。 */
export function usageFromSession(session) {
  const unmeasured = (reason) => ({
    measured: false, calls: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    source: "子会话 assistant/message 事件的 data.usage", reason: reason,
  });
  if (!session) {
    return unmeasured("宿主没有暴露子会话（run.localAgent.session 为空），无法读取 usage");
  }
  let events;
  try {
    if (typeof session.ownEvents === "function") events = session.ownEvents();
    else if (typeof session.snapshotEvents === "function") events = session.snapshotEvents();
    else return unmeasured("子会话没有 ownEvents()/snapshotEvents()，无法读取 usage");
  } catch (err) {
    return unmeasured("读子会话事件失败：" + String((err && err.message) || err));
  }
  const out = extractUsage(events);
  if (!out.measured) out.reason = "子会话里没有带 usage 的 assistant/message 事件";
  return out;
}

function usageNote(settle) {
  if (settle.measured) {
    const tokens = "输入 " + settle.usage.inputTokens + " token（缓存读取 " +
      settle.usage.cacheReadTokens + " / 缓存写入 " + settle.usage.cacheWriteTokens +
      "）/ 输出 " + settle.usage.outputTokens + " token";
    if (settle.costCny === null) {
      return "\n\n---\n[用量] " + tokens + " · 本次费用无法计价：pricing 表里没有 " +
        settle.provider + "/" + settle.model + " 的单价（不编造金额）";
    }
    return "\n\n---\n[用量] " + tokens + " · 本次约 " + formatCnyFine(settle.costCny) +
      " 元 · 今日累计约 " + formatCnyFine(settle.dayCny) + " 元";
  }
  return "\n\n---\n[用量] token 用量无法测量：" + (settle.usage.reason || "宿主未提供 usage");
}

/**
 * 调用结束后：按实测用量计价、落盘，并判断 max_output_tokens 是否超限。
 * @returns {measured, overLimit, text, note, costCny, dayCny, roleCny, recordOk, recordError}
 */
export function settleRoleUsage(args) {
  const a = args && typeof args === "object" ? args : {};
  const usage = a.usage && typeof a.usage === "object" ? a.usage : extractUsage([]);
  const measured = usage.measured === true;
  const cost = measured
    ? estimateCost({
        provider: a.provider,
        model: a.model,
        inputTokens: billedInputTokens(usage),
        outputTokens: usage.outputTokens,
      })
    : null;
  const record = recordUsage(a.path, {
    date: a.date,
    role: a.role,
    provider: a.provider,
    model: a.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    costCny: cost,
    measured: measured,
  });
  const day = record.ok ? record.day : null;
  const roleRec = record.ok ? record.roleRec : null;
  const limit = Number(a.maxOutputTokens);
  const overLimit = measured && Number.isFinite(limit) && limit > 0 && num(usage.outputTokens) > limit;
  const settle = {
    measured: measured,
    usage: usage,
    provider: String(a.provider || ""),
    model: String(a.model || ""),
    costCny: cost,
    overLimit: overLimit,
    text: overLimit ? overOutputLimitText(String(a.role || "unknown"), limit, num(usage.outputTokens)) : "",
    note: "",
    dayCny: day ? roundCny(day.total_cny) : 0,
    roleCny: roleRec ? roundCny(roleRec.cost_cny) : 0,
    recordOk: record.ok,
    recordError: record.ok ? "" : String(record.error || "写用量账本失败"),
  };
  settle.note = usageNote(settle);
  if (!record.ok) {
    settle.note += "（用量落盘失败：" + settle.recordError + "，不影响本次结果）";
  }
  return settle;
}
