// loudpeek UI. All the maths lives in analyze.js; this file only wires
// WebAudio decoding, canvas drawing and the controls together.

import {
  computeStats,
  peakBuckets,
  findSilenceGaps,
  loudRange,
  silenceTotal,
  encodeWav,
  verdict,
  formatTime,
  formatDb,
  dbToGain,
} from "./analyze.js";

const $ = (id) => document.getElementById(id);
const els = {
  dropzone: $("dropzone"),
  fileInput: $("file-input"),
  demoBtn: $("demo-btn"),
  errorBox: $("error-box"),
  results: $("results"),
  lamp: $("lamp"),
  fileLabel: $("file-label"),
  fileMeta: $("file-meta"),
  wave: $("wave"),
  playBtn: $("play-btn"),
  timeNow: $("time-now"),
  timeTotal: $("time-total"),
  selectionLabel: $("selection-label"),
  clearSelection: $("clear-selection"),
  verdict: $("verdict"),
  stats: $("stats"),
  threshold: $("threshold"),
  thresholdValue: $("threshold-value"),
  gapsSummary: $("gaps-summary"),
  gapList: $("gap-list"),
  gain: $("gain"),
  gainValue: $("gain-value"),
  exportNote: $("export-note"),
  exportLoud: $("export-loud"),
  exportSelection: $("export-selection"),
  exportAll: $("export-all"),
};

const state = {
  name: "",
  buffer: null, // AudioBuffer
  channels: [], // Float32Array copies we analyse/export from
  stats: null,
  gaps: [],
  view: { start: 0, end: 0 }, // visible seconds
  selection: null, // {start, end} seconds
  playhead: 0,
  source: null,
  startedAt: 0,
  startedFrom: 0,
  raf: 0,
};

let audioCtx = null;
function ctx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}

function showError(message) {
  els.errorBox.textContent = message;
  els.errorBox.hidden = !message;
}

/* ---------------- loading ---------------- */

async function loadFile(file) {
  showError("");
  els.fileLabel.textContent = `Decoding ${file.name}…`;
  try {
    const raw = await file.arrayBuffer();
    const buffer = await ctx().decodeAudioData(raw);
    acceptBuffer(buffer, file.name);
  } catch {
    els.fileLabel.textContent = "No file loaded";
    showError(
      `Could not decode "${file.name}". loudpeek handles whatever your browser can decode — WAV, MP3 and OGG are safest.`
    );
  }
}

function acceptBuffer(buffer, name) {
  stopPlayback();
  state.name = name;
  state.buffer = buffer;
  state.channels = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    state.channels.push(buffer.getChannelData(c));
  }
  state.view = { start: 0, end: buffer.duration };
  state.selection = null;
  state.playhead = 0;
  state.stats = computeStats(state.channels);

  els.fileLabel.textContent = name;
  els.fileMeta.textContent =
    `${buffer.numberOfChannels === 1 ? "mono" : `${buffer.numberOfChannels} channels`} · ` +
    `${(buffer.sampleRate / 1000).toFixed(1)} kHz · ${formatTime(buffer.duration)}`;
  els.timeTotal.textContent = formatTime(buffer.duration);
  els.results.hidden = false;
  renderVerdictAndStats();
  refreshGaps();
  updateSelectionUi();
  updateExportNote();
  draw();
}

/* Demo recording: 1.2s dead air, a quiet voice-like part, a gap, then a
   loud clipped hit — so every warning in the tool shows itself at once. */
function loadDemo() {
  const sr = 44100;
  const seconds = 7;
  const buffer = ctx().createBuffer(1, sr * seconds, sr);
  const data = buffer.getChannelData(0);
  const burst = (from, to, amp, baseFreq) => {
    for (let i = Math.floor(from * sr); i < Math.min(data.length, to * sr); i++) {
      const t = i / sr;
      const envelope = 0.55 + 0.45 * Math.sin(2 * Math.PI * 2.3 * t);
      data[i] =
        amp *
        envelope *
        (Math.sin(2 * Math.PI * baseFreq * t) * 0.7 +
          Math.sin(2 * Math.PI * baseFreq * 2.02 * t) * 0.3);
    }
  };
  burst(1.2, 3.4, 0.16, 180); // quiet talking
  burst(4.1, 5.6, 0.5, 210); // normal talking after a gap
  burst(5.9, 6.4, 1.6, 150); // way too hot -> clips hard
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.max(-1, Math.min(1, data[i]));
  }
  showError("");
  acceptBuffer(buffer, "demo-recording.wav (generated in your browser)");
}

/* ---------------- rendering ---------------- */

