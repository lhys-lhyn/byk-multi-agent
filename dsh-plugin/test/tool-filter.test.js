/**
 * dsh-plugin-byk-agents —— 助手工具名单（tools_allow / tools_deny）→ 子智能体 toolFilter
 *
 * 全部用桩：不 import lib/index.js（它需要宿主包）、不跑 python、不调任何模型。
 * 覆盖规格要求的六项：
 *   1) 数组类型校验（非法值 / 非法元素 / 空串都被中文拒）；
 *   2) 空数组 = 不限制（不写 toolFilter）；
 *   3) allow 命中放行；4) deny 命中拦截；5) deny 优先于 allow；
 *   6) 拦截消息结构化，且点名助手（id + label）、工具名、命中规则；
 *   7) 未改动的助手不写 toolFilter；设置页"清空"能真的清空。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  TOOL_BLOCKED_CODE,
  emptyOverlay,
  addRole,
  updateRole,
  validateOverlay,
  loadOverlay,
  saveOverlay,
  mergeRegistry,
  roleToolPlan,
  roleToolFilter,
  combineToolFilters,
  withToolFilter,
  unknownFilterTools,
  toolRuleOf,
  toolBlockedResult,
} from "../lib/assistants.js";
import { buildAssistantRows } from "../lib/settings-channel.js";

// ── 1. 宿主侧：数组类型校验（criterion 3） ────────────────────────────────

test("tools_allow 不是数组：中文错误（实际是字符串）", () => {
  const r = updateRole(emptyOverlay(), "code", { tools_allow: "read_file" });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0], "roles.code.tools_allow 必须是字符串数组，实际是字符串");
});

test("tools_allow 里有非字符串元素：中文错误点名第几项", () => {
  const r = updateRole(emptyOverlay(), "code", { tools_allow: ["read_file", 42] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0], "roles.code.tools_allow 必须是字符串数组，第 2 项不是字符串");
});

test("tools_deny 里有空串 / 空白项：中文错误点名第几项", () => {
  const r = updateRole(emptyOverlay(), "code", { tools_deny: ["bash", "   "] });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0], "roles.code.tools_deny 必须是字符串数组，第 2 项是空字符串");
});

test("validateOverlay / saveOverlay 认得两个新键（不报未知字段）", () => {
  const v = validateOverlay({ version: 1, roles: { code: { tools_allow: [], tools_deny: ["bash"] } } });
  assert.equal(v.ok, true, v.errors.join("；"));
  const dir = mkdtempSync(join(tmpdir(), "byk-toolfilter-"));
  try {
    const file = join(dir, "assistants.local.json");
    const w = saveOverlay(file, { version: 1, roles: { code: { tools_allow: ["read_file"], tools_deny: ["bash"] } } });
    assert.equal(w.ok, true, w.error);
    const back = loadOverlay(file);
    assert.equal(back.ok, true, back.error);
    assert.deepEqual(back.overlay.roles.code.tools_allow, ["read_file"]);
    assert.deepEqual(back.overlay.roles.code.tools_deny, ["bash"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("名单去重 + 去空白；新增角色的默认值与 ROLE_DEFAULTS 一致（空数组）", () => {
  const r = updateRole(emptyOverlay(), "code", {
    tools_allow: [" read_file ", "read_file", "bash", "read_file"],
  });
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.deepEqual(r.overlay.roles.code.tools_allow, ["read_file", "bash"]);

  const added = addRole(emptyOverlay(), "mine", { name: "我的助手", description: "测试用" });
  assert.equal(added.ok, true, added.errors.join("；"));
  const merged = mergeRegistry({ code: { id: "code" } }, added.overlay);
  assert.deepEqual(merged.registry.mine.tools_allow, []);
  assert.deepEqual(merged.registry.mine.tools_deny, []);
  // 两个新角色不能共用同一个空数组实例
  const added2 = addRole(added.overlay, "mine2", { name: "我的助手2", description: "测试用" });
  const merged2 = mergeRegistry({ code: { id: "code" } }, added2.overlay);
  assert.notEqual(merged2.registry.mine.tools_allow, merged2.registry.mine2.tools_allow);
});

// ── 2. 空数组 = 不限制；未改动的助手不写 toolFilter（criterion 2 的一半） ──

test("空数组 / 缺省 = 不限制：roleToolFilter 返回 null，startReq 里没有 toolFilter 键", () => {
  assert.equal(roleToolFilter({}), null);
  assert.equal(roleToolFilter({ tools_allow: [], tools_deny: [] }), null);
  assert.equal(roleToolPlan({ tools_allow: [] }).filter, null);
  const combined = combineToolFilters(null, roleToolFilter({ tools_allow: [], tools_deny: [] }));
  assert.equal(combined.ok, true);
  assert.equal(combined.filter, null);
  const startReq = withToolFilter({ parent: null, label: "BYK code" }, combined.filter);
  assert.equal(Object.prototype.hasOwnProperty.call(startReq, "toolFilter"), false);
  assert.deepEqual(Object.keys(startReq), ["parent", "label"]);
});

// ── 3/4/5. allow 命中放行、deny 命中拦截、deny 优先于 allow ────────────────

test("allow 命中放行", () => {
  const meta = { tools_allow: ["read_file", "write_file"] };
  assert.deepEqual(roleToolFilter(meta), { allow: ["read_file", "write_file"] });
  assert.equal(toolRuleOf(meta, "read_file").blocked, false);
  assert.deepEqual(unknownFilterTools(roleToolFilter(meta), new Set(["read_file", "write_file", "bash"])), []);
});

test("deny 命中拦截，且规则是 deny", () => {
  const meta = { tools_deny: ["bash"] };
  assert.deepEqual(roleToolFilter(meta), { deny: ["bash"] });
  const hit = toolRuleOf(meta, "bash");
  assert.equal(hit.blocked, true);
  assert.equal(hit.rule, "deny");
  assert.equal(hit.list, "tools_deny");
});

test("deny 优先于 allow：同一个工具既在 allow 又在 deny 里时算 deny，allow 里被剔掉", () => {
  const meta = { tools_allow: ["bash", "read_file"], tools_deny: ["bash"] };
  const plan = roleToolPlan(meta);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.filter, { allow: ["read_file"], deny: ["bash"] });
  assert.deepEqual(plan.conflictTools, ["bash"]);
  assert.equal(toolRuleOf(meta, "bash").rule, "deny");
  assert.equal(toolRuleOf(meta, "read_file").blocked, false);
  // 不在 allow 里的工具被 allow 名单拦下
  assert.equal(toolRuleOf(meta, "web_fetch").rule, "allow");
});

test("allow 全部被 deny 拦下 = 名单冲突，不静默当成不限制", () => {
  const plan = roleToolPlan({ tools_allow: ["bash"], tools_deny: ["bash"] });
  assert.equal(plan.ok, false);
  assert.equal(plan.filter, null);
  assert.match(plan.conflict, /deny 优先于 allow/);
  assert.match(plan.conflict, /把所有工具都禁掉/);
});

test("插件 subagentTools 与助手名单叠加：allow 取交集、deny 取并集", () => {
  const merged = combineToolFilters(
    { allow: ["read_file", "bash"], deny: ["web_fetch"] },
    { allow: ["read_file", "bash"], deny: ["bash"] },
  );
  assert.equal(merged.ok, true);
  assert.deepEqual(merged.filter, { allow: ["read_file"], deny: ["web_fetch", "bash"] });
  const empty = combineToolFilters({ allow: ["read_file"] }, { allow: ["bash"] });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /没有交集/);
});

// ── 6. 结构化拒绝：点名助手 + 工具 + 规则 ─────────────────────────────────

test("被 deny 名单拦下：结构化拒绝里含助手 id/label、工具名、命中规则", () => {
  const res = toolBlockedResult("code", { name: "代码助手" }, "bash");
  assert.equal(res.ok, false);
  assert.equal(res.role, "code");
  assert.match(res.text, /工具名单拒绝/);
  assert.ok(res.text.includes("代码助手"), "要点名助手的 label");
  assert.ok(res.text.includes("code"), "要点名助手的 id");
  assert.ok(res.text.includes("bash"), "要点名被拦的工具");
  const json = res.text.slice(res.text.indexOf("结构化结果：") + "结构化结果：".length);
  const detail = JSON.parse(json);
  assert.equal(detail.code, TOOL_BLOCKED_CODE);
  assert.deepEqual(detail.assistant, { id: "code", label: "代码助手" });
  assert.equal(detail.tool, "bash");
  assert.equal(detail.rule, "deny");
  assert.equal(detail.list, "tools_deny");
  assert.match(detail.ruleText, /deny 优先于 allow/);
});

test("不在 allow 名单里：结构化拒绝的规则是 allow，文案说清是 allow 拦的", () => {
  const res = toolBlockedResult("code", { name: "代码助手", tools_allow: ["read_file"] }, "bash");
  const detail = JSON.parse(res.text.slice(res.text.indexOf("结构化结果：") + "结构化结果：".length));
  assert.equal(detail.rule, "allow");
  assert.equal(detail.list, "tools_allow");
  assert.match(detail.ruleText, /tools_allow/);
  assert.ok(res.text.includes("代码助手") && res.text.includes("bash"));
});

test("名单里有当前会话不存在的工具：预检给出结构化拒绝（不让宿主抛英文错）", () => {
  const filter = roleToolFilter({ tools_allow: ["read_file", "no_such_tool"], tools_deny: ["ghost"] });
  const unknown = unknownFilterTools(filter, new Set(["read_file", "bash"]));
  assert.deepEqual(unknown, [
    { tool: "no_such_tool", rule: "allow", list: "tools_allow" },
    { tool: "ghost", rule: "deny", list: "tools_deny" },
  ]);
  assert.deepEqual(unknownFilterTools(filter, null), [], "读不到工具集时跳过预检");
  const res = toolBlockedResult("code", { name: "代码助手" }, unknown[0].tool, unknown[0].rule, {
    why: "工具 \"no_such_tool\" 不在当前会话可用的工具里",
  });
  const detail = JSON.parse(res.text.slice(res.text.indexOf("结构化结果：") + "结构化结果：".length));
  assert.equal(detail.code, TOOL_BLOCKED_CODE);
  assert.equal(detail.assistant.id, "code");
  assert.equal(detail.tool, "no_such_tool");
  assert.equal(detail.rule, "allow");
  assert.match(res.text, /不在当前会话可用的工具里/);
});

test("覆盖层 -> 合并注册表 -> toolFilter：端到端数据形状", () => {
  const base = { code: { id: "code", name: "代码助手" } };
  const overlay = { version: 1, roles: { code: { tools_allow: ["read_file", "bash"], tools_deny: ["bash"] } } };
  const merged = mergeRegistry(base, overlay);
  const filter = roleToolFilter(merged.registry.code);
  assert.deepEqual(filter, { allow: ["read_file"], deny: ["bash"] });
  const req = withToolFilter({ label: "BYK code" }, combineToolFilters(null, filter).filter);
  assert.deepEqual(req.toolFilter, { allow: ["read_file"], deny: ["bash"] });
});

// ── 7. 设置页：文本 <-> 数组、未改动不提交、清空能真的清空 ────────────────

const here = dirname(fileURLToPath(import.meta.url));
const clientSrc = readFileSync(join(here, "..", "lib", "client.js"), "utf8");
let bundleDef = null;
new Function("window", clientSrc)({ __ModuleLoader__: { load: (d) => { bundleDef = d } } });
assert.ok(bundleDef && bundleDef.id === "dsh-plugin-byk-agents");

const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useRef: (init) => ({ current: init }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  useEffect: () => {},
};
const client = bundleDef.factory((name) => {
  if (name === "react") return fakeReact;
  throw new Error("unexpected require: " + name);
});
const T = client.__test;
assert.ok(T && typeof T.toolList === "function", "bundle 必须导出 toolList");

test("设置页：逗号 / 换行 / 中文逗号都能分隔，自动去重去空白", () => {
  assert.deepEqual(T.toolList("read_file, write_file\nbash，read_file"), ["read_file", "write_file", "bash"]);
  assert.deepEqual(T.toolList(""), []);
  assert.deepEqual(T.toolList(undefined), []);
  assert.deepEqual(T.toolList(["bash"]), ["bash"]);
});

test("设置页：没改过的助手不提交 tool_tools 字段；清空提交空数组", () => {
  const base = { name: "代码助手", tools_allow: ["read_file"], tools_deny: ["bash"] };
  const untouched = T.changedFields(T.withToolLists({ ...base, tools_allow: "read_file", tools_deny: "bash" }), base);
  assert.equal("tools_allow" in untouched, false, "没改动就不提交 tools_allow");
  assert.equal("tools_deny" in untouched, false, "没改动就不提交 tools_deny");

  const cleared = T.changedFields(T.withToolLists({ ...base, tools_allow: "", tools_deny: "" }), base);
  assert.deepEqual(cleared.tools_allow, [], "清空 = 提交空数组");
  assert.deepEqual(cleared.tools_deny, [], "清空 = 提交空数组");
  const body = T.crudBody("update-role", "code", cleared);
  assert.deepEqual(body.fields.tools_allow, [], "空数组必须活到请求体里");
  assert.equal(T.validateDraft({ mode: "edit", id: "code", name: "代码助手", fields: cleared }).ok, true);
});

test("设置页：回填 -> 原样保存 = 不提交（buildAssistantRows 的数组能被 assistantEditView 认出来）", () => {
  const rows = buildAssistantRows({
    ids: ["code"],
    registry: { code: { id: "code", name: "代码助手", tools_allow: ["read_file"], tools_deny: ["bash"] } },
    overlay: null,
  });
  assert.deepEqual(rows[0].tools_allow, ["read_file"]);
  assert.deepEqual(rows[0].tools_deny, ["bash"]);
  const view = T.assistantEditView(rows[0]);
  assert.deepEqual(view.tools_allow, ["read_file"]);
  assert.deepEqual(view.tools_deny, ["bash"]);
  const fields = T.changedFields(T.withToolLists(view), view);
  assert.equal("tools_allow" in fields, false);
  assert.equal("tools_deny" in fields, false);
});

test("设置页：本地校验也按同一套中文文案拦非法名单", () => {
  const bad = T.validateDraft({ mode: "edit", id: "code", name: "代码助手", fields: { tools_allow: "read_file" } });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /必须是字符串数组/);
  const badItem = T.validateDraft({
    mode: "edit", id: "code", name: "代码助手",
    fields: { tools_allow: ["read_file", 42] },
  });
  assert.equal(badItem.ok, false);
  assert.equal(badItem.error, "tools_allow 必须是字符串数组，第 2 项不是字符串");
});
