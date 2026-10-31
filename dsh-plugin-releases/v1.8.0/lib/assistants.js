/**
 * 助手覆盖层（assistants.local.json）：不改 byk/roles.py、不重建插件、不重启 DSH，
 * 就能给 BYK 的助手改名 / 改描述 / 改人格 / 停用 / 换模型，并**新增任意角色 id**。
 *
 * 用户拍板的规则：
 *   1. 允许新增任意助手 id；
 *   2. 内置角色（roles.py 里已有的）可以改名 / 停用 / 换模型，**不可删除**；
 *   3. 覆盖层文件不存在 = 合法的空覆盖，不是错误；
 *      覆盖层文件坏了 / 结构非法 = 明确报错（连文件路径一起报），绝不静默忽略。
 *
 * 除 loadOverlay / saveOverlay 之外全是纯函数：吃普通对象、吐普通对象，不改入参，
 * 也不碰文件系统。设置页（s4/s5）可以直接复用这些纯函数。
 *
 * 覆盖层文件结构（version 可省）：
 *   {
 *     "version": 1,
 *     "roles": {
 *       "code":   { "name": "代码助手（改过名的）", "enabled": false, "model": "x/y" },
 *       "writer": { "name": "写作助手", "description": "...", "persona": "..." }
 *     },
 *     "removed": ["old-added-role"]
 *   }
 * roles 里已存在于注册表（roles.py）的 id = 打补丁；不存在的 id = 新增角色。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { BACKENDS } from "./routing.js";

/** 覆盖层结构版本。文件里写的 version 不得高于它。 */
export const OVERLAY_VERSION = 1;

/** 默认覆盖层文件（相对 bykRoot 的路径）。绝对路径用 defaultOverlayPath(bykRoot)。 */
export const DEFAULT_OVERLAY_PATH = "byk/assistants.local.json";

/** 角色 id 规范：小写字母开头，只含小写字母/数字/下划线/连字符，最长 32 字符。 */
export const ROLE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** 覆盖层顶层允许的键。其余键报错 —— 防止把 roles 写成 role 这种静默失效的 typo。 */
const OVERLAY_KEYS = ["version", "roles", "removed", "note", "$schema"];

/**
 * 角色补丁允许的字段。
 * label 是 name 的别名（设置页里"标签"这个词更顺手），写进覆盖层后统一归一成 name。
 */
const PATCH_STRING_FIELDS = [
  "name", "label", "description", "persona", "persona_subagent",
  "model", "provider", "backend", "reasoningEffort", "sandbox", "color", "note",
];
const PATCH_BOOL_FIELDS = ["enabled", "style_lead_conclusion"];
/**
 * 枚举字段：输出风格。空串 = 未设置（不干预）——设置页「清空」发的就是空串，
 * 必须放行，否则清不掉；其余只认下面列出的取值。
 */
const PATCH_ENUM_FIELDS = {
  style_language: ["zh", "en"],
  style_detail: ["brief", "standard", "detailed"],
};
/**
 * 数值字段：timeout_s（秒）/ max_output_tokens（单次输出 token 上限）/
 * daily_budget_cny（每日预算，人民币元）。
 * 后两个的 0 = 不限制。0 **不是**「未设置」：老覆盖层 / roles.py 里没有这两个键时，
 * 合并后的 meta 上是 undefined，roleLimits() 一并按 0（不限制）处理。
 */
const PATCH_NUMBER_FIELDS = ["timeout_s", "max_output_tokens", "daily_budget_cny"];
const NUMBER_FIELD_RULES = {
  timeout_s: { allowZero: false, integer: false, message: "必须是正数（秒）" },
  max_output_tokens: { allowZero: true, integer: true, message: "必须是正整数（0 表示不限制）" },
  daily_budget_cny: { allowZero: true, integer: false, message: "必须是正数（0 表示不限制）" },
};
/** 工具名单：字符串数组（去重、去空白）。两者都为空 = 不限制（见本文件末尾的映射一节）。 */
const PATCH_ARRAY_FIELDS = ["tools_allow", "tools_deny"];
const PATCH_FIELDS = PATCH_STRING_FIELDS.concat(
  PATCH_BOOL_FIELDS, PATCH_NUMBER_FIELDS, PATCH_ARRAY_FIELDS, Object.keys(PATCH_ENUM_FIELDS),
);

/** 新增一个角色至少要写出来的字段（缺了在合并前报错，不静默补默认值）。 */
const ADD_REQUIRED_FIELDS = ["name", "description"];

/** roles.py 的注册表里以 _ 开头的键（例如 _fallback）是元数据，不是角色。 */
const META_PREFIX = "_";

/** 新增角色的字段默认值（patch 里写了的以 patch 为准）。 */
const ROLE_DEFAULTS = {
  color: "",
  persona: "",
  persona_subagent: "",
  model: "",
  provider: "",
  sandbox: "workspace-write",
  timeout_s: 1800,
  enabled: true,
  note: "",
  // 成本上限：0 = 不限制。注意 0 **不是**「未设置」：老覆盖层 / roles.py 里没有
  // 这两个键时 meta 上是 undefined，roleLimits() 同样返回 0（不限制）。
  max_output_tokens: 0,
  daily_budget_cny: 0,
  // 输出风格：空串 / false = 未设置（不干预）。三项全未设置时提示里一个字都不加。
  style_language: "",
  style_detail: "",
  style_lead_conclusion: false,
  // 工具名单的默认值与 ROLE_DEFAULTS 其余项一致：空数组 = 不限制。
  tools_allow: [],
  tools_deny: [],
};

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 是不是元数据键（_fallback 之类）。 */
function isMetaKey(id) {
  return typeof id === "string" && id.startsWith(META_PREFIX);
}