function renderVerdictAndStats() {
  const s = state.stats;
  const v = verdict(s);
  els.lamp.className = "lamp " + (v.level === "healthy" ? "on" : v.level === "quiet" ? "on" : "warn");
  els.verdict.className = `verdict ${v.level}`;
  els.verdict.innerHTML = `<h2>${v.headline}</h2><p>${v.detail}</p>`;

  const silence = silenceTotal(state.gaps);
  const cards = [
    {
      label: "Peak",
      value: formatDb(s.peakDb),
      sub: `at ${formatTime(s.peakFrame / state.buffer.sampleRate)}`,
      cls: s.peakDb > -1 ? "bad" : "good",
    },
    {
      label: "Average (RMS)",
      value: formatDb(s.rmsDb),
      sub: s.rmsDb < -30 ? "on the quiet side" : "feels about right",
      cls: s.rmsDb < -30 ? "bad" : "",
    },
    {
      label: "Crest factor",
      value: `${s.crestDb.toFixed(1)} dB`,
      sub: "peak minus average",
      cls: "",
    },
    {
      label: "Clipped samples",
      value: s.clippedSamples.toLocaleString(),
      sub:
        s.clippedSamples > 0
          ? `longest run ${s.longestClipRun} samples`
          : "nothing hit the ceiling",
      cls: s.clippedSamples > 0 ? "bad" : "good",
    },
    {
      label: "Silence",
      value: `${silence.toFixed(1)}s`,
      sub: `${state.gaps.length} gap${state.gaps.length === 1 ? "" : "s"} found`,
      cls: "",
    },
    {
      label: "Duration",
      value: formatTime(state.buffer.duration),
      sub: `${state.buffer.numberOfChannels} ch · ${state.buffer.sampleRate} Hz`,
      cls: "",
    },
  ];
  els.stats.innerHTML = cards
    .map(
      (c) => `<div class="stat ${c.cls}"><div class="label">${c.label}</div>` +
        `<div class="value">${c.value}</div><div class="sub">${c.sub}</div></div>`
    )
    .join("");
}

function refreshGaps() {
  const thresholdDb = Number(els.threshold.value);
  els.thresholdValue.textContent = `${thresholdDb} dBFS`;
  state.gaps = findSilenceGaps(state.channels, state.buffer.sampleRate, { thresholdDb });
  const duration = state.buffer.duration;
  els.gapsSummary.textContent =
    state.gaps.length === 0
      ? "No silence gaps at this threshold. Tight recording."
      : `${state.gaps.length} gap${state.gaps.length === 1 ? "" : "s"}, ` +
        `${silenceTotal(state.gaps).toFixed(1)}s of ${duration.toFixed(1)}s total. Click one to hear it.`;
  els.gapList.innerHTML = state.gaps
    .map((g, i) => {
      const kind =
        g.start <= 0.001 ? "dead air at the start" : g.end >= duration - 0.001 ? "trailing silence" : "pause";
      return `<li><button type="button" data-gap="${i}">` +
        `<span>${formatTime(g.start)} → ${formatTime(g.end)}</span>` +
        `<span class="gap-kind">${kind} · ${g.duration.toFixed(1)}s</span></button></li>`;
    })
    .join("");
  renderVerdictAndStats();
  updateExportNote();
  draw();
}

function draw() {
  if (!state.buffer) return;
  const canvas = els.wave;
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth;
  const cssHeight = 220;
  if (canvas.width !== cssWidth * dpr) {
    canvas.width = cssWidth * dpr;
    canvas.height = cssHeight * dpr;
  }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = cssWidth;
  const H = cssHeight;
  const mid = H / 2;
  const { start, end } = state.view;
  const span = Math.max(0.001, end - start);
  const xFor = (sec) => ((sec - start) / span) * W;

  g.clearRect(0, 0, W, H);

  // silence gaps as shaded bands
  g.fillStyle = "rgba(184, 168, 143, 0.13)";
  for (const gap of state.gaps) {
    const x1 = Math.max(0, xFor(gap.start));
    const x2 = Math.min(W, xFor(gap.end));
    if (x2 > x1) g.fillRect(x1, 0, x2 - x1, H);
  }

  // selection
  if (state.selection) {
    g.fillStyle = "rgba(242, 163, 60, 0.18)";
    const x1 = xFor(state.selection.start);
    const x2 = xFor(state.selection.end);
    g.fillRect(x1, 0, x2 - x1, H);
  }

  // centre line + dB guides
  g.strokeStyle = "rgba(184, 168, 143, 0.35)";
  g.beginPath();
  g.moveTo(0, mid);
  g.lineTo(W, mid);
  g.stroke();
  g.strokeStyle = "rgba(228, 87, 46, 0.4)";
  g.setLineDash([4, 5]);
  for (const amp of [dbToGain(-1), -dbToGain(-1)]) {
    g.beginPath();
    g.moveTo(0, mid - amp * (mid - 8));
    g.lineTo(W, mid - amp * (mid - 8));
    g.stroke();
  }
  g.setLineDash([]);

  // waveform buckets, one per pixel column
  const sr = state.buffer.sampleRate;
  const buckets = peakBuckets(
    state.channels,
    Math.max(1, Math.floor(W)),
    Math.floor(start * sr),
    Math.ceil(end * sr)
  );
  for (let x = 0; x < buckets.length; x++) {
    const { min, max } = buckets[x];
    const yTop = mid - max * (mid - 8);
    const yBottom = mid - min * (mid - 8);
    const clippedHere = max >= 0.999 || min <= -0.999;
    g.fillStyle = clippedHere ? "#e4572e" : "#f2a33c";
    g.fillRect(x, yTop, 1, Math.max(1, yBottom - yTop));
  }

  // playhead
  if (state.playhead >= start && state.playhead <= end) {
    g.fillStyle = "#f3ead9";
    g.fillRect(xFor(state.playhead), 0, 2, H);
  }

  els.timeNow.textContent = formatTime(state.playhead);
}

