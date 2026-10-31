/**
 * 集成测试：把 lib/index.js 真的 apply 起来，验证音频单实例闸门确实挂在
 * byk_role 的 task 组装入口上（而不是只存在于 audio-guard.js 的单测里）。
 *
 * 只测「拒绝」路径：拒绝发生在转写/起子智能体之前，所以本文件不联网、不花一分钱。
 * 需要 bykRoot 下能跑 python -m byk.cli roles --json；读不到时按 smoke.test.js 的约定打 SKIP。
 *
 * 跑法：node --test test/audio-gate-integration.test.js
 */
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

const BYK_ROOT = process.env.BYK_ROOT || "C:/Projects/byk";
const PYTHON = process.env.BYK_PYTHON || BYK_ROOT + "/.venv/Scripts/python.exe";

const tools = new Map();
const starts = [];
const ctx = {
  logger: { info() {}, warn() {}, debug() {} },
  systemPrompt: { getSectionOrder: () => 50, section: () => () => {} },
  tools: { register: (t) => { tools.set(t.name, t); return () => {}; } },
  subagents: {
    list: () => ["spawn", "fork"],
    getProvider: () => ({ capabilities: { agentOptions: true, persona: true } }),
    start: async (providerName, req) => {
      starts.push({ providerName, req });
      return {
        result: Promise.resolve({ output: [{ type: "text", text: "桩回复" }], stopReason: "completed" }),
        dispose: async () => {},
      };
    },
  },
  get: () => undefined,
};

apply(ctx, { bykRoot: BYK_ROOT, python: PYTHON, timeoutMs: 60000, audioGuard: {} });
const role = tools.get("byk_role");
assert.ok(role, "byk_role 应该已注册");

const exec0 = { signal: undefined, agent: { session: { id: "gate-integration", header: { delegationDepth: 0 } } } };
const UNREADABLE = /无法读取角色定义/;

const r1 = await role.execute({ role: "audio", task: "转写 D:\\a\\1.mp3 和 D:\\a\\2.mp3" }, exec0);
if (UNREADABLE.test(String(r1.text))) {
  console.log("SKIP: role registry unreadable: " + String(r1.text).slice(0, 120));
  process.exit(0);
}

// 1) 一条任务里两个音频 → 在入口被拒，且没有拉起任何子智能体
assert.equal(r1.ok, false, r1.text);
assert.match(r1.text, /音频单实例闸门/);
assert.match(r1.text, /2 个音频绝对路径/);
assert.equal(starts.length, 0, "被闸门拒绝时不该拉起子智能体");

// 2) 时间区间参数 → 拒绝
const r2 = await role.execute({ role: "audio", task: "转写 C:\\tmp\\m.mp3，只要 00:10:00-00:20:00" }, exec0);
assert.equal(r2.ok, false);
assert.match(r2.text, /切片参数/);
assert.equal(starts.length, 0);

// 3) 分片文件名 → 拒绝
const r3 = await role.execute({ role: "audio", task: "转写 C:\\tmp\\byk-asr-1\\chunk-0007.mp3" }, exec0);
assert.equal(r3.ok, false);
assert.match(r3.text, /临时分片/);
assert.equal(starts.length, 0);

// 4) 闸门只认 asr 后端：vision 角色不受影响（仍然走子智能体）
const r4 = await role.execute({ role: "vision", task: "看图 C:\\a\\x.png 的 00:10:00-00:20:00" }, exec0);
assert.equal(r4.ok, true, r4.text);
assert.equal(starts.length, 1, "vision 应正常起子智能体");

console.log("音频单实例闸门集成测试 OK：3 类形状全部在 byk_role 入口被拒，vision 不受影响");
