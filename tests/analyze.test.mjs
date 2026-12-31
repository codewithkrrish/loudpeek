import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeStats,
  peakBuckets,
  findSilenceGaps,
  loudRange,
  silenceTotal,
  encodeWav,
  verdict,
  toDbfs,
  dbToGain,
  formatTime,
} from "../src/analyze.js";

const SR = 8000; // small rate keeps synthetic buffers tiny

function sine(seconds, amplitude, freq = 440) {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * freq * i) / SR);
  return out;
}

function concat(...parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

test("toDbfs / dbToGain round-trip and silence", () => {
  assert.equal(toDbfs(0), -Infinity);
  assert.ok(Math.abs(toDbfs(1)) < 1e-9);
  assert.ok(Math.abs(toDbfs(0.5) + 6.02) < 0.01);
  assert.ok(Math.abs(dbToGain(-6.02) - 0.5) < 0.001);
});

test("computeStats on a half-scale sine", () => {
  const stats = computeStats([sine(1, 0.5)]);
  assert.ok(Math.abs(stats.peak - 0.5) < 0.01);
  assert.ok(Math.abs(stats.peakDb + 6.02) < 0.1);
  // RMS of a sine is amplitude / sqrt(2) -> about -9 dBFS here
  assert.ok(Math.abs(stats.rmsDb + 9.03) < 0.15);
  assert.ok(Math.abs(stats.crestDb - 3.01) < 0.2);
  assert.equal(stats.clippedSamples, 0);
});

test("computeStats counts clipped samples and runs", () => {
  const square = new Float32Array([1, 1, 1, 0.2, -1, -1, 0]);
  const stats = computeStats([square]);
  assert.equal(stats.clippedSamples, 5);
  assert.equal(stats.longestClipRun, 3);
  assert.equal(verdict(stats).level, "clipping");
});

test("computeStats rejects empty input", () => {
  assert.throws(() => computeStats([]));
  assert.throws(() => computeStats([new Float32Array(0)]));
});

test("stereo stats merge both channels", () => {
  const left = sine(0.5, 0.25);
  const right = sine(0.5, 0.75);
  const stats = computeStats([left, right]);
  assert.ok(Math.abs(stats.peak - 0.75) < 0.01);
  assert.equal(stats.channelCount, 2);
});

test("peakBuckets covers the range and respects zoom window", () => {
  const data = concat(new Float32Array(SR), sine(1, 0.8)); // 1s quiet, 1s loud
  const buckets = peakBuckets([data], 10);
  assert.equal(buckets.length, 10);
  assert.ok(Math.abs(buckets[0].max) < 0.001);
  assert.ok(buckets[9].max > 0.7);
  const zoomed = peakBuckets([data], 4, SR, 2 * SR);
  assert.ok(zoomed.every((b) => b.max > 0.5));
});

test("findSilenceGaps finds leading, middle and trailing silence", () => {
  const data = concat(
    new Float32Array(SR), // 1.0s silence
    sine(1, 0.5),
    new Float32Array(SR / 2), // 0.5s silence
    sine(1, 0.5),
    new Float32Array(SR) // 1.0s silence
  );
  const gaps = findSilenceGaps([data], SR);
  assert.equal(gaps.length, 3);
  assert.ok(Math.abs(gaps[0].start - 0) < 0.02);
  assert.ok(Math.abs(gaps[0].end - 1) < 0.02);
  assert.ok(Math.abs(gaps[1].duration - 0.5) < 0.03);
  assert.ok(Math.abs(silenceTotal(gaps) - 2.5) < 0.05);
});

test("short pauses under minGapSec are not reported", () => {
  const data = concat(sine(0.5, 0.5), new Float32Array(SR / 10), sine(0.5, 0.5));
  assert.equal(findSilenceGaps([data], SR).length, 0);
  assert.equal(findSilenceGaps([data], SR, { minGapSec: 0.05 }).length, 1);
});

test("a stricter threshold treats quiet audio as silence", () => {
  const quiet = sine(1, 0.01); // about -40 dBFS peak
  assert.equal(findSilenceGaps([quiet], SR, { thresholdDb: -45 }).length, 0);
  assert.equal(findSilenceGaps([quiet], SR, { thresholdDb: -35 }).length, 1);
});

test("loudRange trims leading/trailing silence with padding", () => {
  const gaps = [
    { start: 0, end: 2, duration: 2 },
    { start: 5, end: 6, duration: 1 },
    { start: 9, end: 10, duration: 1 },
  ];
  const range = loudRange(gaps, 10);
  assert.ok(Math.abs(range.start - 1.95) < 1e-9);
  assert.ok(Math.abs(range.end - 9.05) < 1e-9);
  // Nothing to trim -> whole file
  assert.deepEqual(loudRange([], 10), { start: 0, end: 10 });
});

test("encodeWav writes a valid 16-bit PCM header and samples", () => {
  const { bytes, clipped, frames } = encodeWav([new Float32Array([0, 0.5, -0.5, 1])], SR);
  const view = new DataView(bytes.buffer);
  const text = (o, n) => String.fromCharCode(...bytes.slice(o, o + n));
  assert.equal(text(0, 4), "RIFF");
  assert.equal(text(8, 4), "WAVE");
  assert.equal(view.getUint32(24, true), SR);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(frames, 4);
  assert.equal(bytes.length, 44 + 8);
  assert.equal(view.getInt16(44 + 2, true), Math.round(0.5 * 32767));
  assert.equal(clipped, 0);
});

test("encodeWav slice + gain clamps and reports clipping", () => {
  const data = new Float32Array([0.9, 0.9, 0.1, 0.1]);
  const { bytes, clipped, frames } = encodeWav([data], SR, {
    startFrame: 2,
    endFrame: 4,
    gainDb: 20, // x10 -> both 0.1 samples clamp
  });
  assert.equal(frames, 2);
  assert.equal(clipped, 2);
  assert.equal(new DataView(bytes.buffer).getInt16(44, true), 32767);
});

test("verdict levels: hot, quiet, healthy", () => {
  assert.equal(verdict(computeStats([sine(0.5, 0.95)])).level, "hot");
  assert.equal(verdict(computeStats([sine(0.5, 0.005)])).level, "quiet");
  assert.equal(verdict(computeStats([sine(0.5, 0.5)])).level, "healthy");
});

test("formatTime", () => {
  assert.equal(formatTime(0), "0:00.0");
  assert.equal(formatTime(65.25), "1:05.3");
  assert.equal(formatTime(-3), "0:00.0");
});