/** 覆盖层的默认绝对路径：<bykRoot>/byk/assistants.local.json。 */
export function defaultOverlayPath(bykRoot) {
  return join(String(bykRoot || ""), "byk", "assistants.local.json");
}

/** 一份合法的空覆盖（文件不存在时用它）。 */
export function emptyOverlay() {
  return { version: OVERLAY_VERSION, roles: {}, removed: [] };
}

/** 注册表里真正是角色的 id（按注册表的原始顺序，排除 _fallback 这类元数据键）。 */
export function roleIdsIn(registry) {
  return Object.keys(registry || {}).filter((k) => !isMetaKey(k));
}

/**
 * 工具名单归一：去首尾空白、去重，顺序不变。
 * 非字符串元素与空串**原样留下**（归一阶段不吞错），由 toolListError 给出中文错误。
 */
function normalizeToolList(value) {
  if (!Array.isArray(value)) return value;
  const out = [];
  const seen = new Set();
  for (const item of value) {
    const v = typeof item === "string" ? item.trim() : item;
    if (typeof v === "string") {
      if (seen.has(v)) continue;
      seen.add(v);
    }
    out.push(v);
  }
  return out;
}

/** label 只是 name 的别名；工具名单去重去空白；其余字段原样保留。 */
function normalizePatch(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    const key = k === "label" ? "name" : k;
    out[key] = PATCH_ARRAY_FIELDS.includes(key) ? normalizeToolList(v) : v;
  }
  return out;
}

/** 错误文案里展示一个值：字符串原样（不额外加引号），其余用 JSON。 */
function valueText(v) {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  return JSON.stringify(v);
}

/** 逐字段校验一个角色补丁；错误追进 errors。 */
function checkPatchFields(label, patch, errors) {
  for (const [f, v] of Object.entries(patch)) {
    if (!PATCH_FIELDS.includes(f)) {
      errors.push(label + "." + f + "：未知字段（允许：" + PATCH_FIELDS.join(", ") + "）");
      continue;
    }
    if (PATCH_STRING_FIELDS.includes(f)) {
      if (typeof v !== "string") errors.push(label + "." + f + " 必须是字符串");
    } else if (PATCH_BOOL_FIELDS.includes(f)) {
      if (typeof v !== "boolean") errors.push(label + "." + f + " 必须是布尔值（true / false），当前是 " + valueText(v));
    } else if (has(PATCH_ENUM_FIELDS, f)) {
      const allowed = PATCH_ENUM_FIELDS[f];
      // 空串 = 未设置（不干预）：设置页清空时发的就是空串，必须放行才能真的清掉。
      if (v !== "" && allowed.indexOf(v) < 0) {
        errors.push(label + "." + f + " 只能是 " + allowed.join(" 或 ") + "，当前是 " + valueText(v));
      }
    } else if (PATCH_NUMBER_FIELDS.includes(f)) {
      const rule = NUMBER_FIELD_RULES[f] || { allowZero: false, integer: false, message: "必须是正数" };
      const okNumber = Number.isFinite(v) && (rule.allowZero ? v >= 0 : v > 0) &&
        (!rule.integer || Number.isInteger(v));
      if (!okNumber) errors.push(label + "." + f + " " + rule.message);
    } else if (PATCH_ARRAY_FIELDS.includes(f)) {
      const why = toolListError(f, v);
      if (why) errors.push(label + "." + why);
    }
    if (f === "backend" && typeof v === "string" && !BACKENDS.includes(v)) {
      errors.push(label + ".backend 只能是 " + BACKENDS.join(" / ") + "，实际是 " + JSON.stringify(v));
    }
  }
}

/**
 * 一个角色生效的成本上限（吃合并后的注册表行）。
 * 0 / 缺失 / 非法值一律 = 不限制（0），不会把"没配"当成"配了 0 元"，也不报错。
 * @returns {{maxOutputTokens:number, dailyBudgetCny:number}} 0 表示不限制
 */
export function roleLimits(meta) {
  const m = isPlainObject(meta) ? meta : {};
  const limit = Number(m.max_output_tokens);
  const budget = Number(m.daily_budget_cny);
  return {
    maxOutputTokens: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0,
    dailyBudgetCny: Number.isFinite(budget) && budget > 0 ? budget : 0,
  };
}

/**
 * 校验一份覆盖层对象。
 * @param overlay 待校验的对象（一般是 JSON.parse 的结果）。
 * @param opts 可选 { builtinIds }：给了才能判断"哪些是内置角色"，
 *   从而补上两条**只有对照注册表才判得出来**的规则：
 *     ・内置角色不可删除（removed 里出现内置 id 直接报错）；
 *     ・新增角色必须带最小必需字段。
 * @returns {ok, errors[]}
 */
