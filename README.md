# loudpeek

![loudpeek checking a demo recording: quiet start, silence gaps, one clipped hit](assets/preview.png)

I kept uploading voice recordings and only finding out afterwards that the
first two seconds were dead air, or the whole thing was whisper-quiet, or one
loud laugh had clipped. Opening a full audio editor just to check levels felt
like overkill, so I built this: drop the file in your browser, get the answer
in a second, export a trimmed copy if you need one.

Nothing is uploaded. Decoding and analysis happen in the tab, which also means
it works offline once the page has loaded.

## What it tells you

- **Peak and average (RMS) loudness in dBFS**, plus crest factor
- **Clipping**: how many samples hit full scale, and the longest clipped run.
  Clipped spots are painted red on the waveform.
- **Silence gaps** with timestamps — dead air at the start, long pauses,
  trailing silence. Click a gap to hear it. The silence threshold is a slider,
  because "silent" depends on your room.
- A plain-English verdict: too quiet, healthy, hot, or clipping.

And the part I actually use most: **export the loud part**. One click saves a
WAV with the leading/trailing dead air trimmed off, with optional gain. You can
also drag a selection on the waveform and export just that. If your gain would
clip, it warns you before saving instead of quietly ruining the file.

The waveform zooms (scroll or the +/− buttons), click seeks, space plays and
pauses. There is a built-in demo recording if you just want to poke at it — it
has dead air, a quiet part and a clipped hit on purpose.

## Run it

No build step, no dependencies. Clone and serve the folder:

```bash
git clone https://github.com/codewithkrrish/loudpeek.git
cd loudpeek
python3 -m http.server 8000
# open http://localhost:8000
```

Any static host works too — GitHub Pages, Netlify, a folder on your own site.

## How it works

`src/analyze.js` is pure JavaScript with no DOM or WebAudio in it: stats,
silence scanning, waveform buckets and the WAV encoder all take plain
`Float32Array` channels. That is why the tests can run under Node with
synthetic buffers:

```bash
npm test   # node --test, 14 tests
```

`src/app.js` is only the wiring — WebAudio decode, canvas, controls.

```
index.html          page + copy
src/analyze.js      the actual maths (tested)
src/app.js          UI wiring
src/styles.css      studio-console theme
tests/              node:test suite on synthetic audio
assets/preview.png  README preview, drawn from the demo signal
```

## Honest limitations

- RMS is not LUFS. This spots "too quiet" and "clipping"; it is not a
  broadcast loudness meter and does not claim to be.
- Export is 16-bit WAV only. Lossless and encoder-free, but bigger than MP3 —
  convert afterwards if size matters.
- The whole file is decoded into memory. A few minutes is instant; an
  hour-long podcast will take a moment and use real RAM.
- Format support is whatever your browser can decode. WAV, MP3 and OGG are
  safe everywhere; M4A/FLAC depend on the browser.

## License

MIT — see [LICENSE](LICENSE).

Built by [Krrish](https://github.com/codewithkrrish) ·
[@espreesio](https://www.instagram.com/espreesio)
