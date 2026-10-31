/**
 * dsh-plugin-byk-agents —— 音频单实例闸门（audio single-instance guard）
 *
 * 为什么要有这一层：
 *   规约（系统提示 + 本插件 prompt 第 176 行）已经写明「一段音频只准调用一次 audio：
 *   禁止自己切分、禁止逐段循环调用」。但规约只是**提示层**约束：主控 LLM 完全可能
 *   （也确实发生过，见 m00114 第 3 条投诉）把一条 70MB 的录音用 ffmpeg 切成近百个分片，
 *   然后逐片调用 byk_role(role=audio)。每一次调用都是一个独立子智能体：人格重新注入、
 *   上下文重建、预算重新记账，一份汇总被拆成近百份互不相识的结果。
 *   提示层管不住的，只能在 byk 的 task 组装入口用代码兜住：真正转写之前先扫一遍任务文本，
 *   命中下面四类形状就**直接拒绝执行**，并给出可执行的改法。
 *
 * 四类形状（顺序即检查顺序）：
 *   1. chunk-path —— 路径本身就是切好的临时分片（chunk-0007.mp3 / part_3.wav / %TEMP%\byk-asr-*）
 *   2. slice-hint —— 任务文本里带时间范围 / ffmpeg -ss、-t / 「第 3/100 段」这类切片参数
 *   3. multi-path —— 一次任务里出现多个音频绝对路径（默认上限 1）
 *   4. fanout     —— 同一段音频的分片在窗口期内被反复送进来（默认 30 分钟 5 次）
 *
 * 为什么独立成文件、而不是塞进 asr.js：
 *   这一层判断的是「任务是怎么写的」，与「音频怎么转写」正交。asr.js 只负责一个文件
 *   （内部含 >20MB 自动分段），可以单独测；这里只做纯文本/路径判断 + 一个进程内台账，
 *   不碰网络、不碰磁盘，node --test 里可以全桩跑。
 *
 * 拒绝之外的唯一出路是配置：
 *   audioGuard: { enabled, maxFilesPerTask, maxCallsPerFamily, windowMinutes }
 *   —— 默认值就是「一段音频一次调用」，调大即显式放弃这条保护，不改代码。
 */
import { extname } from "node:path";
import { findAllAudioPaths } from "./asr.js";

/** 闸门默认值。数字都取了「宁可误伤一次，也不放任拆成 100 次」的一侧。 */
export const DEFAULT_GUARD_CONFIG = {
  enabled: true,
  /** 一次任务最多允许出现几个音频绝对路径 */
  maxFilesPerTask: 1,
  /** 同一段音频的分片在窗口期内最多被送进来几次 */
  maxCallsPerFamily: 5,
  /** 上面那个「窗口期」有多长（分钟） */
  windowMinutes: 30,
};

/** 切好的临时分片文件名：chunk-0007.mp3 / part_3.wav / segment-12.m4a / split01.flac */
const CHUNK_NAME_RE = /(?:^|[\\/])(?:chunk|part|seg|segment|piece|clip|split)[-_. ]?\d{1,4}\.[a-z0-9]+$/i;
/** 本插件/人工用 ffmpeg 切出来的临时目录：%TEMP%\byk-asr-xxxx（只在任务文本里出现才算可疑） */
const TMP_CHUNK_DIR_RE = /[\\/]byk-(?:asr|chunk|split)-[^\\/\s]+[\\/]/i;

/** 任务文本里「这句话是在要求切片」的形状。全部按行/句判定，避免误伤正文描述。 */
const SLICE_PATTERNS = [
  // 00:10:00-00:20:00 / 12:30~22:00（用连接符的时间区间，最像切片参数）
  { re: /\b\d{1,2}:\d{2}(?::\d{2})?\s*[-~—–]{1,2}\s*\d{1,2}:\d{2}(?::\d{2})?\b/, label: "时间区间" },
  // 从 12:30 到 22:00 / 自 00:05:00 至 00:10:00
  { re: /(?:从|自)\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:到|至)\s*\d{1,2}:\d{2}(?::\d{2})?/, label: "从…到…时间范围" },
  // ffmpeg 的 -ss 600 / -t 600（切片的典型命令行参数）
  { re: /(?:^|\s)-(?:ss|t|to)\s+\d/, label: "ffmpeg -ss/-t 参数" },
  // 第 3/100 段（N/M 这种分母，本身就是「已经切成 M 份」的自证）
  { re: /第\s*\d{1,4}\s*(?:\/|／)\s*\d{1,4}\s*(?:段|份|块)/, label: "第 N/M 段" },
  // 第 12 段：单独出现时证据很弱（「整理第 3 段提到的预算」是正常要求），
  // 只有同句里还有转写/切片类动词时才当作切片指令。
  {
    re: /第\s*\d{1,4}\s*(?:段|份|块)/,
    label: "第 N 段",
    require: /(?:转写|转录|识别|截取|切|分片|只取|只保留)/,
  },
  // chunk-0007 / part_3（路径之外的裸文件名也算）
  { re: /(?:chunk|part|seg|segment)[-_. ]?\d{1,4}\b/i, label: "分片文件名" },
  // 把…切成 100 份 / 分段成 10 段 / 截取前 30 分钟
  { re: /(?:切分|切片|切成|分段|拆成|截取)[^。；\n]{0,24}(?:段|份|块|分钟|秒)/, label: "切分指令" },
];

