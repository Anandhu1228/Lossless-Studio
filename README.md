# Lossless Studio

A local Windows desktop video editor with a Clipchamp-style UI whose export is **ffmpeg stream copy** by default:
no bitrate, frame-rate or resolution change, no dropped frames, originals never touched, no network access.

Electron 45 · plain HTML/CSS/JS (ES modules, no bundler) · bundled `ffmpeg-static` + `ffprobe-static`.

## Run

```powershell
npm install          # downloads Electron + the ffmpeg/ffprobe binaries
npm start            # run the app
npm run build        # Windows installer (NSIS) + portable .exe in dist\
```

Optional:

```powershell
npm run make-test-media   # writes 4 synthetic 1080p "OBS" clips to test-media\obs recordings\
npm test                  # headless acceptance tests of the export pipeline (needs the test media)
npm run test:preview      # launches the app, plays a 5-clip timeline and measures preview gaps
npm run test:ui           # launches the app, drives text / shapes / masks / images end to end, exports,
                          # and saves screenshots to test-output\ui-selftest\ (run npm test first: it makes the test image)
npm run build:dir         # unpacked build in dist\win-unpacked (fast, for testing packaging)
```

## Using it

| Action | How |
| --- | --- |
| Import | **Import** button, or drop files on the library / timeline (videos and PNG / JPG / WebP / BMP images) |
| Add to timeline | Drag from the library onto the timeline, or the **+** on a thumbnail |
| Add text | **Text** tab → click a style (Title, Subtitle, Lower third, Outline, Neon, …), or press T |
| Add shapes / markup | **Graphics** tab → pick a colour, then Rectangle, Rounded box, Circle, Filled box, Highlight, Arrow or Line |
| Blur / pixelate an area | **Graphics** tab → Blur area, Blur face (ellipse) or Pixelate |
| Edit text / graphics | Drag on the preview to move; handles resize (text corners scale the font, sides set the wrap width; line/arrow end points, Shift = 45°); edges snap to the centre and borders. Double-click text to edit it. Alt+arrows nudge (Shift = 10 px) |
| Text / graphics timing | Drag the item or its edges on the **T** track above the video; S splits the selected item; Ctrl+D duplicates |
| Play / pause | Space |
| Frame step | ← / → (Shift = 1 s) · Home / End |
| Split at playhead | S |
| Ripple delete | Del / Backspace |
| Mute | M |
| Undo / redo | Ctrl+Z / Ctrl+Y (or Ctrl+Shift+Z) |
| Zoom timeline | Ctrl + mouse wheel, + / −, or the zoom slider |
| Scroll timeline | Mouse wheel |
| Save / open project | Ctrl+S / Ctrl+O (`.lsproj` JSON) |
| Export | Ctrl+E |

Trim by dragging clip edges; reorder by dragging clips. Trims and splits snap to keyframes (orange triangles)
unless **Frame-accurate (smart cut)** is on. The project autosaves to `%APPDATA%\Lossless Studio\autosave.lsproj`
and is restored on the next launch.

### What is lossless and what is not

Every clip shows a badge, and the top bar and export dialog list exactly which segments get re-encoded.

| Feature | Video | Audio |
| --- | --- | --- |
| Reorder, trim/split on keyframes, delete | stream copy | stream copy |
| Mute | stream copy | silence encoded (AAC 256k+) |
| Volume | stream copy | re-encoded (AAC 256k+) |
| Smart cut (frame-accurate) | only the partial GOP at the cut is re-encoded; the rest of the clip is copied | copy / matching |
| Speed | **that clip only**: libx264/libx265 CRF 14 preset slow, source resolution and fps (not lossless, confirmed in a dialog) | re-encoded (atempo) |
| Incompatible clip (e.g. 30 vs 60 fps) | blocked unless you choose "Re-encode only this clip to match" | matched |
| Text, shapes, blur / pixelate | **only the GOPs under the item**: from the keyframe at or before its start to the keyframe at or after its end (CRF 14, source format). The rest of the clip stays stream-copied. On a clip that is already re-encoded (speed, compat), no extra cost | **stream copy** (taken straight from the source for those GOPs) |
| Image between clips | **only the image segment**: encoded in the exact project format (resolution, fps, profile, B-frames, timescale, colour tags), fit or fill | silence, matching the project audio |

