/**
 * dsh-plugin-byk-agents —— 输出风格（style_language / style_detail / style_lead_conclusion）
 *
 * 全部用桩：不调模型、不跑 python、不 import lib/index.js（它需要宿主包）。
 * 覆盖：枚举/布尔非法值的中文拒绝、前缀精确字符串、部分设置只拼已设置项、
 * 三项全未设置不注入（逐字节不变）、覆盖层→合并注册表→前缀端到端、
 * 设置页三个控件（两个下拉 + 一个勾选）存在且能提交。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  emptyOverlay,
  updateRole,
  addRole,
  validateOverlay,
  loadOverlay,
  saveOverlay,
  mergeRegistry,
  stylePromptPrefix,
  applyStylePrefix,
  STYLE_LANGUAGE_TEXT,
  STYLE_DETAIL_TEXT,
} from "../lib/assistants.js";
import { buildAssistantRows } from "../lib/settings-channel.js";

const here = dirname(fileURLToPath(import.meta.url));

// ── 1. 宿主侧校验：枚举 / 布尔非法值一律中文拒绝 ───────────────────────────

test("枚举/布尔非法值被中文拒绝（点名字段、允许值与当前值）", () => {
  const badLang = updateRole(emptyOverlay(), "code", { style_language: "fr" });
  assert.equal(badLang.ok, false);
  assert.equal(badLang.errors[0], "roles.code.style_language 只能是 zh 或 en，当前是 fr");

  const badDetail = updateRole(emptyOverlay(), "code", { style_detail: "verbose" });
  assert.equal(badDetail.ok, false);
  assert.equal(badDetail.errors[0], "roles.code.style_detail 只能是 brief 或 standard 或 detailed，当前是 verbose");

  const badBool = updateRole(emptyOverlay(), "code", { style_lead_conclusion: "yes" });
  assert.equal(badBool.ok, false);
  assert.equal(badBool.errors[0], "roles.code.style_lead_conclusion 必须是布尔值（true / false），当前是 yes");

  // 整份覆盖层也认得这三个键（不报未知字段），非法值同样被拦
  assert.equal(validateOverlay({ version: 1, roles: { code: { style_language: "zh", style_detail: "brief", style_lead_conclusion: true } } }).ok, true);
  const v = validateOverlay({ version: 1, roles: { code: { style_detail: 3 } } });
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /style_detail 只能是 brief 或 standard 或 detailed，当前是 3/);
});

test("合法枚举 / 布尔被接受；空串 = 清空（设置页「不设置」能真的清掉）", () => {
  const ok = updateRole(emptyOverlay(), "code", { style_language: "en", style_detail: "detailed", style_lead_conclusion: true });
  assert.equal(ok.ok, true, ok.errors.join("；"));
  assert.deepEqual(ok.overlay.roles.code, { style_language: "en", style_detail: "detailed", style_lead_conclusion: true });

  const cleared = updateRole(ok.overlay, "code", { style_language: "", style_detail: "", style_lead_conclusion: false });
  assert.equal(cleared.ok, true, cleared.errors.join("；"));
  assert.deepEqual(cleared.overlay.roles.code, { style_language: "", style_detail: "", style_lead_conclusion: false });
});

// ── 2. 前缀字符串：精确匹配 ────────────────────────────────────────────────

test("三字段拼出的前缀字符串精确匹配（中文值映射）", () => {
  const prefix = stylePromptPrefix({ style_language: "zh", style_detail: "brief", style_lead_conclusion: true });
  assert.equal(prefix, "【输出风格】输出语言：中文；详略：简要；结论前置：是");
  assert.equal(stylePromptPrefix({ style_language: "en", style_detail: "standard" }),
    "【输出风格】输出语言：英文；详略：标准");
  assert.equal(stylePromptPrefix({ style_language: "en", style_detail: "detailed", style_lead_conclusion: true }),
    "【输出风格】输出语言：英文；详略：详细；结论前置：是");
  assert.deepEqual(STYLE_LANGUAGE_TEXT, { zh: "中文", en: "英文" });
  assert.deepEqual(STYLE_DETAIL_TEXT, { brief: "简要", standard: "标准", detailed: "详细" });
});

test("部分设置只拼已设置项，顺序固定（与键的书写顺序无关）", () => {
  assert.equal(stylePromptPrefix({ style_language: "zh" }), "【输出风格】输出语言：中文");
  assert.equal(stylePromptPrefix({ style_detail: "brief" }), "【输出风格】详略：简要");
  assert.equal(stylePromptPrefix({ style_lead_conclusion: true }), "【输出风格】结论前置：是");
  assert.equal(stylePromptPrefix({ style_language: "zh", style_detail: "standard" }),
    "【输出风格】输出语言：中文；详略：标准");
  assert.equal(stylePromptPrefix({ style_detail: "brief", style_language: "zh" }),
    stylePromptPrefix({ style_language: "zh", style_detail: "brief" }),
    "键序不影响顺序");
  assert.equal(stylePromptPrefix({ style_lead_conclusion: true, style_language: "en" }),
    "【输出风格】输出语言：英文；结论前置：是");
});

// ── 3. 三项全未设置：不注入任何内容（与改动前逐字节一致） ──────────────────

test("三字段都未设置 → 前缀为空串，提示逐字节不变（不注入）", () => {
  assert.equal(stylePromptPrefix({}), "");
  assert.equal(stylePromptPrefix(undefined), "");
  assert.equal(stylePromptPrefix(null), "");
  assert.equal(stylePromptPrefix({ style_language: "", style_detail: "", style_lead_conclusion: false }), "");
  // 老注册表 / 老覆盖层里根本没有这三个键
  assert.equal(stylePromptPrefix({ id: "code", name: "代码助手", persona: "P", model: "m" }), "");

  // 与改动前的拼法逐字节比对：promptText + "\n\n" + 工具复用约定
  const task = "把 readme.md 里过时的说明改掉";
  const before = task + "\n\n【工具复用约定】\n- 复用现成工具。";
  assert.equal(applyStylePrefix(stylePromptPrefix({}), before), before);
  assert.ok(Buffer.from(applyStylePrefix("", before), "utf8").equals(Buffer.from(before, "utf8")),
    "空前缀不能添任何字节（不添换行、不添空白）");
  assert.equal(applyStylePrefix("", ""), "");

  // 有设置时才出现在提示最开头（前缀 + 换行 + 原任务文本）
  const prefix = stylePromptPrefix({ style_language: "zh", style_detail: "brief", style_lead_conclusion: true });
  assert.equal(applyStylePrefix(prefix, task), prefix + "\n" + task);

  // lib/index.js 需要宿主包，纯 node 下不能 import：这里静态确认接线用到了这两个函数且没有额外拼接。
  const indexSrc = readFileSync(join(here, "..", "lib", "index.js"), "utf8");
  assert.match(indexSrc, /const stylePrefix = stylePromptPrefix\(meta\);/);
  assert.match(indexSrc, /text: applyStylePrefix\(stylePrefix, /);
});

// ── 4. 端到端：覆盖层文件 → 合并注册表 → 前缀 ─────────────────────────────

test("覆盖层 → 合并注册表 → 前缀：端到端（含未设置的老覆盖层不注入）", () => {
  const dir = mkdtempSync(join(tmpdir(), "byk-style-"));
  try {
    const file = join(dir, "assistants.local.json");
    const base = { code: { id: "code", name: "代码助手", persona: "P" } };
    const upd = updateRole(emptyOverlay(), "code", { style_language: "zh", style_detail: "detailed", style_lead_conclusion: true });
    assert.equal(upd.ok, true, upd.errors.join("；"));
    const saved = saveOverlay(file, upd.overlay);
    assert.equal(saved.ok, true, saved.error);
    const back = loadOverlay(file);
    assert.equal(back.ok, true, back.error);
    const merged = mergeRegistry(base, back.overlay);
    assert.equal(merged.registry.code.style_language, "zh");
    assert.equal(merged.registry.code.style_detail, "detailed");
    assert.equal(merged.registry.code.style_lead_conclusion, true);
    assert.equal(stylePromptPrefix(merged.registry.code), "【输出风格】输出语言：中文；详略：详细；结论前置：是");

    // 老覆盖层只改了模型：合并出来的角色没有风格键 → 一个字都不注入。
    const plain = mergeRegistry(base, { version: 1, roles: { code: { model: "deepseek-v4" } } });
    assert.equal(plain.registry.code.style_language, undefined);
    assert.equal(stylePromptPrefix(plain.registry.code), "");
    const promptBody = "任务：读 readme.md\n\n【工具复用约定】\n- 复用现成工具。";
    assert.equal(applyStylePrefix(stylePromptPrefix(plain.registry.code), promptBody), promptBody);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("新增角色的默认值：三个风格字段都是「不干预」（空串 / false）", () => {
  const added = addRole(emptyOverlay(), "mine", { name: "我的助手", description: "测试用" });
  assert.equal(added.ok, true, added.errors.join("；"));
  const merged = mergeRegistry({ code: { id: "code" } }, added.overlay);
  assert.equal(merged.registry.mine.style_language, "");
  assert.equal(merged.registry.mine.style_detail, "");
  assert.equal(merged.registry.mine.style_lead_conclusion, false);
  assert.equal(stylePromptPrefix(merged.registry.mine), "");
});

// ── 5. 设置页：行数据回填 + 三个控件 + 能提交（与 settings-crud 同款假 React） ──

const clientSrc = readFileSync(join(here, "..", "lib", "client.js"), "utf8");
let bundleDef = null;
new Function("window", clientSrc)({ __ModuleLoader__: { load: (d) => { bundleDef = d } } });
assert.equal(bundleDef && bundleDef.id, "dsh-plugin-byk-agents", "bundle 必须以 dsh-plugin-byk-agents 注册");

const store = { hooks: [], cursor: 0, mounted: false, dirty: false, effects: [] };
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useRef: (init) => { const i = store.cursor++; if (store.hooks.length <= i) store.hooks[i] = { current: init }; return store.hooks[i] },
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useState: (init) => {
    const i = store.cursor++;
    if (store.hooks.length <= i) store.hooks[i] = typeof init === "function" ? init() : init;
    const set = (v) => { store.hooks[i] = typeof v === "function" ? v(store.hooks[i]) : v; store.dirty = true };
    return [store.hooks[i], set];
  },
  useEffect: (fn) => { store.cursor++; if (!store.mounted) store.effects.push(fn); },
};
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.document = { createElement: () => ({ setAttribute() {}, textContent: "" }), head: { appendChild() {} } };

const client = bundleDef.factory((name) => {
  if (name === "react") return fakeReact;
  throw new Error("unexpected require: " + name);
});
const T = client.__test;

const registered = [];
const slots = {
  inject: (name, fn) => { fn() },
  register: (spec, comp) => { registered.push({ spec, comp }); return () => {} },
};
const uiSession = {
  sessionStatus: { getSnapshot: () => new Map(), subscribe: () => () => {} },
  sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
};
const ctx = { get: (n) => (n === "slots" ? slots : n === "uiSession" ? uiSession : undefined), effect: (fn) => fn() };
client.apply(ctx);

const SECTION = registered.filter((r) => r.spec.name === "settings.section" && r.spec.id === "byk-agents")[0];
assert.ok(SECTION, "必须注册 settings.section");
const Section = SECTION.comp;
const PROPS = { slotsProps: {}, diagnosticsTarget: () => undefined };

let fetchCalls = [];
const reply = () => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, assistants: ROWS, overlayPath: "C:\\byk\\assistants.local.json" }) });
const listReply = (rows) => () => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, assistants: rows, overlayPath: "C:\\byk\\assistants.local.json" }) });
globalThis.fetch = (url, init) => { const body = JSON.parse(init.body); fetchCalls.push({ url, body }); return Promise.resolve(reply(body)); };

const ROWS = [{
  id: "code", name: "代码助手", enabled: true, origin: "builtin",
  originText: "内置角色（byk/roles.py），覆盖层未改动", editedFields: [],
  routeText: "deepseek-official / deepseek-flash", routeSummary: "低谷期",
  route: { backend: "llm", provider: "deepseek-official", model: "deepseek-flash" }, unavailable: "",
  style_language: "zh", style_detail: "brief", style_lead_conclusion: true,
}];

function scenario() {
  store.hooks = []; store.cursor = 0; store.mounted = false; store.dirty = false; store.effects = [];
  fetchCalls = [];
}
function expand(node) {
  let n = node; let guard = 0;
  while (n && typeof n === "object" && typeof n.type === "function" && guard < 4) { n = n.type(n.props); guard++ }
  return n;
}
function render() {
  let out = null; let guard = 0;
  do {
    store.dirty = false; store.cursor = 0;
    out = expand(Section(PROPS));
    if (!store.mounted) {
      store.mounted = true;
      const fns = store.effects; store.effects = [];
      for (const fn of fns) { const c = fn(); void c }
    }
    guard++;
  } while (store.dirty && guard < 12);
  return out;
}
const flush = () => new Promise((r) => setTimeout(r, 0));
function collect(node, pred) {
  const out = [];
  const walk = (n) => {
    if (n === null || n === undefined) return;
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (typeof n !== "object") return;
    if (pred(n)) out.push(n);
    if (n.children) walk(n.children);
  };
  walk(node);
  return out;
}
function text(node) {
  const bits = [];
  const walk = (n) => {
    if (n === null || n === undefined) return;
    if (typeof n === "string" || typeof n === "number") { bits.push(String(n)); return }
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.children) walk(n.children);
  };
  walk(node);
  return bits.join(" | ");
}
const buttons = (root, label) => collect(root, (n) => n.props && (n.props.className || "").indexOf("byk-set-btn") === 0 && text(n) === label);
const fieldCtl = (root, key) => collect(root, (n) => n.props && n.props["data-field"] === key)[0];
const controls = (root) => collect(root, (n) => n.props && typeof n.props["data-field"] === "string");

test("设置页：三个控件存在（两个下拉 + 一个勾选），并按行数据回填", async () => {
  scenario();
  globalThis.fetch = (url, init) => { const body = JSON.parse(init.body); fetchCalls.push({ url, body }); return Promise.resolve(listReply(ROWS)(body)) };
  render(); await flush();
  let tree = render();
  buttons(tree, "编辑")[0].props.onClick();
  tree = render();
  assert.equal(controls(tree).length, 20, "编辑表单：基础信息 4 + 个性与风格 5 + 工具与成本 11");
  assert.ok(text(tree).includes("个性与风格"));

  const lang = fieldCtl(tree, "style_language");
  assert.equal(lang.type, "select", "输出语言是下拉框");
  assert.deepEqual(lang.children[0].map((c) => c.props.value), ["", "zh", "en"]);
  assert.deepEqual(lang.children[0].map((c) => c.children[0]), ["（不设置）", "中文", "英文"]);
  assert.equal(lang.props.value, "zh", "要用当前值回填");

  const detail = fieldCtl(tree, "style_detail");
  assert.equal(detail.type, "select", "详略程度是下拉框");
  assert.deepEqual(detail.children[0].map((c) => c.props.value), ["", "brief", "standard", "detailed"]);
  assert.deepEqual(detail.children[0].map((c) => c.children[0]), ["（不设置）", "简要", "标准", "详细"]);
  assert.equal(detail.props.value, "brief");

  const lead = fieldCtl(tree, "style_lead_conclusion");
  assert.equal(lead.props.type, "checkbox", "结论前置是勾选框");
  assert.equal(lead.props.checked, true, "true 要回填成已勾选");
});

test("设置页：改过的才提交（下拉 / 勾选），未改动不提交、清空能清空", async () => {
  scenario();
  globalThis.fetch = (url, init) => { const body = JSON.parse(init.body); fetchCalls.push({ url, body }); return Promise.resolve(listReply(ROWS)(body)) };
  render(); await flush();
  let tree = render();
  buttons(tree, "编辑")[0].props.onClick();
  tree = render();
  const b0 = fetchCalls.length;
  buttons(tree, "保存")[0].props.onClick();
  await flush();
  const untouched = fetchCalls[b0].body.fields;
  assert.deepEqual(untouched, { name: "代码助手", backend: "llm", provider: "deepseek-official", model: "deepseek-flash" },
    "三个风格字段没改过就一个都不提交");
  assert.equal("style_language" in untouched, false);
  assert.equal("style_detail" in untouched, false);
  assert.equal("style_lead_conclusion" in untouched, false);

  scenario();
  globalThis.fetch = (url, init) => { const body = JSON.parse(init.body); fetchCalls.push({ url, body }); return Promise.resolve(listReply(ROWS)(body)) };
  render(); await flush();
  tree = render();
  buttons(tree, "编辑")[0].props.onClick();
  tree = render();
  fieldCtl(tree, "style_language").props.onChange({ target: { value: "en" } });
  tree = render();
  fieldCtl(tree, "style_lead_conclusion").props.onChange({ target: { checked: false } });
  tree = render();
  const before = fetchCalls.length;
  buttons(tree, "保存")[0].props.onClick();
  await flush();
  assert.deepEqual(fetchCalls[before].body, {
    action: "update-role", roleId: "code",
    fields: {
      name: "代码助手", backend: "llm", provider: "deepseek-official", model: "deepseek-flash",
      style_language: "en", style_lead_conclusion: false,
    },
  }, "改过的下拉与勾选要进请求体，没改的 style_detail 不提交");

  // 纯函数层：清空（不设置 / 取消勾选）必须活到请求体里，否则清不掉。
  const row = buildAssistantRows({
    ids: ["code"],
    registry: { code: { id: "code", name: "代码助手", style_language: "zh", style_detail: "brief", style_lead_conclusion: true } },
    overlay: null,
  })[0];
  const view = T.assistantEditView(row);
  assert.equal(view.style_language, "zh");
  assert.equal(view.style_detail, "brief");
  assert.equal(view.style_lead_conclusion, true);
  const unchanged = T.changedFields(view, view);
  for (const key of ["style_language", "style_detail", "style_lead_conclusion"]) {
    assert.equal(key in unchanged, false, "回填后原样保存 = 不提交 " + key);
  }
  const cleared = T.changedFields({ ...view, style_language: "", style_detail: "" }, view);
  assert.equal(cleared.style_language, "");
  assert.equal(cleared.style_detail, "");
  assert.deepEqual(T.crudBody("update-role", "code", T.cleanFields({ style_language: "", style_detail: "" })),
    { action: "update-role", roleId: "code", fields: { style_language: "", style_detail: "" } },
    "空串必须活到请求体里");
  assert.equal(T.changedFields({ ...view, style_lead_conclusion: false }, view).style_lead_conclusion, false,
    "取消勾选要提交 false");
});

test("设置页：非法枚举值被中文提示拦下，不发请求", async () => {
  scenario();
  globalThis.fetch = (url, init) => { const body = JSON.parse(init.body); fetchCalls.push({ url, body }); return Promise.resolve(listReply(ROWS)(body)) };
  render(); await flush();
  let tree = render();
  buttons(tree, "编辑")[0].props.onClick();
  tree = render();
  fieldCtl(tree, "style_language").props.onChange({ target: { value: "fr" } });
  tree = render();
  const before = fetchCalls.length;
  buttons(tree, "保存")[0].props.onClick();
  tree = render();
  assert.equal(fetchCalls.length, before, "非法值不许发请求");
  assert.ok(text(tree).includes("输出语言只能选"), "要给出中文可读提示：" + text(tree).slice(-160));
});
