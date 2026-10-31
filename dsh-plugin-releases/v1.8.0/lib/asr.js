/**
 * 直连小米 ASR：把音频文件交给 mimo-v2.5-asr 转写。
 *
 * 为什么绕开 DSH：pi-ai 的 xiaomi 目录只挂 6 个 chat 模型（mimo-v2.5 / v2.5-pro /
 * v2.6-flash / v2.6-pro 等），**没有 ASR/TTS 条目**；把 mimo-v2.5-asr 当 chat 模型
 * 走 DSH 只会拿到 400（ASR request requires a user message with input_audio content）。
 * 所以语音助手走这条直连：插件直接按 ASR 的报文格式请求，再把转写交回给模型整理。
 *
 * 实测报文（2026-10-01）：
 *   POST {base}/chat/completions
 *   { model: "mimo-v2.5-asr",
 *     messages: [{ role: "user", content: [{ type: "input_audio",
 *                  input_audio: { data: "<base64 或 data:...;base64,...>", format: "wav" } }] }] }
 *   -> 200 { choices[0].message.content: "转写文本" }
 */
import { readFileSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { errorChainText, networkHint } from "./jev.js";

/** 小米 OpenAI 兼容端点。 */
export const DEFAULT_ASR_BASE_URL = "https://api.xiaomimimo.com/v1";
/** 小米 ASR 模型 id。 */
export const DEFAULT_ASR_MODEL = "mimo-v2.5-asr";
/** 单次请求的音频上限（base64 会再膨胀约 4/3）。 */
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
/** 单个文件总量上限：超过它才需要分段（分段后每段仍受 MAX_AUDIO_BYTES 约束）。 */
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/** 分段时长（秒）：长音频按这个长度切段，逐段转写后拼接。 */
export const CHUNK_SECONDS = 600;

/** 认得的音频后缀 -> 小米要的 format 字段。 */
const FORMAT_BY_EXT = {
  ".wav": "wav", ".mp3": "mp3", ".m4a": "m4a", ".aac": "aac",
  ".flac": "flac", ".ogg": "ogg", ".opus": "opus", ".wma": "wma", ".amr": "amr",
};

/**
 * 从凭据文件（DSH 的 .credentials.yaml）或环境变量里取 apiKey。
 * @param envName 凭据名，默认 XIAOMI_API_KEY
 * @param dshHome DSH home，默认取 process.env.DSH_HOME，再退回 C:\coding\DSH Home
 * @returns apiKey，取不到返回空串
 */
export function resolveApiKey(envName = "XIAOMI_API_KEY", dshHome = "") {
  const env = (globalThis.process && globalThis.process.env) || {};
  if (env[envName]) return env[envName];
  const home = String(dshHome || env.DSH_HOME || "C:\\coding\\DSH Home").replace(/[\\/]+$/, "");
  try {
    const text = readFileSync(home + "\\.credentials.yaml", "utf8");
    const m = text.match(new RegExp("^\\s*" + envName + "\\s*:\\s*(\\S+)", "m"));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch {
    return "";
  }
}

/**
 * 从一段任务文本里找出**全部**音频文件路径（按出现顺序、大小写不敏感去重）。
 * 认绝对路径（C:\... / \\server\... / /...）且后缀是音频格式。
 *
 * 为什么要有「全部」这一版：音频单实例闸门（lib/audio-guard.js）要靠它判断
 * 「这次任务写了几个音频」。只取第一个的话，「把 100 个分片路径塞进一次任务」
 * 会被静默当成一个文件处理 —— 那正是要拦的形状之一。
 * @returns {string[]} 路径数组（可能为空）
 */
export function findAllAudioPaths(text) {
  const src = String(text || "");
  const re = /(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"'，。；、)）\]】》]+/g;
  const out = [];
  const seen = new Set();
  for (const raw of src.match(re) || []) {
    const cleaned = raw.replace(/[.,;:]+$/, "");
    const ext = extname(cleaned).toLowerCase();
    if (!FORMAT_BY_EXT[ext]) continue;
    const key = cleaned.toLowerCase().replace(/\//g, "\\");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/**
 * 单文件版：任务里第一个音频路径（老调用点保持原语义）。
 * @returns 路径或空串
 */
export function findAudioPath(text) {
  return findAllAudioPaths(text)[0] || "";
}

/**
 * 直连小米 ASR 转写一个音频文件。
 * @param options.filePath 音频绝对路径
 * @param options.apiKey 缺省时用 resolveApiKey
 * @param options.model 默认 mimo-v2.5-asr
 * @param options.baseURL 默认官方端点
 * @returns { ok, text, error, model, bytes, ms }
 */
export async function transcribeAudio(options = {}) {
  const started = Date.now();
  const filePath = String(options.filePath || "");
  const model = options.model || DEFAULT_ASR_MODEL;
  const baseURL = String(options.baseURL || DEFAULT_ASR_BASE_URL).replace(/\/+$/, "");
  if (!filePath) return { ok: false, text: "", error: "没有给出音频文件路径", model, bytes: 0, ms: 0 };

  const ext = extname(filePath).toLowerCase();
  const format = FORMAT_BY_EXT[ext];
  if (!format) return { ok: false, text: "", error: "不认的音频后缀：" + (ext || "（无）"), model, bytes: 0, ms: 0 };

  let buf;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    return { ok: false, text: "", error: "读不到音频文件：" + String(err && err.message), model, bytes: 0, ms: 0 };
  }
  if (buf.length === 0) return { ok: false, text: "", error: "音频文件是空的", model, bytes: 0, ms: 0 };
  if (buf.length > MAX_TOTAL_BYTES) {
    return { ok: false, text: "", error: "音频超过 " + Math.round(MAX_TOTAL_BYTES / 1048576) + "MB 总量上限", model, bytes: buf.length, ms: 0 };
  }
  // 超过单次上限：自动分段（调用方不需要知道，也不需要自己切）
  if (buf.length > MAX_AUDIO_BYTES) {
    return await transcribeLong({ filePath, format, model, baseURL, apiKeyEnv: options.apiKeyEnv, apiKey: options.apiKey, dshHome: options.dshHome, totalBytes: buf.length, chunkSeconds: options.chunkSeconds });
  }

  const apiKey = options.apiKey || resolveApiKey(options.apiKeyEnv || "XIAOMI_API_KEY", options.dshHome);
  if (!apiKey) return { ok: false, text: "", error: "拿不到 apiKey（环境变量或 .credentials.yaml 里都没有）", model, bytes: buf.length, ms: 0 };

  const body = {
    model,
    messages: [{
      role: "user",
      content: [{ type: "input_audio", input_audio: { data: "data:audio/" + format + ";base64," + buf.toString("base64"), format } }],
    }],
  };

  try {
    const res = await fetch(baseURL + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON 走下面报错 */ }
    const ms = Date.now() - started;
    if (!res.ok) {
      const detail = parsed && parsed.error ? JSON.stringify(parsed.error) : text.slice(0, 300);
      return { ok: false, text: "", error: "ASR HTTP " + res.status + "：" + detail, model, bytes: buf.length, ms };
    }
    const content = parsed && parsed.choices && parsed.choices[0] && parsed.choices[0].message
      ? String(parsed.choices[0].message.content || "").trim()
      : "";
    return { ok: !!content, text: content, error: content ? "" : "转写结果为空", model, bytes: buf.length, ms };
  } catch (err) {
    const chain = errorChainText(err);
    return { ok: false, text: "", error: "请求失败：" + chain + networkHint(chain), model, bytes: buf.length, ms: Date.now() - started };
  }
}


/** 找 ffmpeg：环境变量 FFMPEG_PATH 优先，其次 PATH。 */
export function ffmpegPath() {
  const env = (globalThis.process && globalThis.process.env) || {};
  if (env.FFMPEG_PATH) return env.FFMPEG_PATH;
  for (const c of ["ffmpeg", "C:\\ffmpeg\\bin\\ffmpeg.exe", "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe"]) {
    try { execFileSync(c, ["-version"], { stdio: "ignore", timeout: 8000 }); return c; } catch (err) { /* 试下一个 */ }
  }
  return "";
}

function cleanupDir(d) { try { rmSync(d, { recursive: true, force: true }); } catch (err) { /* 清理失败不影响结果 */ } }

/**
 * 用 ffmpeg 把长音频切成等长分段。
 * @returns {{ok:boolean, dir?:string, files?:string[], error?:string}}
 */
export function splitAudio(filePath, seconds) {
  const ff = ffmpegPath();
  if (!ff) return { ok: false, error: "音频超过单次上限（" + Math.round(MAX_AUDIO_BYTES / 1048576) + "MB）需要分段，但本机找不到 ffmpeg。请安装 ffmpeg 并加入 PATH（或设置 FFMPEG_PATH）。" };
  const dir = mkdtempSync(join(tmpdir(), "byk-asr-"));
  const ext = extname(filePath).toLowerCase();
  const pattern = join(dir, "chunk-%04d" + ext);
  const base = ["-hide_banner", "-loglevel", "error", "-i", filePath, "-f", "segment", "-segment_time", String(seconds), "-reset_timestamps", "1", pattern];
  // 先试无损 copy（快），失败再重编码
  const first = ["-hide_banner", "-loglevel", "error", "-i", filePath, "-f", "segment", "-segment_time", String(seconds), "-c", "copy", "-reset_timestamps", "1", pattern];
  for (const args of [first, base]) {
    try {
      execFileSync(ff, args, { stdio: "ignore", timeout: 60 * 60 * 1000 });
      const files = readdirSync(dir).filter((n) => n.startsWith("chunk-")).sort().map((n) => join(dir, n));
      if (files.length > 1) return { ok: true, dir, files };
    } catch (err) { /* 换下一种策略 */ }
  }
  cleanupDir(dir);
  return { ok: false, error: "ffmpeg 分段失败（copy 与重编码都没成功）" };
}

/**
 * 长音频：分段 → 逐段转写 → 按顺序拼接。整个文件只走一次助手调用。
 * @returns 与 transcribeAudio 同形，另带 segments/failedSegments
 */
export async function transcribeLong(options = {}) {
  const started = Date.now();
  const model = options.model || DEFAULT_ASR_MODEL;
  const chunkSeconds = Number(options.chunkSeconds) > 0 ? Number(options.chunkSeconds) : CHUNK_SECONDS;
  const split = splitAudio(options.filePath, chunkSeconds);
  if (!split.ok) {
    return { ok: false, text: "", error: split.error, model, bytes: options.totalBytes || 0, ms: Date.now() - started, segments: 0, failedSegments: 0 };
  }
  const parts = [];
  const failures = [];
  for (let i = 0; i < split.files.length; i++) {
    const one = await transcribeAudio({ filePath: split.files[i], model, baseURL: options.baseURL, apiKey: options.apiKey, apiKeyEnv: options.apiKeyEnv, dshHome: options.dshHome });
    if (one.ok) parts.push(one.text);
    else failures.push({ index: i, error: one.error });
  }
  cleanupDir(split.dir);
  const text = parts.map((s, i) => "【第 " + (i + 1) + " 段】\n" + s).join("\n");
  return {
    ok: parts.length > 0, text,
    error: failures.length ? failures.length + "/" + split.files.length + " 段转写失败（首条：" + failures[0].error + "）" : "",
    model, bytes: options.totalBytes || 0, ms: Date.now() - started,
    segments: split.files.length, failedSegments: failures.length,
  };
}