export function validateOverlay(overlay, opts) {
  const o = opts || {};
  const builtinIds = Array.isArray(o.builtinIds) ? o.builtinIds : null;
  const errors = [];

  if (!isPlainObject(overlay)) {
    const what = overlay === null ? "null" : Array.isArray(overlay) ? "数组" : typeof overlay;
    return { ok: false, errors: ["覆盖层必须是一个 JSON 对象，实际是 " + what] };
  }

  for (const key of Object.keys(overlay)) {
    if (!OVERLAY_KEYS.includes(key)) {
      errors.push("未知顶层键 " + JSON.stringify(key) + "（允许：" + OVERLAY_KEYS.join(", ") + "）");
    }
  }

  if (overlay.version !== undefined) {
    if (!Number.isInteger(overlay.version) || overlay.version < 1) {
      errors.push("version 必须是 ≥1 的整数");
    } else if (overlay.version > OVERLAY_VERSION) {
      errors.push("version " + overlay.version + " 高于本插件支持的 " + OVERLAY_VERSION + "：请升级插件");
    }
  }

  const roles = overlay.roles;
  if (roles !== undefined) {
    if (!isPlainObject(roles)) {
      errors.push("roles 必须是对象");
    } else {
      for (const [id, patch] of Object.entries(roles)) {
        if (!ROLE_ID_RE.test(id)) {
          errors.push("roles[" + JSON.stringify(id) + "]：角色 id 不合法（要求 " + ROLE_ID_RE.source + "）");
          continue;
        }
        if (!isPlainObject(patch)) {
          errors.push("roles." + id + " 必须是对象");
          continue;
        }
        checkPatchFields("roles." + id, patch, errors);
        if (builtinIds && !builtinIds.includes(id)) {
          for (const req of ADD_REQUIRED_FIELDS) {
            if (typeof patch[req] !== "string" || !patch[req].trim()) {
              errors.push("roles." + id + "：新增角色缺必需字段 " + req +
                "（新增角色至少要写 " + ADD_REQUIRED_FIELDS.join(" 与 ") + "）");
            }
          }
        }
      }
    }
  }

  const removed = overlay.removed;
  if (removed !== undefined) {
    if (!Array.isArray(removed)) {
      errors.push("removed 必须是数组");
    } else {
      const seen = new Set();
      for (const id of removed) {
        if (!ROLE_ID_RE.test(id)) {
          errors.push("removed 里的 " + JSON.stringify(id) + " 不是合法角色 id");
          continue;
        }
        if (seen.has(id)) {
          errors.push("removed 里 " + JSON.stringify(id) + " 重复");
          continue;
        }
        seen.add(id);
        if (builtinIds && builtinIds.includes(id)) {
          errors.push("removed 里的 " + JSON.stringify(id) +
            " 是内置角色：内置角色不可删除，只能停用（roles." + id + ".enabled = false）");
        }
        if (isPlainObject(roles) && has(roles, id)) {
          errors.push("removed 里的 " + JSON.stringify(id) + " 同时出现在 roles 里，两处互相矛盾");
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 读一份覆盖层文件。
 * 文件不存在 = 合法空覆盖（ok:true, existed:false），**不是**错误。
 * 文件存在但坏 JSON / 结构非法 = ok:false + 可读的 error（带文件路径），不静默。
 * @param filePath 覆盖层绝对路径。
 * @returns {ok, overlay?|error?, path, existed, errors[]}
 */
export function loadOverlay(filePath) {
  const path = String(filePath || "");
  if (!path || !existsSync(path)) {
    return { ok: true, overlay: emptyOverlay(), path, existed: false, errors: [] };
  }
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const msg = path + " 读不出来：" + String(err && err.message);
    return { ok: false, error: msg, path, existed: true, errors: [msg] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch (err) {
    const msg = path + " 不是合法 JSON：" + String(err && err.message);
    return { ok: false, error: msg, path, existed: true, errors: [msg] };
  }
  const v = validateOverlay(parsed);
  if (!v.ok) {
    const msg = path + " 结构非法：" + v.errors.join("；");
    return { ok: false, error: msg, path, existed: true, errors: v.errors };
  }
  return { ok: true, overlay: parsed, path, existed: true, errors: [] };
}

/** 覆盖层改了 persona 但没改 persona_subagent 时，把 roles.py 追加的那段子智能体补充继承下来。 */
function deriveSubagentPersona(base, persona) {
  const oldPersona = typeof base.persona === "string" ? base.persona : "";
  const oldSub = typeof base.persona_subagent === "string" ? base.persona_subagent : "";
  if (oldPersona && oldSub.startsWith(oldPersona)) return persona + oldSub.slice(oldPersona.length);
  return persona;
}

/** 把补丁盖到一个已有角色上，返回**新的**对象（不改入参）。 */
function applyPatch(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = v;
  if (has(patch, "persona") && !has(patch, "persona_subagent")) {
    out.persona_subagent = deriveSubagentPersona(base, patch.persona);
  }
  return out;
}

/** 用一个补丁造出一个新角色。 */
function newRole(id, patch) {
  const persona = typeof patch.persona === "string" ? patch.persona : "";
  const out = { id, ...ROLE_DEFAULTS, ...patch, persona };
  if (!has(patch, "persona_subagent")) out.persona_subagent = persona;
  // 空数组不能共用 ROLE_DEFAULTS 里的同一个实例：两个新角色拿到的是两份独立的 []。
  if (!has(patch, "tools_allow")) out.tools_allow = [];
  if (!has(patch, "tools_deny")) out.tools_deny = [];
  return out;
}

/**
 * 基准注册表 + 覆盖层 -> 合并结果。
 * 覆盖层非法时**抛错**（不是返回半个结果）：调用方要么先用 validateOverlay 自查，
 * 要么就吃这个异常，绝不能拿着"看起来还行"的注册表往下跑。
 *
 * 顺序契约：registry 的键序 = 基准注册表原样（含 _fallback 的位置），新增角色追加在最后；
 * 同一个 id 不会出现两次（对象键天然去重）。
 *
 * @param baseRegistry byk.cli roles --json 的结果（或任何同结构的表）。
 * @param overlay 覆盖层对象；null / undefined / 空对象都等于"没有覆盖层"。
 * @returns {registry, builtinIds[], addedIds[], disabledIds[], removedIds[]}
 */
export function mergeRegistry(baseRegistry, overlay) {
  const base = isPlainObject(baseRegistry) ? baseRegistry : {};
  const builtinIds = roleIdsIn(base);
  const raw = overlay === undefined || overlay === null ? {} : overlay;

  const v = validateOverlay(raw, { builtinIds });
  if (!v.ok) throw new Error("助手覆盖层非法：" + v.errors.join("；"));

  const ovRoles = isPlainObject(raw.roles) ? raw.roles : {};
  const removed = Array.isArray(raw.removed) ? raw.removed.slice() : [];
  // 只有"不是内置角色"的 id 才删得掉（内置的会被上面的校验拦下来）。
  const removedIds = removed.filter((id) => !builtinIds.includes(id));
  const addedIds = Object.keys(ovRoles).filter((id) => !builtinIds.includes(id) && !removedIds.includes(id));

  const registry = { ...base };
  for (const [id, patch] of Object.entries(ovRoles)) {
    if (removedIds.includes(id)) continue;
    const flat = normalizePatch(patch);
    registry[id] = builtinIds.includes(id) ? applyPatch(base[id] || {}, flat) : newRole(id, flat);
  }

  const disabledIds = roleIdsIn(registry).filter((id) => registry[id] && registry[id].enabled === false);
  return { registry, builtinIds, addedIds, disabledIds, removedIds };
}

/**
 * 当前生效的角色 id 列表：内置 ∪ 新增 − 删除，顺序稳定（内置按注册表原序，新增追加在后）。
 * 默认**包含已停用**的角色（它们仍然"存在"，只是执行时会被明确拒绝）；
 * 只想拿到可调用的那些，传 { includeDisabled: false }。
 */
export function roleIdsOf(baseRegistry, overlay, opts) {
  const m = mergeRegistry(baseRegistry, overlay);
  const ids = roleIdsIn(m.registry);
  if (opts && opts.includeDisabled === false) {
    return ids.filter((id) => m.registry[id] && m.registry[id].enabled !== false);
  }
  return ids;
}

/**
 * 说明某个角色 id 的配置来自哪一层 —— 直接拼给用户/模型看。
 * @returns {id, source, builtin, added, editedFields[], enabled, text}
 *   source: "builtin"（原样来自 roles.py）| "builtin+overlay"（内置，被覆盖层改过）
 *           | "overlay"（覆盖层新增）| "unknown"（两边都没有）
 */
export function explainPath(id, baseRegistry, overlay) {
  const base = isPlainObject(baseRegistry) ? baseRegistry : {};
  const builtin = has(base, id) && !isMetaKey(id);
  const ovRoles = isPlainObject(overlay) && isPlainObject(overlay.roles) ? overlay.roles : {};
  const patched = has(ovRoles, id);
  const editedFields = patched ? Object.keys(normalizePatch(ovRoles[id])) : [];
  const source = builtin ? (patched ? "builtin+overlay" : "builtin") : patched ? "overlay" : "unknown";

  let enabled = builtin && base[id] ? base[id].enabled !== false : true;
  if (patched && typeof ovRoles[id].enabled === "boolean") enabled = ovRoles[id].enabled;

  let text;
  if (source === "builtin") text = "内置角色（byk/roles.py），覆盖层未改动";
  else if (source === "builtin+overlay") text = "内置角色（byk/roles.py），覆盖层改了：" + editedFields.join("、");
  else if (source === "overlay") text = "覆盖层新增的角色";
  else text = "注册表和覆盖层里都没有这个 id";

  return { id, source, builtin, added: !builtin && patched, editedFields, enabled, text };
}

// ── 写操作：全部只改内存里的覆盖层对象，落盘交给 saveOverlay ──────────────

/** 深拷贝一份覆盖层，保证写操作不改调用方手里的对象。 */
function cloneOverlay(overlay) {
  const o = isPlainObject(overlay) ? overlay : {};
  return {
    ...o,
    roles: { ...(isPlainObject(o.roles) ? o.roles : {}) },
    removed: Array.isArray(o.removed) ? o.removed.slice() : [],
  };
}

function fail(overlay, errors) {
  return { ok: false, overlay: cloneOverlay(overlay), errors };
}

function succeed(overlay) {
  return { ok: true, overlay, errors: [] };
}

/** 从 opts 里取"哪些 id 是内置角色"：可以直接给 builtinIds，也可以给 baseRegistry。 */
function builtinListOf(opts) {
  const o = opts || {};
  if (Array.isArray(o.builtinIds)) return o.builtinIds;
  if (isPlainObject(o.baseRegistry)) return roleIdsIn(o.baseRegistry);
  return null;
}

/**
 * 新增一个角色。返回**新的** overlay 对象（原对象不动），不落盘。
 * @param overlay 现有覆盖层（可为 null）。
 * @param id 角色 id，必须符合 ROLE_ID_RE。
 * @param fields 至少 { name, description }；可选 persona/description/... 见 PATCH_FIELDS。
 * @param opts 可选 { builtinIds } 或 { baseRegistry }：给了就顺带拒绝"把内置角色当新角色加"。
 * @returns {ok, overlay, errors[]}
 */
export function addRole(overlay, id, fields, opts) {
  const ov = cloneOverlay(overlay);
  const errors = [];
  const patch = normalizePatch(fields);
  if (!ROLE_ID_RE.test(String(id))) {
    errors.push("角色 id 不合法（要求 " + ROLE_ID_RE.source + "）：" + JSON.stringify(String(id)));
  }
  checkPatchFields("roles." + id, patch, errors);
  for (const req of ADD_REQUIRED_FIELDS) {
    if (typeof patch[req] !== "string" || !patch[req].trim()) {
      errors.push("新增角色缺必需字段 " + req +
        "（新增角色至少要写 " + ADD_REQUIRED_FIELDS.join(" 与 ") + "）");
    }
  }
  if (has(ov.roles, id)) errors.push("覆盖层里已经有角色 id " + JSON.stringify(id) + "：要改它请用 updateRole");
  const builtinIds = builtinListOf(opts);
  if (builtinIds && builtinIds.includes(id)) {
    errors.push(JSON.stringify(id) + " 是内置角色，不能当新角色添加：要改它请用 updateRole");
  }
  if (errors.length) return fail(ov, errors);

  ov.roles[id] = patch;
  ov.removed = ov.removed.filter((x) => x !== id);
  return succeed(ov);
}

/**
 * 改一个已有角色（内置或覆盖层新增都行）。字段是**浅合并**的：只写要改的那几个。
 * @returns {ok, overlay, errors[]}
 */
export function updateRole(overlay, id, fields, opts) {
  const ov = cloneOverlay(overlay);
  const errors = [];
  const patch = normalizePatch(fields);
  if (!ROLE_ID_RE.test(String(id))) {
    errors.push("角色 id 不合法（要求 " + ROLE_ID_RE.source + "）：" + JSON.stringify(String(id)));
  }
  if (!Object.keys(patch).length) errors.push("没给要改的字段");
  checkPatchFields("roles." + id, patch, errors);
  const builtinIds = builtinListOf(opts);
  if (builtinIds && !builtinIds.includes(id) && !has(ov.roles, id)) {
    errors.push("没有角色 id " + JSON.stringify(id) + "：内置列表和覆盖层里都没有它");
  }
  if (errors.length) return fail(ov, errors);

  ov.roles[id] = { ...(ov.roles[id] || {}), ...patch };
  ov.removed = ov.removed.filter((x) => x !== id);
  return succeed(ov);
}

/**
 * 删掉一个角色。**内置角色删不掉**（返回 ok:false 并提示改用停用）；
 * 只能删覆盖层自己新增的角色。
 * @param opts { builtinIds } 或 { baseRegistry }：不传就不做"是不是内置"的判断，
 *   由 mergeRegistry 在合并时兜底报错。强烈建议传。
 * @returns {ok, overlay, errors[]}
 */
export function removeRole(overlay, id, opts) {
  const ov = cloneOverlay(overlay);
  const errors = [];
  if (!ROLE_ID_RE.test(String(id))) {
    errors.push("角色 id 不合法（要求 " + ROLE_ID_RE.source + "）：" + JSON.stringify(String(id)));
  }
  const builtinIds = builtinListOf(opts);
  if (builtinIds && builtinIds.includes(id)) {
    errors.push("内置角色 " + JSON.stringify(id) + " 不可删除，只能停用：" +
      "setEnabled(overlay, " + JSON.stringify(id) + ", false)");
  }
  if (!errors.length && builtinIds && !has(ov.roles, id)) {
    errors.push("覆盖层里没有角色 id " + JSON.stringify(id) + "，没有可删的东西");
  }
  if (errors.length) return fail(ov, errors);

  delete ov.roles[id];
  if (!ov.removed.includes(id)) ov.removed.push(id);
  return succeed(ov);
}

/**
 * 启用/停用一个角色。内置角色靠"加一条 enabled 补丁"实现，不动 roles.py。
 * @returns {ok, overlay, errors[]}
 */
export function setEnabled(overlay, id, enabled, opts) {
  const ov = cloneOverlay(overlay);
  const errors = [];
  if (!ROLE_ID_RE.test(String(id))) {
    errors.push("角色 id 不合法（要求 " + ROLE_ID_RE.source + "）：" + JSON.stringify(String(id)));
  }
  if (typeof enabled !== "boolean") errors.push("enabled 必须是布尔值");
  const builtinIds = builtinListOf(opts);
  if (builtinIds && !builtinIds.includes(id) && !has(ov.roles, id)) {
    errors.push("没有角色 id " + JSON.stringify(id) + "：内置列表和覆盖层里都没有它");
  }
  if (errors.length) return fail(ov, errors);

  ov.roles[id] = { ...(ov.roles[id] || {}), enabled };
  return succeed(ov);
}

/**
 * 把覆盖层写回磁盘（2 空格缩进 + 结尾换行）。写之前先校验结构。
 * @param filePath 目标绝对路径（父目录不存在会自动建）。
 * @param overlay 覆盖层对象。
 * @param opts 可选 { builtinIds }：给了才校验"新增角色必需字段"。
 * @returns {ok, path, error}
 */
export function saveOverlay(filePath, overlay, opts) {
  const path = String(filePath || "");
  if (!path) return { ok: false, path, error: "没给覆盖层文件路径" };
  const v = validateOverlay(overlay, opts || {});
  if (!v.ok) return { ok: false, path, error: "覆盖层结构非法，未写盘：" + v.errors.join("；") };
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(overlay, null, 2) + "\n", "utf8");
    return { ok: true, path, error: "" };
  } catch (err) {
    return { ok: false, path, error: String(err && err.message) };
  }
}

// ── 助手工具名单（tools_allow / tools_deny）→ 宿主子智能体的 toolFilter ──────
//
// 存储形状：字符串数组（去重、去空白）。语义与宿主 `subagentTools` 的 toolFilter 一致：
//   { allow?: string[], deny?: string[] }   —— allow = 只保留名单内的，deny = 去掉，deny 优先于 allow。
// 两者都为空 = 不限制：调用方（lib/index.js 的子智能体启动点）**不写** toolFilter，
// 默认路径的载荷与改动前逐字节相同。
//
// 这里同时放"映射 + 结构化拒绝"两段纯函数：index.js 只负责接线，test/tool-filter.test.js
// 可以不起宿主、不调模型直测（本文件只有 node: 依赖）。

/** 结构化拒绝的固定 code：模型/脚本按它分流，不靠中文文案匹配。 */
export const TOOL_BLOCKED_CODE = "tool-blocked-by-assistant";

/** 工具名单字段名（表单、请求体、覆盖层三处共用一份）。 */
export const TOOL_LIST_FIELDS = ["tools_allow", "tools_deny"];

/** 一个值的类型，用中文写进报错（"实际是字符串"）。 */
function valueKind(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  if (typeof v === "string") return "字符串";
  if (typeof v === "number") return "数字";
  if (typeof v === "boolean") return "布尔值";
  if (typeof v === "object") return "对象";
  return String(typeof v);
}

/**
 * 校验一个工具名单字段。合法返回空串，否则返回中文错误（**不含** roles.<id>. 前缀，由调用方拼）。
 * 错误文案是契约：test/tool-filter.test.js 与设置页的本地校验都按它断言。
 */
export function toolListError(field, value) {
  if (!Array.isArray(value)) {
    return field + " 必须是字符串数组，实际是" + valueKind(value);
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") {
      return field + " 必须是字符串数组，第 " + (i + 1) + " 项不是字符串";
    }
    if (!value[i].trim()) {
      return field + " 必须是字符串数组，第 " + (i + 1) + " 项是空字符串";
    }
  }
  return "";
}

/** 从合并后的角色对象里取一份干净的名单（缺省 / 非数组 = 空数组）。 */
function toolListOf(meta, key) {
  const raw = meta && Array.isArray(meta[key]) ? meta[key] : [];
  const out = [];
  for (const item of raw) {
    const v = typeof item === "string" ? item.trim() : "";
    if (v !== "" && out.indexOf(v) < 0) out.push(v);
  }
  return out;
}

/**
 * 助手名单 → 过滤规则。
 * @returns {ok, allow[], deny[], filter|null, conflict, conflictTools[]}
 *   ok:false 只在「allow 非空、但里面的工具全部被 deny 拦下」时出现：deny 优先的直接后果，
 *   这份配置会把所有工具都禁掉，既不能静默放行，也不能静默当成"不限制"。
 */
export function roleToolPlan(meta) {
  const allow = toolListOf(meta, "tools_allow");
  const deny = toolListOf(meta, "tools_deny");
  if (allow.length === 0 && deny.length === 0) {
    return { ok: true, allow, deny, filter: null, conflict: "", conflictTools: [] };
  }
  const conflictTools = allow.filter(function (n) { return deny.indexOf(n) >= 0; });
  const kept = allow.filter(function (n) { return deny.indexOf(n) < 0; });
  if (allow.length > 0 && kept.length === 0) {
    return {
      ok: false, allow, deny, filter: null, conflictTools,
      conflict: "tools_allow（" + allow.join("、") + "）里的工具全部被 tools_deny 拦下：" +
        "deny 优先于 allow，这份名单会把所有工具都禁掉",
    };
  }
  const filter = {};
  // allow 里与 deny 重名的先剔掉：宿主 tools.restrict() 的 admits 本来就是 deny 优先，
  // 这里让"发出去的规则"和"实际语义"一致，不必让读代码的人去猜。
  if (allow.length > 0) filter.allow = kept;
  if (deny.length > 0) filter.deny = deny;
  return { ok: true, allow, deny, filter, conflict: "", conflictTools };
}

/** 只要工具名单对应的 toolFilter：两者都空返回 null（= 不限制，调用方不写 toolFilter）。 */
export function roleToolFilter(meta) {
  const plan = roleToolPlan(meta);
  return plan.ok ? plan.filter : null;
}

/** 两条规则的固定文案：拒绝消息与测试都按它断言，避免同一句话出现两种写法。 */
const DENY_RULE_TEXT = "命中 tools_deny 禁止名单（deny 优先于 allow）";
const ALLOW_RULE_TEXT = "不在 tools_allow 允许名单里（allow 只保留名单内的工具）";

/**
 * 某个工具会被这名助手的名单怎么处理 —— "被名单拦下"的唯一判定入口。
 * @returns {blocked:boolean, rule:"deny"|"allow"|"", list, ruleText}
 *   deny 先判：同一个工具既在 allow 又在 deny 里时，算 deny 拦下的。
 */
export function toolRuleOf(meta, tool) {
  const name = String(tool === undefined || tool === null ? "" : tool).trim();
  const plan = roleToolPlan(meta);
  if (!name || !plan.ok || !plan.filter) return { blocked: false, rule: "", list: "", ruleText: "" };
  const deny = Array.isArray(plan.filter.deny) ? plan.filter.deny : [];
  const allow = Array.isArray(plan.filter.allow) ? plan.filter.allow : [];
  if (deny.indexOf(name) >= 0) {
    return { blocked: true, rule: "deny", list: "tools_deny", ruleText: DENY_RULE_TEXT };
  }
  if (allow.length > 0 && allow.indexOf(name) < 0) {
    return { blocked: true, rule: "allow", list: "tools_allow", ruleText: ALLOW_RULE_TEXT };
  }
  return { blocked: false, rule: "", list: "", ruleText: "" };
}

/**
 * 把两份过滤规则叠成宿主认识的形状：allow 取交集、deny 取并集，最后再用 deny 剔一遍 allow。
 * @param globalFilter 插件配置 subagentTools 的 toolFilter（null = inherit-all）。
 * @param roleFilter   助手自己的名单（roleToolFilter 的结果）。
 * @returns {ok, filter|null, error}
 */
export function combineToolFilters(globalFilter, roleFilter) {
  const parts = [globalFilter, roleFilter].filter(function (f) { return f && typeof f === "object"; });
  if (parts.length === 0) return { ok: true, filter: null, error: "" };
  const allows = parts
    .map(function (f) { return Array.isArray(f.allow) ? f.allow : null; })
    .filter(function (a) { return a !== null; });
  const deny = [];
  for (const f of parts) {
    for (const n of Array.isArray(f.deny) ? f.deny : []) {
      if (deny.indexOf(n) < 0) deny.push(n);
    }
  }
  let allow = null;
  if (allows.length === 1) allow = allows[0].slice();
  else if (allows.length > 1) {
    allow = allows[0].filter(function (n) {
      return allows.every(function (a) { return a.indexOf(n) >= 0; });
    });
  }
  const filter = {};
  if (allow) filter.allow = allow.filter(function (n) { return deny.indexOf(n) < 0; });
  if (deny.length > 0) filter.deny = deny;
  if (allow && filter.allow.length === 0) {
    return {
      ok: false, filter: null,
      error: "插件 subagentTools.allow 与助手的 tools_allow 没有交集（或交集全被 tools_deny 拦下）：" +
        "这份组合会禁掉所有工具",
    };
  }
  return { ok: true, filter: filter.allow || filter.deny ? filter : null, error: "" };
}

/**
 * 把过滤规则挂到 startReq 上。filter 为空时**一个键都不加** —— 默认路径（inherit-all
 * 且助手没配名单）的载荷与改动前逐字节相同。返回同一个 req，便于链式调用。
 */
export function withToolFilter(req, filter) {
  if (filter) req.toolFilter = filter;
  return req;
}

/**
 * 名单里"当前会话不可用"的工具。宿主 tools.restrict() 对未知工具名是直接抛英文错，
 * 子智能体根本起不来；所以接线前先按当前可见工具集核对一遍。
 * @param filter toolFilter
 * @param known  Set / 数组 / 任何带 has() 的对象；null = 读不到工具集，跳过预检
 * @returns [{tool, rule:"allow"|"deny", list}]
 */
export function unknownFilterTools(filter, known) {
  if (!filter || !known) return [];
  const has = typeof known.has === "function"
    ? function (n) { return known.has(n); }
    : function (n) { return known.indexOf(n) >= 0; };
  const out = [];
  for (const [rule, list] of [["allow", "tools_allow"], ["deny", "tools_deny"]]) {
    for (const name of Array.isArray(filter[rule]) ? filter[rule] : []) {
      if (!has(name)) out.push({ tool: name, rule, list });
    }
  }
  return out;
}

/**
 * 被助手名单拦下时的**结构化拒绝**。
 *
 * 为什么要自己给：宿主的 toolFilter 只是把工具从子智能体的工具面上"变没"，
 * 模型真要调用时只会拿到一句不指名道姓的未知工具错误 —— 说不清是哪个助手、
 * 命中 allow 还是 deny。这里固定四个机器可读字段（code / assistant / tool / rule），
 * 中文正文里再把"谁、因为哪条规则、拦了哪个工具"重复一遍。
 *
 * @returns {ok:false, role, model, duration_s, text} —— 形状与 byk_role 的返回值一致，
 *   text 里内嵌一行结构化 JSON（byk_role 的 output schema 不允许额外顶层字段）。
 */
export function toolBlockedResult(role, meta, tool, rule, extra) {
  const id = String(role === undefined || role === null ? "" : role);
  const label = String((meta && (meta.name || meta.label)) || id || "助手");
  const name = String(tool === undefined || tool === null ? "" : tool);
  // 没显式给规则时按名单自己判（deny 优先）；显式给则以调用方的为准（预检时更清楚是哪份名单）。
  const derived = rule === "deny" || rule === "allow" ? null : toolRuleOf(meta, name);
  const key = rule === "deny" || rule === "allow" ? rule : ((derived && derived.rule) || "deny");
  const list = key === "deny" ? "tools_deny" : "tools_allow";
  const ruleText = key === "deny" ? DENY_RULE_TEXT : ALLOW_RULE_TEXT;
  const detail = {
    ok: false,
    code: TOOL_BLOCKED_CODE,
    assistant: { id, label },
    tool: name,
    rule: key,
    list,
    ruleText,
  };
  if (extra && extra.why) detail.why = String(extra.why);
  const text = "【工具名单拒绝】助手 " + label + "（" + id + "）的工具名单拦下了 \"" + name + "\"：" + ruleText + "。" +
    (detail.why ? "\n原因：" + detail.why : "") +
    "\n结构化结果：" + JSON.stringify(detail);
  return { ok: false, role: id, model: "", duration_s: 0, text };
}

/** 中文值映射：只用于拼接提示，与校验用的枚举白名单同一套取值。 */
export const STYLE_LANGUAGE_TEXT = { zh: "中文", en: "英文" };
export const STYLE_DETAIL_TEXT = { brief: "简要", standard: "标准", detailed: "详细" };

/**
 * 输出风格 → 提示前缀。三个字段全未设置时返回空串（调用方一个字都不加）。
 * 顺序固定：输出语言 → 详略 → 结论前置；只拼真的设置过的那些项。
 * @returns 例如 "【输出风格】输出语言：中文；详略：简要；结论前置：是"
 */
export function stylePromptPrefix(meta) {
  const m = isPlainObject(meta) ? meta : {};
  const items = [];
  const lang = typeof m.style_language === "string" ? m.style_language.trim() : "";
  if (has(STYLE_LANGUAGE_TEXT, lang)) items.push("输出语言：" + STYLE_LANGUAGE_TEXT[lang]);
  const detail = typeof m.style_detail === "string" ? m.style_detail.trim() : "";
  if (has(STYLE_DETAIL_TEXT, detail)) items.push("详略：" + STYLE_DETAIL_TEXT[detail]);
  if (m.style_lead_conclusion === true) items.push("结论前置：是");
  // 三项都没设置 → 空串：调用方不会往提示里加任何一个字。
  return items.length > 0 ? "【输出风格】" + items.join("；") : "";
}

/**
 * 把输出风格前缀贴到提示最前面。
 * prefix 为空时**原样返回**任务文本（不添换行、不添空白），保证默认路径逐字节不变。
 */
export function applyStylePrefix(prefix, text) {
  const head = typeof prefix === "string" ? prefix : "";
  const body = text === undefined || text === null ? "" : String(text);
  return head ? head + "\n" + body : body;
}

/**
 * 子智能体侧的工具名单约定：只在真的配了名单时追加到 prompt。
 * 工具被宿主过滤掉之后模型看不到它，这里把"要么别试、要么按固定结构说明"讲清楚，
 * 免得它反复尝试一个不存在的工具。
 */
export function toolPolicyNote(role, meta, filter) {
  const id = String(role || "");
  const label = String((meta && (meta.name || meta.label)) || id || "助手");
  const allow = Array.isArray(filter && filter.allow) ? filter.allow : [];
  const deny = Array.isArray(filter && filter.deny) ? filter.deny : [];
  return "\n\n【工具名单】本助手（" + label + "，" + id + "）受 tools_allow / tools_deny 限制：" +
    "允许=" + (allow.length ? allow.join("、") : "（不限）") + "；" +
    "禁止=" + (deny.length ? deny.join("、") : "（无）") + "。" +
    "名单外的工具不会出现在工具面板里：确实需要时不要再尝试调用，直接按这个结构回复：" +
    `{"ok":false,"code":"${TOOL_BLOCKED_CODE}","assistant":{"id":"${id}","label":"${label}"},"tool":"<工具名>","rule":"deny|allow","text":"<中文说明>"}`;
}