/** 这些词出现的那一句视为「否定/说明」，不参与切片判定（例如「不要切分」「禁止分段」）。 */
const NEGATION_RE = /(?:不要|不用|不必|禁止|严禁|不准|不许|无需|别把|而不是|避免)/;

/**
 * 归一化闸门配置：坏值一律退回默认值，绝不因为一个拼错的数字把闸门关掉。
 * @param raw 用户给的 audioGuard 配置（可能是 undefined / 空对象 / 脏值）
 * @returns 完整配置
 */
export function normalizeGuardConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    enabled: src.enabled === undefined ? DEFAULT_GUARD_CONFIG.enabled : !!src.enabled,
    maxFilesPerTask: Math.floor(num(src.maxFilesPerTask, DEFAULT_GUARD_CONFIG.maxFilesPerTask)),
    maxCallsPerFamily: Math.floor(num(src.maxCallsPerFamily, DEFAULT_GUARD_CONFIG.maxCallsPerFamily)),
    windowMinutes: num(src.windowMinutes, DEFAULT_GUARD_CONFIG.windowMinutes),
  };
}

/**
 * 把任务文本按行/句/小句切开，丢掉「否定句」。
 * 例：「不要切分，直接整段转写」切成两段，前者整句丢掉；「把音频切成 100 份分别转写」保留。
 * 之所以连逗号也切：像「转写 D:\a\x.mp3，然后整理第 3 段提到的预算」这种正常要求，
 * 不该因为前半句有「转写」就把后半句的「第 3 段」算成切片参数。
 * @returns {string[]} 参与判定的片断
 */
export function assertableSegments(text) {
  return String(text || "")
    .split(/[\n。；;，,、]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !NEGATION_RE.test(s));
}

/**
 * 扫任务文本里的切片/分片痕迹（纯函数，便于单测）。
 * @returns {{hit:string,label:string}|null} 命中的第一处
 */
export function findSliceHint(text) {
  for (const seg of assertableSegments(text)) {
    for (const p of SLICE_PATTERNS) {
      if (p.require && !p.require.test(seg)) continue;
      const m = seg.match(p.re);
      if (m) return { hit: m[0], label: p.label };
    }
  }
  return null;
}

/**
 * 路径本身是不是「切好的分片」。
 * 只认文件名里的 chunk/part/segment 序号，或 %TEMP%\byk-asr-* 这类临时目录；
 * 普通的 ep01.mp3 不算（那是独立文件，不是一段音频的分片）。
 */
export function looksLikeSplitChunk(filePath) {
  const p = String(filePath || "");
  return CHUNK_NAME_RE.test(p) || TMP_CHUNK_DIR_RE.test(p);
}

/**
 * 「同一段音频」的家族键：同目录 + 去掉分片标记与末尾序号的文件名。
 *   D:\a\会议.chunk-0003.mp3 -> d:\a\会议
 *   D:\a\会议_0007.mp3       -> d:\a\会议
 *   D:\a\ep01.mp3 / ep02.mp3 -> d:\a\ep    （同族，但只有累计到上限才拦，见 maxCallsPerFamily）
 *   D:\a\访谈.mp3            -> d:\a\访谈
 */