Text and graphics are amber on the timeline, with a **RE-ENCODES n s** badge on each item and amber stripes over
the exact video span that gets re-encoded. The inspector lists the ranges, and the export dialog lists them as
**GRAPHICS · RE-ENCODE** segments.

The preview draws text and shapes with the same Canvas code that renders the transparent PNG layers burned in by
ffmpeg, so position, font, colour, outline, shadow and background match the export. Blur and pixelate are
approximated in the preview and done with `gblur` / area-downscale pixelation inside the shape on export.

The compatibility check compares codec, profile, resolution, fps, pixel format, audio codec, sample rate and
channel count when you import a clip and again when you add it to the timeline, and names the mismatch
(for example `Reason: fps 30 vs 60`).

### Export and verification

The default file name is `<project name>_<YYYY-MM-DD_HH-mm-ss>`, and you choose the folder (remembered).
The export runs ffmpeg from the main process with a progress bar parsed from `time=` and a **Cancel** button.
It writes to `<name>.exporting.<ext>` and renames the file only when it is complete.

When it finishes, a verification panel runs ffprobe on the output and compares codec, resolution, fps,
pixel format, bitrate, duration, audio format and file size against the sources (expected size ≈ the sum of the kept parts).
It also shows either the green **Lossless: video stream copied** badge or a yellow warning listing every
re-encoded segment. **Deep verify** hashes every video packet of the output and of the kept source ranges
(`framemd5`) and confirms that each stream-copied segment is bit-identical.

## Folder structure

```
video_editor_app/
├─ package.json            scripts + electron-builder config (nsis + portable, ffmpeg asar-unpacked)
├─ main.js                 main process: window, app:// protocol (UI + media with Range), IPC, export jobs
├─ preload.js              contextBridge API (contextIsolation on, nodeIntegration off, sandbox on)
├─ scripts/
│  ├─ make-test-media.mjs  generates the synthetic OBS-style test clips
│  └─ acceptance-test.mjs  headless export tests (lossless, mute, volume, speed, smart cut, compat, overlays,
│                          masks, images, originals)
└─ src/
   ├─ shared/compat.mjs    format comparison + labels (used by main and renderer)
   ├─ main/
   │  ├─ ffbin.js          ffmpeg/ffprobe paths (handles app.asar.unpacked)
   │  ├─ proc.js           spawn wrapper (no shell, so paths with spaces are safe), cancel jobs, time= parser
   │  ├─ media.js          ffprobe summary, keyframe scan, audio packet grid, thumbnails, waveform
   │  ├─ cache.js          per-file analysis cache (invalidated by size/mtime)
   │  └─ exporter.js       export plan, segment rendering, concat lists, ffmpeg run, verification
   └─ renderer/
      ├─ index.html, styles.css
      └─ js/
         ├─ app.js          wiring, commands, shortcuts, projects, autosave
         ├─ store.js        document state, undo/redo, keyframe helpers, per-clip export status
         ├─ player.js       gapless double-buffered preview (2 × <video>, requestVideoFrameCallback)
         ├─ timeline.js     canvas ruler/filmstrip/keyframes/waveform/re-encode stripes, clips + text/graphics track
         ├─ library.js      media list (thumbnail, duration, resolution, fps, codec, compat warnings, images)
         ├─ catalog.js      Text and Graphics tabs (style presets, shapes, colours, masks)
         ├─ overlays.js     text layout, shape / mask drawing, presets, PNG layers for export
         ├─ overlayEditor.js on-preview selection, move / resize / snapping
         ├─ inspector.js    clip / image / text / shape / mask / project panels
         ├─ exportDialog.js export setup, progress, verification panel, deep verify
         ├─ selftest.js     preview gap self-test (test:preview) and UI self-test (test:ui)
         └─ util.js         DOM helpers, modal, toast, icons
```

## How the lossless export works

The export uses the concat demuxer over the **original files**, with no intermediate copies of copy-only parts:

```
ffmpeg -f concat -safe 0 -auto_convert 0 -fflags +genpts -i video.txt
       -f concat -safe 0 -auto_convert 0 -i audio.txt
       -map 0:v:0 -map 1:a -c copy -avoid_negative_ts make_zero -movflags +faststart out.mp4
```

Details that matter for correctness:

