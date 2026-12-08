// Generates OBS-like test recordings (1080p60 H.264 High, 2 s GOP, B-frames, AAC 48 kHz stereo)
// plus one 30 fps clip for the compatibility test. File names deliberately contain spaces and an
// apostrophe to exercise Windows path handling.
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ffmpeg = require('ffmpeg-static');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'test-media', 'obs recordings');
mkdirSync(outDir, { recursive: true });

const DURATION = 20;
const clips = [
  { name: 'OBS clip A.mp4', src: 'testsrc', fps: 60, hz: 440 },
  { name: 'OBS clip B.mp4', src: 'testsrc2', fps: 60, hz: 660 },
  { name: "it's OBS clip C.mp4", src: 'smptehdbars', fps: 60, hz: 880, overlay: true },
  { name: 'phone 30fps.mp4', src: 'testsrc', fps: 30, hz: 330 },
];

for (const c of clips) {
  const out = path.join(outDir, c.name);
  if (existsSync(out) && statSync(out).size > 0) { console.log('exists:', c.name); continue; }
  const gop = c.fps * 2;
  let vsrc = `${c.src}=size=1920x1080:rate=${c.fps}:duration=${DURATION}`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', vsrc,
    '-f', 'lavfi', '-i', `sine=frequency=${c.hz}:sample_rate=48000:duration=${DURATION}`];
  if (c.overlay) {
    // Moving box so that every frame differs (bars alone would compress to nothing).
    args.push('-vf', `drawbox=x='mod(t*720,1800)':y=480:w=120:h=120:color=white@1:t=fill`);
  }
  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-x264-params', `keyint=${gop}:min-keyint=${gop}:scenecut=0:bframes=2:nal-hrd=cbr`,
    '-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '8M',
    '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
    '-video_track_timescale', '15360',
    out);
  console.log('creating:', c.name);
  const r = spawnSync(ffmpeg, args, { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
console.log('Test media in:', outDir);
