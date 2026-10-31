/**
 * 音频单实例闸门的集成测试 harness。
 *
 * 为什么不能直接在插件目录跑 node --test test/audio-gate-integration.test.js：
 * lib/index.js 会 import @deepseek-ai/dsh-tools（宿主包），插件目录里没有它。
 * 这里照 test/run-smoke.mjs 的老办法：把 lib/ + 本测试复制到临时目录，放一个
 * 只提供 defineTool 的桩包，再在那里跑 —— 不动插件目录、不动宿主真包。
 *
 * 跑法：node test/run-audio-gate.mjs
 */
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "byk-audio-gate-"));
mkdirSync(join(root, "lib"), { recursive: true });
mkdirSync(join(root, "test"), { recursive: true });
for (const f of readdirSync(join(here, "lib"))) {
  if (f.endsWith(".js") && !f.includes(".bak-")) copyFileSync(join(here, "lib", f), join(root, "lib", f));
}
copyFileSync(join(here, "package.json"), join(root, "package.json"));
copyFileSync(join(here, "test", "audio-gate-integration.test.js"), join(root, "test", "audio-gate-integration.test.js"));

const scope = join(root, "node_modules", "@deepseek-ai");
mkdirSync(scope, { recursive: true });
const stub = join(scope, "dsh-tools");
mkdirSync(stub, { recursive: true });
writeFileSync(join(stub, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-tools", version: "0.0.0-teststub", type: "module", main: "index.js", exports: { ".": "./index.js" } }, null, 2));
writeFileSync(join(stub, "index.js"), "export function defineTool(def) { return def; }\nexport default { defineTool };\n");

// 宿主真包按真实副本复制（junction 在 rmSync(recursive) 时会删进目标目录）
const hostScope = "C:/coding/DSH Home/profiles/desktop/node_modules/@deepseek-ai";
for (const pkg of ["schemastery", "cosmokit"]) {
  const from = join(hostScope, pkg);
  if (!existsSync(from)) {
    console.error("找不到依赖 " + pkg + "：" + from);
    process.exit(2);
  }
  cpSync(from, join(scope, pkg), { recursive: true, dereference: true });
}

const r = spawnSync(process.execPath, [join(root, "test", "audio-gate-integration.test.js")], {
  cwd: root, stdio: "inherit",
  env: { ...process.env, BYK_ROOT: process.env.BYK_ROOT || "C:/Projects/byk" },
});
rmSync(root, { recursive: true, force: true });
process.exit(r.status === null ? 1 : r.status);
