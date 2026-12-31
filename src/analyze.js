// Pure audio analysis for loudpeek. No DOM, no WebAudio here on purpose:
// everything takes plain Float32Array channels so the same code runs in the
// browser and under `node --test` with synthetic buffers.

export const CLIP_THRESHOLD = 0.999; // |sample| at/above this counts as clipped
export const DEFAULT_SILENCE_DB = -45;
export const DEFAULT_MIN_GAP_SEC = 0.35;
const WINDOW_SEC = 0.01; // 10 ms windows for silence scanning

/** Amplitude (0..1+) to dBFS. Returns -Infinity for digital silence. */
export function toDbfs(amplitude) {
  if (!(amplitude > 0)) return -Infinity;
  return 20 * Math.log10(amplitude);
}

/** dB value to a linear gain multiplier. */
export function dbToGain(db) {
  return Math.pow(10, db / 20);
}

/**
 * Peak / RMS / clipping stats across all channels.
 * channels: array of Float32Array (or plain arrays) of equal length.
 */
export function computeStats(channels) {
  if (!channels || channels.length === 0 || channels[0].length === 0) {
    throw new Error("computeStats needs at least one non-empty channel");
  }
  const frames = channels[0].length;
  let peak = 0;
  let peakFrame = 0;
  let sumSquares = 0;
  let dcSum = 0;
  let clipped = 0;
  let longestClipRun = 0;

  for (const channel of channels) {
    let run = 0;
    for (let i = 0; i < frames; i++) {
      const s = channel[i];
      const a = Math.abs(s);
      if (a > peak) {
        peak = a;
        peakFrame = i;
      }
      sumSquares += s * s;
      dcSum += s;
      if (a >= CLIP_THRESHOLD) {
        clipped++;
        run++;
        if (run > longestClipRun) longestClipRun = run;
      } else {
        run = 0;
      }
    }
  }

  const totalSamples = frames * channels.length;
  const rms = Math.sqrt(sumSquares / totalSamples);
  const peakDb = toDbfs(peak);
  const rmsDb = toDbfs(rms);
  return {
    frames,
    channelCount: channels.length,
    peak,
    peakDb,
    peakFrame,
    rms,
    rmsDb,
    crestDb: peakDb - rmsDb,
    dcOffset: dcSum / totalSamples,
    clippedSamples: clipped,
    longestClipRun,
  };
}

/**
 * Min/max peak buckets for drawing a waveform. Merges all channels so a
 * loud hit on either side shows up. Returns [{min, max}, ...] with
 * `buckets` entries covering frames [startFrame, endFrame).
 */
export function peakBuckets(channels, buckets, startFrame = 0, endFrame = null) {
  if (!channels || channels.length === 0) throw new Error("peakBuckets needs channels");
  const total = channels[0].length;
  const end = endFrame === null ? total : Math.min(endFrame, total);
  const start = Math.max(0, Math.min(startFrame, end));
  const span = Math.max(1, end - start);
  const out = new Array(buckets);
  for (let b = 0; b < buckets; b++) {
    const from = start + Math.floor((b * span) / buckets);
    const to = Math.max(from + 1, start + Math.floor(((b + 1) * span) / buckets));
    let min = Infinity;
    let max = -Infinity;
    for (const channel of channels) {
      for (let i = from; i < to && i < total; i++) {
        const s = channel[i];
        if (s < min) min = s;
        if (s > max) max = s;
      }
    }
    out[b] = { min: min === Infinity ? 0 : min, max: max === -Infinity ? 0 : max };
  }
  return out;
}

/**
 * Silence gaps: stretches where every channel stays under the threshold.
 * Scans in 10 ms windows using window peak, then merges and drops gaps
 * shorter than minGapSec. Returns [{start, end, duration}] in seconds.
 */