/* ---------------- playback ---------------- */

function stopPlayback() {
  if (state.source) {
    try {
      state.source.onended = null;
      state.source.stop();
    } catch {
      /* already stopped */
    }
    state.source = null;
  }
  cancelAnimationFrame(state.raf);
  els.playBtn.textContent = "▶ Play";
}

function playFrom(seconds, until = null) {
  stopPlayback();
  const c = ctx();
  if (c.state === "suspended") c.resume();
  const source = c.createBufferSource();
  source.buffer = state.buffer;
  source.connect(c.destination);
  const offset = Math.max(0, Math.min(seconds, state.buffer.duration - 0.01));
  const length = until ? Math.max(0.05, until - offset) : undefined;
  source.start(0, offset, length);
  state.source = source;
  state.startedAt = c.currentTime;
  state.startedFrom = offset;
  els.playBtn.textContent = "❚❚ Pause";
  source.onended = () => {
    if (state.source === source) {
      state.playhead = until ?? state.buffer.duration;
      stopPlayback();
      draw();
    }
  };
  const tick = () => {
    if (!state.source) return;
    state.playhead = state.startedFrom + (c.currentTime - state.startedAt);
    draw();
    state.raf = requestAnimationFrame(tick);
  };
  tick();
}

els.playBtn.addEventListener("click", () => {
  if (!state.buffer) return;
  if (state.source) {
    state.playhead = state.startedFrom + (ctx().currentTime - state.startedAt);
    stopPlayback();
    draw();
  } else {
    const from = state.playhead >= state.buffer.duration - 0.05 ? 0 : state.playhead;
    playFrom(from, state.selection ? state.selection.end : null);
  }
});

/* ---------------- waveform interaction ---------------- */

function secondsAt(clientX) {
  const rect = els.wave.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  return state.view.start + ratio * (state.view.end - state.view.start);
}

let dragStart = null;
els.wave.addEventListener("pointerdown", (event) => {
  if (!state.buffer) return;
  dragStart = secondsAt(event.clientX);
  els.wave.setPointerCapture(event.pointerId);
});
els.wave.addEventListener("pointermove", (event) => {
  if (dragStart === null) return;
  const now = secondsAt(event.clientX);
  if (Math.abs(now - dragStart) > 0.03) {
    state.selection = {
      start: Math.min(dragStart, now),
      end: Math.max(dragStart, now),
    };
    updateSelectionUi();
    draw();
  }
});
els.wave.addEventListener("pointerup", (event) => {
  if (dragStart === null) return;
  const now = secondsAt(event.clientX);
  if (Math.abs(now - dragStart) <= 0.03) {
    // plain click: seek, keep any selection
    state.playhead = now;
    if (state.source) playFrom(now, state.selection ? state.selection.end : null);
    draw();
  }
  dragStart = null;
});