- **Keyframe-exact video cuts with B-frames.** The concat demuxer's `outpoint` compares packet **DTS**, not PTS.
  The video list therefore uses `inpoint = keyframe PTS` and `outpoint = next-keyframe DTS − 2 µs`, plus a `duration`
  directive, so the next GOP's IDR never leaks in and no frame of the kept range is lost.
- **Separate audio list.** Audio comes from a second concat input over the same files. Its in/out points sit on
  the AAC packet grid and are chosen so the accumulated A/V drift stays under one audio frame (≈21 ms) without
  ever producing non-monotonic timestamps.
- **Segment-only re-encodes.** Mute/volume, smart cut, speed and compat clips are rendered to temporary pieces in
  `%TEMP%` that cover only the affected range. Encoded video pieces match the source's timescale, B-frame
  depth, profile, pixel format and colour tags, so they join the stream-copied parts cleanly. `-auto_convert 1`
  (in-band SPS/PPS) is used only when the parameter sets differ.
- **Overlays touch whole GOPs only.** A stream-copied clip is split at its keyframes. The GOPs an overlay touches
  are decoded, composited with the overlay's PNG layer (`overlay=0:0:enable='gte(t,a)*lt(t,b)'`, or a blurred /
  pixelated copy through the layer's alpha for masks), and re-encoded in the source format. Their audio list
  entries still point at the source file, so the audio stays stream-copied. Overlay timing is frame-exact.
- **Images** are looped into a segment of exactly `round(duration × fps)` frames in the project format, with
  `anullsrc` silence in the project's audio format.
- **Originals are read-only.** Sources are only ever opened as ffmpeg inputs. The output must not be one of the
  inputs, and temporary pieces live in a separate temp folder that is deleted afterwards.
- **No network.** The UI and media are served from a custom `app://` scheme, every http/https/ws request is
  blocked in the session, there is a strict CSP, spellcheck is off (it would download dictionaries), and there are
  no updaters, accounts or telemetry.

### Preview

The preview plays the original files directly through two `<video>` elements. While one shows the current segment,
the other is pre-seeked to the next one; the swap is timed with `requestVideoFrameCallback` and the measured start
latency. The UI states that the preview is a close simulation and that the exported file is the exact result.

## Verified results (synthetic 1080p60 OBS-style clips)

- `npm test`: 62/62 checks pass. The output's video packets are bit-identical to the sources, frame counts are
  exact, size and bitrate are within 3% of the kept parts, mute leaves the video bit-identical with silent
  audio, the 30 fps clip is rejected with `Reason: fps 30 vs 60`, and SHA-256 of every original is unchanged.
  - A text overlay at 3.2–5.1 s re-encodes only 2.00–6.00 s. It appears on exactly its first frame and is gone on
    the frame after its last. Its audio is copied, every other packet is bit-identical, and A/V drift is under 25 ms.
  - Blur and pixelate masks re-encode only their GOP ranges, blur inside the shape and leave the outside untouched.
  - A 4:3 image between two clips is letterboxed, silent and exactly 180 frames, and both clips stay bit-identical.
- `npm run test:preview`: 4 clip joins, 0 skipped frames, 0 late swaps.
- `npm run test:ui`: 17/17 checks. These cover image playback in the preview, keyframe-aligned stripes, the editors,
  the blur preview matching the on-screen frame, and an export with the renderer-drawn layers that passes verification.

## Limitations

- Lossless joins need clips with identical formats (typical for one OBS profile). Mixed sources need the
  per-clip "re-encode to match" option.
- Keyframe-only cuts land on keyframes (OBS default: every 2 s). Smart cut gives frame accuracy at the cost of a
  short re-encoded section at each cut.
- Variable-frame-rate sources (common from phones) are flagged. They are stream-copied as is, but preview timing
  and smart cut are approximate for them.
- One video track and one audio row. Text, shapes and masks are static (no animations or transitions), so the
  re-encoded part stays limited to the GOPs they touch.
- An overlay on a 2-second-GOP recording re-encodes at least one whole GOP (up to ~2 s), even if the overlay is
  shorter. That is the smallest unit that can be re-encoded without touching neighbouring frames.
- Fonts are the Windows system fonts listed in the Text panel. A project opened on a PC without one of them falls
  back to Segoe UI.
