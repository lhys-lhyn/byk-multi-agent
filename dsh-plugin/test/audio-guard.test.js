/**
 * lib/audio-guard.js 单测：全桩、零网络、零磁盘。
 * 覆盖 m00114 第 3 条投诉的形状：一条 70MB 录音被切成近百片、每片单独调一次 audio。
 *
 * 跑法：node --test test/audio-guard.test.js
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  createAudioGuard, normalizeGuardConfig, findSliceHint, looksLikeSplitChunk,
  audioFamilyKey, assertableSegments, DEFAULT_GUARD_CONFIG,
} from "../lib/audio-guard.js";
import { findAllAudioPaths } from "../lib/asr.js";

const MP3 = "D:\\audio\\会议录音.mp3";

test("findAllAudioPaths：按出现顺序、去重、只认音频后缀", () => {
  const text = `先转 ${MP3}，再转 D:/audio/第二段.wav；文档 C:\\a\\b.pdf 不算。\n` +
    `重复一次 ${MP3} 应被去重。`;
  const paths = findAllAudioPaths(text);
  assert.deepEqual(paths, [MP3, "D:/audio/第二段.wav"]);
  assert.deepEqual(findAllAudioPaths("没有路径的任务"), []);
});

test("normalizeGuardConfig：坏值一律退回默认，不因拼错把闸门关掉", () => {
  const cfg = normalizeGuardConfig({ maxFilesPerTask: -3, maxCallsPerFamily: "abc", windowMinutes: 0 });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.maxFilesPerTask, DEFAULT_GUARD_CONFIG.maxFilesPerTask);
  assert.equal(cfg.maxCallsPerFamily, DEFAULT_GUARD_CONFIG.maxCallsPerFamily);
  assert.equal(cfg.windowMinutes, DEFAULT_GUARD_CONFIG.windowMinutes);
  assert.equal(normalizeGuardConfig({ enabled: false }).enabled, false);
});

test("looksLikeSplitChunk：认 chunk/part/segment 分片与 %TEMP%\\byk-asr-*，不误伤正常文件名", () => {
  assert.equal(looksLikeSplitChunk("C:\\Users\\x\\AppData\\Local\\Temp\\byk-asr-abc\\chunk-0007.mp3"), true);
  assert.equal(looksLikeSplitChunk("D:\\out\\part_3.wav"), true);
  assert.equal(looksLikeSplitChunk("D:\\out\\segment-12.m4a"), true);
  assert.equal(looksLikeSplitChunk(MP3), false);
  assert.equal(looksLikeSplitChunk("D:\\audio\\ep01.mp3"), false);
  assert.equal(looksLikeSplitChunk("D:\\audio\\chapter3.mp3"), false);
});

test("audioFamilyKey：同族分片归一，不同音频不串", () => {
  assert.equal(audioFamilyKey("D:\\a\\会议.chunk-0003.mp3"), audioFamilyKey("D:\\a\\会议_0007.mp3"));
  assert.notEqual(audioFamilyKey(MP3), audioFamilyKey("D:\\audio\\另一段.mp3"));
  assert.notEqual(audioFamilyKey("D:\\a\\x.mp3"), audioFamilyKey("E:\\a\\x.mp3"));
});

test("findSliceHint：识别时间区间 / -ss / 第 N 段 / 切成 N 份", () => {
  assert.match(findSliceHint("请转写 D:\\a\\x.mp3 的 00:10:00-00:20:00")?.label || "", /时间区间/);
  assert.match(findSliceHint("从 12:30 到 22:00 这部分")?.label || "", /时间范围/);
  assert.match(findSliceHint("ffmpeg -ss 600 -t 600 切出来再转")?.label || "", /ffmpeg/);
  assert.match(findSliceHint("这是第 3/100 段，只转这一段")?.label || "", /第 N/);
  assert.equal(findSliceHint("把会议录音切成 100 份，每份单独转写")?.label, "切分指令");
});

test("findSliceHint：否定句不算切片指令", () => {
  assert.equal(findSliceHint("不要切分，直接整段转写 D:\\a\\x.mp3"), null);
  assert.equal(findSliceHint("禁止分段；长音频由助手内部处理"), null);
  assert.deepEqual(assertableSegments("不要切分。整段转写"), ["整段转写"]);
});

test("findSliceHint：「第 3 段」只有在同句出现转写/切片动词时才算切片", () => {
  // 正常的整理要求，不该被拦
  assert.equal(findSliceHint("转写 D:\\a\\访谈.mp3，然后整理第 3 段提到的预算问题"), null);
  assert.equal(findSliceHint("转写 D:\\a\\访谈.mp3，第 3 段的要点单独列出来"), null);
  // 明确在指定范围，才拦
  assert.ok(findSliceHint("只转写第 3 段"));
  assert.ok(findSliceHint("截取第 12 份出来"));
});

test("闸门：单个原始文件放行，一次调用即通过", () => {
  const g = createAudioGuard({}, { now: () => 1_000 });
  const v = g.check(`转写这段录音并给摘要：${MP3}`, { role: "audio", sessionId: "s1" });
  assert.equal(v.ok, true);
  assert.equal(v.code, "pass");
  assert.deepEqual(v.paths, [MP3]);
});

test("闸门：分片路径直接拒绝（chunk-0007.mp3）", () => {
  const g = createAudioGuard({}, { now: () => 1_000 });
  const v = g.check("转写 C:\\temp\\byk-asr-x1\\chunk-0007.mp3", { role: "audio", sessionId: "s1" });
  assert.equal(v.ok, false);
  assert.equal(v.code, "chunk-path");
  assert.match(v.text, /音频单实例闸门/);
  assert.match(v.text, /自动分段/);
});

test("闸门：任务文本带时间区间 → slice-hint 拒绝，且不占额度", () => {
  const g = createAudioGuard({}, { now: () => 1_000 });
  const bad = g.check(`转写 ${MP3}，只要 00:10:00-00:20:00 这段`, { role: "audio", sessionId: "s1" });
  assert.equal(bad.code, "slice-hint");
  // 被拒的调用不应消耗 fanout 额度：改对之后第一次仍应 pass
  const good = g.check(`转写整段 ${MP3}，不要切分`, { role: "audio", sessionId: "s1" });
  assert.equal(good.ok, true);
});

test("闸门：一次任务写多个音频路径 → multi-path 拒绝并列出路径", () => {
  const g = createAudioGuard({}, { now: () => 1_000 });
  const v = g.check(`转写 ${MP3} 和 D:\\audio\\第二段.wav 和 D:\\audio\\第三段.m4a`, { role: "audio", sessionId: "s1" });
  assert.equal(v.ok, false);
  assert.equal(v.code, "multi-path");
  assert.match(v.text, /3 个音频绝对路径/);
  assert.match(v.text, /第二段\.wav/);
  assert.match(v.text, /maxFilesPerTask/);
});

test("闸门：maxFilesPerTask 调大后多路径放行（配置即逃生口）", () => {
  const g = createAudioGuard({ maxFilesPerTask: 3, maxCallsPerFamily: 100 }, { now: () => 1_000 });
  const v = g.check(`转写 D:\\a\\1.mp3、D:\\a\\2.mp3、D:\\a\\3.mp3`, { role: "audio", sessionId: "s1" });
  assert.equal(v.ok, true);
});

test("闸门：同一条音频的第 6 次调用被 fanout 拒绝（默认 5 次/30 分钟）", () => {
  let t = 1_000;
  const g = createAudioGuard({}, { now: () => t });
  const ctx = { role: "audio", sessionId: "s1" };
  for (let i = 1; i <= 5; i++) {
    t += 60_000;
    const v = g.check(`转写这个文件：D:\\audio\\会议_000${i}.mp3`, ctx);
    // 前 5 次都是不同的分片名，但同族，按 family 累计
    assert.equal(v.ok, true, `第 ${i} 次应放行：${v.text || ""}`);
  }
  t += 60_000;
  const v = g.check("转写：D:\\audio\\会议_0006.mp3", ctx);
  assert.equal(v.ok, false);
  assert.equal(v.code, "fanout");
  assert.match(v.text, /已经被送进来 5 次/);
  assert.match(v.text, /maxCallsPerFamily/);
});

test("闸门：不同会话 / 不同音频各自记账，不互相牵连", () => {
  const g = createAudioGuard({ maxCallsPerFamily: 1 }, { now: () => 1_000 });
  assert.equal(g.check(`转写 ${MP3}`, { role: "audio", sessionId: "s1" }).ok, true);
  assert.equal(g.check(`转写 ${MP3}`, { role: "audio", sessionId: "s2" }).ok, true);   // 另一个会话
  assert.equal(g.check("转写 D:\\audio\\另一个.mp3", { role: "audio", sessionId: "s1" }).ok, true); // 另一段音频
  assert.equal(g.check(`转写 ${MP3}`, { role: "audio", sessionId: "s1" }).code, "fanout");
});

test("闸门：窗口过期后台账自动清理（31 分钟后再来一次仍放行）", () => {
  let t = 1_000;
  const g = createAudioGuard({ maxCallsPerFamily: 1, windowMinutes: 30 }, { now: () => t });
  assert.equal(g.check(`转写 ${MP3}`, { role: "audio", sessionId: "s1" }).ok, true);
  t += 31 * 60 * 1000;
  assert.equal(g.check(`转写 ${MP3}`, { role: "audio", sessionId: "s1" }).ok, true);
});

test("闸门：enabled=false 时全部放行（显式放弃保护）", () => {
  const g = createAudioGuard({ enabled: false }, { now: () => 1_000 });
  const v = g.check("转写 C:\\t\\chunk-0001.mp3", { role: "audio", sessionId: "s1" });
  assert.equal(v.ok, true);
  assert.equal(v.code, "disabled");
});
