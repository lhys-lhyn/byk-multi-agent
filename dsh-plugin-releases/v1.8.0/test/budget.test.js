/**
 * 成本上限 / 每日预算 / 用量账本测试。
 *
 * 全部走本地纯函数与临时目录：不 import lib/index.js、不拉起子智能体、不调模型、
 * 不写真实 C:\coding\DSH Home\byk\usage.json（每个用例都注入 tmpdir 下的账本路径）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PRICING, estimateCost, priceOf } from "../lib/pricing.js";
import {
  DEFAULT_USAGE_PATH,
  dayKey,
  extractUsage,
  preflightBudget,
  readUsage,
  recordUsage,
  settleRoleUsage,
  totalCnyFor,
  usageFromSession,
  usagePath,
  writeUsage,
} from "../lib/usage.js";
import { addRole, emptyOverlay, mergeRegistry, roleLimits, updateRole } from "../lib/assistants.js";

const DAY = "2026-10-31";
const DAY2 = "2026-11-01";

function makeBook() {
  const dir = mkdtempSync(join(tmpdir(), "byk-budget-"));
  return {
    dir,
    file: join(dir, "usage.json"),
    done() { rmSync(dir, { recursive: true, force: true }); },
  };
}

function measured(over) {
  return Object.assign({
    measured: true,
    calls: 1,
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  }, over || {});
}

test("max_output_tokens 超限：中文提示写明上限与实际值，不静默截断", () => {
  const b = makeBook();
  try {
    const s = settleRoleUsage({
      path: b.file, date: DAY, role: "code",
      provider: "deepseek-official", model: "deepseek-v4-flash",
      usage: measured({ outputTokens: 1500 }), maxOutputTokens: 1000,
    });
    assert.equal(s.overLimit, true);
    assert.match(s.text, /max_output_tokens = 1000/);
    assert.match(s.text, /本次实际输出 1500 token/);
    assert.match(s.text, /未截断/);
    assert.match(s.note, /输出 1500 token/);
    const book = JSON.parse(readFileSync(b.file, "utf8"));
    assert.equal(book[DAY].roles.code.output_tokens, 1500);
    assert.equal(book[DAY].roles.code.calls, 1);
  } finally {
    b.done();
  }
});

test("max_output_tokens 未超限 / 0 = 不限制：不误报", () => {
  const b = makeBook();
  try {
    const under = settleRoleUsage({
      path: b.file, date: DAY, role: "code",
      provider: "deepseek-official", model: "deepseek-v4-flash",
      usage: measured({ outputTokens: 500 }), maxOutputTokens: 1000,
    });
    assert.equal(under.overLimit, false);
    const unlimited = settleRoleUsage({
      path: b.file, date: DAY, role: "code",
      provider: "deepseek-official", model: "deepseek-v4-flash",
      usage: measured({ outputTokens: 999999 }), maxOutputTokens: 0,
    });
    assert.equal(unlimited.overLimit, false);
  } finally {
    b.done();
  }
});

test("daily_budget_cny 超限：调用前拒绝，并报「今日已用金额 X 元 / 预算 Y 元」", () => {
  const b = makeBook();
  try {
    writeUsage(b.file, { [DAY]: { total_cny: 3.2, roles: { code: { cost_cny: 3.2 } } } });
    const gate = preflightBudget({ path: b.file, date: DAY, budgetCny: 2.5, role: "code" });
    assert.equal(gate.allowed, false);
    assert.match(gate.text, /今日已用金额 3\.20 元 \/ 预算 2\.50 元/);
    assert.match(gate.text, /拒绝/);
    // 闸门不放行时，后面真正发起调用的那一步不会执行。
    let dispatched = 0;
    if (gate.allowed) dispatched += 1;
    assert.equal(dispatched, 0);
  } finally {
    b.done();
  }
});

test("daily_budget_cny 未超限 / 0 = 不限制：放行", () => {
  const b = makeBook();
  try {
    writeUsage(b.file, { [DAY]: { total_cny: 1.2, roles: {} } });
    const ok = preflightBudget({ path: b.file, date: DAY, budgetCny: 2, role: "code" });
    assert.equal(ok.allowed, true);
    assert.equal(ok.usedCny, 1.2);
    const unlimited = preflightBudget({ path: b.file, date: DAY, budgetCny: 0, role: "code" });
    assert.equal(unlimited.allowed, true);
    assert.equal(unlimited.budgetCny, 0);
  } finally {
    b.done();
  }
});

test("usage.json 当日累计写入正确：total_cny / token / 调用次数", () => {
  const b = makeBook();
  try {
    const r1 = recordUsage(b.file, {
      date: DAY, role: "code", inputTokens: 1000, outputTokens: 500,
      cacheReadTokens: 10, cacheWriteTokens: 2, costCny: 0.001234, measured: true,
    });
    assert.equal(r1.ok, true, r1.error);
    const r2 = recordUsage(b.file, {
      date: DAY, role: "code", inputTokens: 2000, outputTokens: 300,
      cacheReadTokens: 0, cacheWriteTokens: 0, costCny: 0.002, measured: true,
    });
    assert.equal(r2.ok, true, r2.error);
    const book = JSON.parse(readFileSync(b.file, "utf8"));
    assert.equal(book[DAY].total_cny, 0.003234);
    assert.equal(book[DAY].roles.code.calls, 2);
    assert.equal(book[DAY].roles.code.input_tokens, 3000);
    assert.equal(book[DAY].roles.code.output_tokens, 800);
    assert.equal(book[DAY].roles.code.cache_read_tokens, 10);
    assert.equal(book[DAY].roles.code.cache_write_tokens, 2);
    assert.equal(book[DAY].roles.code.cost_cny, 0.003234);
    assert.equal(totalCnyFor(book, DAY), 0.003234);
  } finally {
    b.done();
  }
});

test("跨天分桶：两个日期各自累计，互不串账", () => {
  const b = makeBook();
  try {
    recordUsage(b.file, { date: DAY, role: "code", inputTokens: 100, outputTokens: 10, costCny: 1, measured: true });
    recordUsage(b.file, { date: DAY2, role: "code", inputTokens: 200, outputTokens: 20, costCny: 2, measured: true });
    const book = JSON.parse(readFileSync(b.file, "utf8"));
    assert.equal(book[DAY].total_cny, 1);
    assert.equal(book[DAY2].total_cny, 2);
    assert.equal(book[DAY].roles.code.output_tokens, 10);
    assert.equal(book[DAY2].roles.code.output_tokens, 20);
    assert.equal(totalCnyFor(book, DAY), 1);
    assert.equal(totalCnyFor(book, DAY2), 2);
    assert.match(dayKey(new Date()), /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    b.done();
  }
});

test("usage.json 损坏：备份成 usage.json.bak、重建空账本并 warn，后续还能正常记", () => {
  const b = makeBook();
  try {
    const broken = "{ 这不是 JSON";
    writeFileSync(b.file, broken, "utf8");
    const r = readUsage(b.file);
    assert.equal(r.corrupted, true);
    assert.match(r.warn, /损坏/);
    assert.ok(r.warn.includes(b.file + ".bak"), "warn 里要点名备份文件");
    assert.deepEqual(r.usage, {});
    assert.ok(existsSync(b.file + ".bak"), "必须生成 usage.json.bak");
    assert.equal(readFileSync(b.file + ".bak", "utf8"), broken, "备份内容要与损坏文件一致");

    const after = recordUsage(b.file, {
      date: DAY, role: "code", inputTokens: 1, outputTokens: 2, costCny: 0, measured: true,
    });
    assert.equal(after.ok, true, after.error);
    const book = JSON.parse(readFileSync(b.file, "utf8"));
    assert.equal(book[DAY].roles.code.calls, 1);

    // 合法 JSON 但不是对象，同样按损坏处理。
    writeFileSync(b.file, "[]", "utf8");
    const arr = readUsage(b.file);
    assert.equal(arr.corrupted, true);
    assert.match(arr.warn, /顶层必须是对象/);
  } finally {
    b.done();
  }
});

test("pricing 找不到单价返回 null（不是 0）；已知模型按每百万 token 计价", () => {
  assert.equal(priceOf("没有这个 provider", "x"), null);
  assert.equal(priceOf("xiaomi", "mimo-v2.6（不存在）"), null);
  assert.equal(estimateCost({ provider: "nope", model: "x", inputTokens: 1000, outputTokens: 1000 }), null);
  assert.equal(estimateCost({ provider: "xiaomi", model: "mimo-v2.6", inputTokens: 1000, outputTokens: 1000 }), null);
  assert.ok(PRICING.xiaomi["mimo-v2.6-flash"], "只写真实存在的 mimo-v2.6-flash");
  assert.equal(
    estimateCost({ provider: "xiaomi", model: "mimo-v2.6-flash", inputTokens: 1e6, outputTokens: 1e6 }),
    5,
  );
  assert.equal(
    estimateCost({ provider: "deepseek-official", model: "deepseek-v4-flash", inputTokens: 1000, outputTokens: 500 }),
    0.002,
  );
});

test("token 用量只认真实 usage 字段：assistant/message 才有，缺失就「无法测量」", () => {
  const events = [
    { type: "assistant/message", data: { usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10 } } },
    { type: "assistant/message", data: {} },
    { type: "tool/result", data: { usage: { inputTokens: 999, outputTokens: 999 } } },
    { type: "assistant/message", data: { usage: { inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3 } } },
  ];
  const u = extractUsage(events);
  assert.equal(u.measured, true);
  assert.equal(u.calls, 2);
  assert.equal(u.inputTokens, 101);
  assert.equal(u.outputTokens, 22);
  assert.equal(u.cacheReadTokens, 10);
  assert.equal(u.cacheWriteTokens, 3);

  const viaSession = usageFromSession({ ownEvents: () => events });
  assert.equal(viaSession.measured, true);
  assert.equal(viaSession.outputTokens, 22);

  // SubagentResult 本身没有 usage：拿不到子会话就不能编 token 数，只能如实记录。
  const missing = usageFromSession(null);
  assert.equal(missing.measured, false);
  assert.match(missing.reason, /无法读取 usage/);
  const b = makeBook();
  try {
    const s = settleRoleUsage({
      path: b.file, date: DAY, role: "code",
      provider: "xiaomi", model: "mimo-v2.6-flash",
      usage: missing, maxOutputTokens: 100,
    });
    assert.equal(s.measured, false);
    assert.match(s.note, /无法测量/);
    const book = JSON.parse(readFileSync(b.file, "utf8"));
    assert.equal(book[DAY].roles.code.unmeasured_calls, 1);
    assert.equal(book[DAY].roles.code.input_tokens, 0);
    assert.equal(book[DAY].total_cny, 0);
  } finally {
    b.done();
  }
});

test("助手字段校验与默认值：max_output_tokens 正整数、daily_budget_cny 正数、0 = 不限制", () => {
  const badMax = updateRole(emptyOverlay(), "code", { max_output_tokens: 1.5 });
  assert.equal(badMax.ok, false);
  assert.match(badMax.errors[0], /max_output_tokens 必须是正整数/);
  const badBudget = updateRole(emptyOverlay(), "code", { daily_budget_cny: -1 });
  assert.equal(badBudget.ok, false);
  assert.match(badBudget.errors[0], /daily_budget_cny 必须是正数/);
  const zero = updateRole(emptyOverlay(), "code", { max_output_tokens: 0, daily_budget_cny: 0 });
  assert.equal(zero.ok, true, zero.errors.join("；"));

  const added = addRole(emptyOverlay(), "mine", { name: "我的助手", description: "测试用" });
  assert.equal(added.ok, true, added.errors.join("；"));
  const merged = mergeRegistry({ code: { id: "code" } }, added.overlay);
  assert.equal(merged.registry.mine.max_output_tokens, 0);
  assert.equal(merged.registry.mine.daily_budget_cny, 0);

  assert.deepEqual(roleLimits({}), { maxOutputTokens: 0, dailyBudgetCny: 0 });
  assert.deepEqual(roleLimits({ max_output_tokens: 800, daily_budget_cny: 2.5 }),
    { maxOutputTokens: 800, dailyBudgetCny: 2.5 });
});

test("账本路径可注入：BYK_USAGE_PATH 覆盖默认路径", () => {
  assert.equal(DEFAULT_USAGE_PATH, "C:\\coding\\DSH Home\\byk\\usage.json");
  assert.equal(usagePath({}), DEFAULT_USAGE_PATH);
  assert.equal(usagePath({ BYK_USAGE_PATH: "  C:\\tmp\\byk-usage.json  " }), "C:\\tmp\\byk-usage.json");
});