function zoomBy(factor, centreSec = null) {
  const { start, end } = state.view;
  const span = end - start;
  const centre = centreSec ?? (start + end) / 2;
  const newSpan = Math.max(0.05, Math.min(state.buffer.duration, span * factor));
  let newStart = centre - ((centre - start) / span) * newSpan;
  newStart = Math.max(0, Math.min(newStart, state.buffer.duration - newSpan));
  state.view = { start: newStart, end: newStart + newSpan };
  draw();
}
els.wave.addEventListener(
  "wheel",
  (event) => {
    if (!state.buffer) return;
    event.preventDefault();
    zoomBy(event.deltaY > 0 ? 1.25 : 0.8, secondsAt(event.clientX));
  },
  { passive: false }
);
$("zoom-in").addEventListener("click", () => state.buffer && zoomBy(0.5));
$("zoom-out").addEventListener("click", () => state.buffer && zoomBy(2));
$("zoom-fit").addEventListener("click", () => {
  if (!state.buffer) return;
  state.view = { start: 0, end: state.buffer.duration };
  draw();
});
window.addEventListener("resize", draw);

function updateSelectionUi() {
  const sel = state.selection;
  els.exportSelection.disabled = !sel;
  els.clearSelection.hidden = !sel;
  els.selectionLabel.textContent = sel
    ? `selected ${formatTime(sel.start)} → ${formatTime(sel.end)} (${(sel.end - sel.start).toFixed(1)}s)`
    : "";
}
els.clearSelection.addEventListener("click", () => {
  state.selection = null;
  updateSelectionUi();
  draw();
});

/* ---------------- gaps + export ---------------- */

els.gapList.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-gap]");
  if (!button) return;
  const gap = state.gaps[Number(button.dataset.gap)];
  if (!gap) return;
  state.playhead = Math.max(0, gap.start - 0.4);
  playFrom(state.playhead, Math.min(state.buffer.duration, gap.end + 0.4));
});

els.threshold.addEventListener("input", () => state.buffer && refreshGaps());
els.gain.addEventListener("input", updateExportNote);

function currentGainDb() {
  return Number(els.gain.value);
}

function updateExportNote() {
  els.gainValue.textContent = `${currentGainDb()} dB`;
  if (!state.buffer) return;
  const loud = loudRange(state.gaps, state.buffer.duration);
  const trimmed = state.buffer.duration - (loud.end - loud.start);
  const peakAfter = state.stats.peakDb + currentGainDb();
  els.exportNote.textContent =
    `The loud part is ${formatTime(loud.start)} → ${formatTime(loud.end)}` +
    (trimmed > 0.1 ? ` (trims ${trimmed.toFixed(1)}s of dead air)` : " (nothing to trim)") +
    `. Peak after gain: ${peakAfter.toFixed(1)} dBFS` +
    (peakAfter > 0 ? " — that will clip, lower the gain." : ".");
}

function exportRange(range, suffix) {
  const sr = state.buffer.sampleRate;
  const { bytes, clipped } = encodeWav(state.channels, sr, {
    startFrame: Math.floor(range.start * sr),
    endFrame: Math.ceil(range.end * sr),
    gainDb: currentGainDb(),
  });
  if (clipped > 0) {
    const ok = window.confirm(
      `This export would clip ${clipped.toLocaleString()} samples at ${currentGainDb()} dB gain. Save it anyway?`
    );
    if (!ok) return;
  }
  const base = state.name.replace(/\.[^.]+$/, "").replace(/[^\w-]+/g, "-") || "loudpeek";
  const blob = new Blob([bytes], { type: "audio/wav" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${base}-${suffix}.wav`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

els.exportLoud.addEventListener("click", () => {
  if (!state.buffer) return;
  exportRange(loudRange(state.gaps, state.buffer.duration), "loud-part");
});
els.exportSelection.addEventListener("click", () => {
  if (state.selection) exportRange(state.selection, "selection");
});
els.exportAll.addEventListener("click", () => {
  if (state.buffer) exportRange({ start: 0, end: state.buffer.duration }, "full");
});

/* ---------------- file intake ---------------- */

els.dropzone.addEventListener("click", (event) => {
  if (event.target === els.demoBtn) return;
  els.fileInput.click();
});
els.dropzone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    els.fileInput.click();
  }
});
els.fileInput.addEventListener("change", () => {
  const file = els.fileInput.files[0];
  if (file) loadFile(file);
  els.fileInput.value = "";
});
els.demoBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  loadDemo();
});
for (const type of ["dragenter", "dragover"]) {
  els.dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    els.dropzone.classList.add("dragging");
  });
}
for (const type of ["dragleave", "drop"]) {
  els.dropzone.addEventListener(type, (event) => {
    event.preventDefault();
    els.dropzone.classList.remove("dragging");
  });
}
els.dropzone.addEventListener("drop", (event) => {
  const file = event.dataTransfer.files[0];
  if (file) loadFile(file);
});
document.addEventListener("keydown", (event) => {
  if (event.code === "Space" && state.buffer && !/INPUT|BUTTON|TEXTAREA/.test(document.activeElement.tagName)) {
    event.preventDefault();
    els.playBtn.click();
  }
});