export function audioFamilyKey(filePath) {
  const norm = String(filePath || "").replace(/\//g, "\\");
  const cut = norm.lastIndexOf("\\");
  const dir = (cut >= 0 ? norm.slice(0, cut) : "").toLowerCase();
  const name = cut >= 0 ? norm.slice(cut + 1) : norm;
  const ext = extname(name).toLowerCase();
  const stem = name.slice(0, name.length - ext.length).toLowerCase()
    // 先剥分片标记（chunk-0003 / _part_3 / -seg12），再剥纯序号（_0007）
    .replace(/[-_. ]?(?:chunk|part|seg|segment|piece|clip|split)[-_. ]?\d{1,4}$/i, "")
    .replace(/[-_. ]?\d{1,4}$/, "")
    .replace(/[-_. ]+$/, "");
  return dir + "\\" + (stem || name.toLowerCase());
}

function shortList(paths, max = 4) {
  const list = paths.slice(0, max).map((p, i) => `  ${i + 1}) ${p}`);
  if (paths.length > max) list.push(`  …… 另有 ${paths.length - max} 个`);
  return list.join("\n");
}

/**
 * 建一个闸门实例。台账是**进程内**的：DSH 重启即清空，不落盘、不跨会话串味。
 * @param rawConfig audioGuard 配置片段
 * @param deps.now 注入时钟（测试用）
 */
export function createAudioGuard(rawConfig = {}, deps = {}) {
  const cfg = normalizeGuardConfig(rawConfig);
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  /** key = sessionId + "|" + family，value = 最近的调用时间戳（毫秒） */
  const ledger = new Map();

  function prune(ts) {
    const ttl = cfg.windowMinutes * 60 * 1000;
    for (const [key, stamps] of ledger) {
      const kept = stamps.filter((t) => ts - t <= ttl);
      if (kept.length) ledger.set(key, kept);
      else ledger.delete(key);
    }
  }

  /**
   * 闸门主入口：判断这次 audio 任务该不该执行。
   * @param text 任务文本（byk_role 的 task 原文）
   * @param ctx { role, sessionId }
   * @returns {{ok:boolean, code:string, text?:string, paths:string[], family?:string}}
   *   ok=false 时 text 是给主控看的拒绝文案，必须原样返回给调用方。
   */
  function check(text, ctx = {}) {
    const role = String(ctx.role || "audio");
    const paths = findAllAudioPaths(text);
    const base = { ok: true, code: "ok", paths };
    if (!cfg.enabled) return { ...base, code: "disabled" };
    if (!paths.length) return { ...base, code: "no-path" };

    const ts = now();
    prune(ts);

    // 1) 路径本身就是分片：一次都不许过。分片是「已经切过了」的直接证据。
    const chunk = paths.find((p) => looksLikeSplitChunk(p));
    if (chunk) {
      return {
        ...base, ok: false, code: "chunk-path",
        text: `【音频单实例闸门 · 拒绝执行】\n` +
          `任务里的音频路径是切好的临时分片：${chunk}\n` +
          `一段音频只准调用一次 audio：助手会在一次调用内部自动分段（>20MB 用 ffmpeg 切段）并合并成一份转写，` +
          `分片既没必要，也会把一份汇总拆成 N 份互不相识的结果。\n` +
          `请改成一次调用，task 里只写原始文件的绝对路径（去掉 chunk/part/segment 后缀的那个文件），不要传分片。`,
      };
    }

    // 2) 任务文本在指定切片范围：范围会被「整段转写」忽略，等于白写；更常见的是主控正在按段循环。
    const slice = findSliceHint(text);
    if (slice) {
      return {
        ...base, ok: false, code: "slice-hint",
        text: `【音频单实例闸门 · 拒绝执行】\n` +
          `任务文本里出现了切片参数：「${slice.hit}」（${slice.label}）。\n` +
          `audio 只接受整段文件：在任务里写时间范围/-ss/-t/「第 N 段」不会真的只转写那一段，` +
          `而已有的分片文件名本身就是「一条音频被拆成多次调用」的证据。\n` +
          `请去掉切片参数，直接传原始文件的绝对路径；如果这句只是对录音内容的描述（不是要求切片），` +
          `把它从任务说明里删掉再调用。`,
      };
    }

    // 3) 一次任务写了多个音频文件：默认只许一个。
    if (paths.length > cfg.maxFilesPerTask) {
      return {
        ...base, ok: false, code: "multi-path",
        text: `【音频单实例闸门 · 拒绝执行】\n` +
          `一次任务里出现了 ${paths.length} 个音频绝对路径（上限 ${cfg.maxFilesPerTask} 个）：\n` +
          shortList(paths) + `\n` +
          `按「一段音频只准调用一次 audio」的规约，请改成一次调用、只写 1 个原始文件路径；` +
          `助手会在内部自动分段，只回一份汇总。\n` +
          `确实要一次转写多个独立文件时，把插件配置 audioGuard.maxFilesPerTask 调大（不改代码）。`,
      };
    }

    // 4) 同一段音频的分片被反复送进来：窗口期内累计到上限就拦。
    const family = audioFamilyKey(paths[0]);
    const key = String(ctx.sessionId || "global") + "|" + family;
    const past = ledger.get(key) || [];
    if (past.length >= cfg.maxCallsPerFamily) {
      return {
        ...base, ok: false, code: "fanout", family,
        text: `【音频单实例闸门 · 拒绝执行】\n` +
          `最近 ${cfg.windowMinutes} 分钟内，同一段音频（${family}）已经被送进来 ${past.length} 次，` +
          `本次是第 ${past.length + 1} 次。\n` +
          `这属于把一条音频拆成多次 audio 调用：每次都是一个独立子智能体，汇总会被拆散，成本成倍。\n` +
          `请改为一次调用、只传原始文件；长音频由助手内部自动分段并合并。\n` +
          `若确实要逐个文件转写，把 audioGuard.maxCallsPerFamily 调大，或临时设 audioGuard.enabled=false。`,
      };
    }

    // 通过：记账（只有真的会去转写才记，拒绝的调用不占额度）。
    ledger.set(key, [...past, ts]);
    return { ...base, code: "pass", family };
  }

  return {
    cfg,
    check,
    /** 诊断用：当前台账快照 */
    snapshot() { return Array.from(ledger.entries()).map(([k, v]) => ({ key: k, calls: v.length })); },
    reset() { ledger.clear(); },
  };
}