export function findSilenceGaps(channels, sampleRate, options = {}) {
  const thresholdDb = options.thresholdDb ?? DEFAULT_SILENCE_DB;
  const minGapSec = options.minGapSec ?? DEFAULT_MIN_GAP_SEC;
  if (!channels || channels.length === 0 || channels[0].length === 0) return [];
  const frames = channels[0].length;
  const threshold = dbToGain(thresholdDb);
  const windowFrames = Math.max(1, Math.round(WINDOW_SEC * sampleRate));
  const gaps = [];
  let gapStart = -1;

  const closeGap = (endFrame) => {
    if (gapStart < 0) return;
    const start = gapStart / sampleRate;
    const end = endFrame / sampleRate;
    if (end - start >= minGapSec) gaps.push({ start, end, duration: end - start });
    gapStart = -1;
  };

  for (let from = 0; from < frames; from += windowFrames) {
    const to = Math.min(frames, from + windowFrames);
    let windowPeak = 0;
    for (const channel of channels) {
      for (let i = from; i < to; i++) {
        const a = Math.abs(channel[i]);
        if (a > windowPeak) windowPeak = a;
        if (windowPeak >= threshold) break;
      }
      if (windowPeak >= threshold) break;
    }
    if (windowPeak < threshold) {
      if (gapStart < 0) gapStart = from;
    } else {
      closeGap(from);
    }
  }
  closeGap(frames);
  return gaps;
}

/**
 * The "loud part": from the end of any leading silence to the start of any
 * trailing silence, with a little padding kept so attacks are not chopped.
 * Falls back to the whole file when there is nothing to trim.
 */
export function loudRange(gaps, durationSec, padSec = 0.05) {
  let start = 0;
  let end = durationSec;
  for (const gap of gaps) {
    if (gap.start <= 0.001) start = Math.max(0, gap.end - padSec);
    if (gap.end >= durationSec - 0.001) end = Math.min(durationSec, gap.start + padSec);
  }
  if (end - start < 0.01) return { start: 0, end: durationSec };
  return { start, end };
}

/** Total seconds covered by silence gaps. */
export function silenceTotal(gaps) {
  return gaps.reduce((sum, g) => sum + g.duration, 0);
}

/**
 * Encode channels (or a slice of them) as a 16-bit PCM WAV.
 * gainDb is applied before clamping; returns {bytes, clipped} where
 * clipped counts samples that had to be clamped after gain.
 */
export function encodeWav(channels, sampleRate, options = {}) {
  const startFrame = Math.max(0, options.startFrame ?? 0);
  const endFrame = Math.min(channels[0].length, options.endFrame ?? channels[0].length);
  const gain = dbToGain(options.gainDb ?? 0);
  const channelCount = channels.length;
  const frames = Math.max(0, endFrame - startFrame);
  const bytesPerSample = 2;
  const dataSize = frames * channelCount * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channelCount * bytesPerSample, true);
  view.setUint16(32, channelCount * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, dataSize, true);

  let clipped = 0;
  let offset = 44;
  for (let i = startFrame; i < endFrame; i++) {
    for (let c = 0; c < channelCount; c++) {
      let s = channels[c][i] * gain;
      if (s > 1) {
        s = 1;
        clipped++;
      } else if (s < -1) {
        s = -1;
        clipped++;
      }
      view.setInt16(offset, Math.round(s * 32767), true);
      offset += 2;
    }
  }
  return { bytes: new Uint8Array(buffer), clipped, frames };
}

/** Plain-English verdict for a stats object. Honest, not a mastering tool. */
export function verdict(stats) {
  if (stats.clippedSamples > 0) {
    return {
      level: "clipping",
      headline: "This file clips",
      detail:
        "Samples are hitting full scale, which usually means distortion baked into the recording. Turning it down now will not undo that — re-record quieter if you can.",
    };
  }
  if (stats.peakDb > -1) {
    return {
      level: "hot",
      headline: "Very hot, close to clipping",
      detail:
        "Peak is within 1 dB of full scale. It will survive as-is, but any extra processing (fades, EQ, platform encoding) can push it over.",
    };
  }
  if (stats.rmsDb < -30) {
    return {
      level: "quiet",
      headline: "Probably too quiet",
      detail:
        "Average level is low, so listeners will reach for the volume knob. Export with some gain below, or normalize in your editor.",
    };
  }
  return {
    level: "healthy",
    headline: "Levels look healthy",
    detail:
      "Peak has headroom and the average level sits in a normal range for voice and music. Check the silence gaps below before you ship it.",
  };
}

/** Seconds -> "1:23.4" (or "0:07.0"). */
export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.0";
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/** dB value -> "-6.2 dBFS", with silence shown as "-inf". */
export function formatDb(db) {
  if (db === -Infinity) return "-inf dBFS";
  return `${db.toFixed(1)} dBFS`;
}
