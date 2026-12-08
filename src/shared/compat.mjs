// Shared between the renderer (import) and the main process (dynamic import()).

export function fpsLabel(fps) {
  if (!fps) return '?';
  const r = Math.round(fps * 1000) / 1000;
  return Number.isInteger(r) ? String(r) : r.toFixed(3).replace(/0+$/, '');
}

const CODEC_NAMES = {
  h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg4: 'MPEG-4', prores: 'ProRes',
  aac: 'AAC', opus: 'Opus', mp3: 'MP3', ac3: 'AC-3', eac3: 'E-AC-3', flac: 'FLAC', pcm_s16le: 'PCM',
};
export const codecLabel = (c) => CODEC_NAMES[c] || (c || '?').toUpperCase();

/** The stream parameters that must be identical for a lossless (stream copy) join. */
export function formatOf(probe) {
  const v = probe.video;
  return {
    vcodec: v.codec,
    profile: v.profile || '',
    width: v.width,
    height: v.height,
    fps: v.fps,
    pixFmt: v.pixFmt,
    timeBase: v.timeBase,
    audio: (probe.audio || []).map((a) => ({ codec: a.codec, sampleRate: a.sampleRate, channels: a.channels })),
  };
}

/**
 * Returns human readable reasons why `clip` cannot be stream-copy joined with `ref`,
 * phrased "<property> <clip value> vs <reference value>", e.g. "fps 30 vs 60".
 */
export function compareFormats(clip, ref) {
  if (!ref) return [];
  const r = [];
  if (clip.vcodec !== ref.vcodec) r.push(`video codec ${codecLabel(clip.vcodec)} vs ${codecLabel(ref.vcodec)}`);
  else if ((clip.profile || '') !== (ref.profile || '')) r.push(`profile ${clip.profile || 'none'} vs ${ref.profile || 'none'}`);
  if (clip.width !== ref.width || clip.height !== ref.height) {
    r.push(`resolution ${clip.width}x${clip.height} vs ${ref.width}x${ref.height}`);
  }
  if (Math.abs(clip.fps - ref.fps) > 0.01) r.push(`fps ${fpsLabel(clip.fps)} vs ${fpsLabel(ref.fps)}`);
  if (clip.pixFmt !== ref.pixFmt) r.push(`pixel format ${clip.pixFmt} vs ${ref.pixFmt}`);
  const ca = clip.audio || [];
  const ra = ref.audio || [];
  if (ca.length !== ra.length) {
    r.push(`audio tracks ${ca.length} vs ${ra.length}`);
  } else {
    ca.forEach((a, i) => {
      const b = ra[i];
      const t = ca.length > 1 ? ` (track ${i + 1})` : '';
      if (a.codec !== b.codec) r.push(`audio codec ${codecLabel(a.codec)} vs ${codecLabel(b.codec)}${t}`);
      if (a.sampleRate !== b.sampleRate) r.push(`sample rate ${a.sampleRate} vs ${b.sampleRate}${t}`);
      if (a.channels !== b.channels) r.push(`channels ${a.channels} vs ${b.channels}${t}`);
    });
  }
  return r;
}

/** Video encoders the app can use to produce segments that join with a stream-copied codec. */
export const VIDEO_ENCODERS = { h264: 'libx264', hevc: 'libx265' };
export const AUDIO_ENCODERS = {
  aac: 'aac', opus: 'libopus', mp3: 'libmp3lame', ac3: 'ac3', eac3: 'eac3', flac: 'flac',
  pcm_s16le: 'pcm_s16le', pcm_s24le: 'pcm_s24le',
};

export function canReencodeTo(fmt, encoders) {
  if (!fmt) return false;
  const v = VIDEO_ENCODERS[fmt.vcodec];
  if (!v || (encoders && !encoders.includes(v))) return false;
  return (fmt.audio || []).every((a) => {
    const e = AUDIO_ENCODERS[a.codec];
    return e && (!encoders || encoders.includes(e));
  });
}
