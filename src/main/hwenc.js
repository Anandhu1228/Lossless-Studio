'use strict';

const { ffmpegPath } = require('./ffbin');
const { run } = require('./proc');

// QP 14 matches the CPU CRF 14 target: very high quality, only used when a clip must be re-encoded.
const QP = '14';

const ORDER = {
  h264: ['h264_nvenc', 'h264_amf', 'h264_qsv'],
  hevc: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv'],
  av1: ['av1_nvenc', 'av1_amf', 'av1_qsv'],
};

/** Flags for one hardware encoder. null when this build has no such encoder name. */
function encodeArgs(codec, name, { profile, bf }) {
  const b = String(bf);
  if (codec === 'h264' && name === 'h264_nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p7', '-tune', 'hq', '-rc', 'constqp', '-qp', QP,
      '-spatial-aq', '1', '-profile:v', profile, '-bf', b, '-b_ref_mode', 'disabled'];
  }
  if (codec === 'h264' && name === 'h264_amf') {
    return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', QP, '-qp_p', QP, '-qp_b', '16',
      '-profile:v', profile, '-bf', b];
  }
  if (codec === 'h264' && name === 'h264_qsv') {
    return ['-c:v', 'h264_qsv', '-preset', 'veryslow', '-global_quality', QP, '-profile:v', profile, '-bf', b];
  }
  if (codec === 'hevc' && name === 'hevc_nvenc') {
    return ['-c:v', 'hevc_nvenc', '-preset', 'p7', '-tune', 'hq', '-rc', 'constqp', '-qp', QP,
      '-spatial-aq', '1', '-profile:v', 'main', '-bf', b, '-b_ref_mode', 'disabled'];
  }
  if (codec === 'hevc' && name === 'hevc_amf') {
    return ['-c:v', 'hevc_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', QP, '-qp_p', QP, '-profile:v', 'main'];
  }
  if (codec === 'hevc' && name === 'hevc_qsv') {
    return ['-c:v', 'hevc_qsv', '-preset', 'veryslow', '-global_quality', QP, '-profile:v', 'main', '-bf', b];
  }
  if (codec === 'av1' && name === 'av1_nvenc') {
    return ['-c:v', 'av1_nvenc', '-preset', 'p7', '-tune', 'hq', '-rc', 'constqp', '-qp', QP, '-bf', b];
  }
  if (codec === 'av1' && name === 'av1_amf') {
    return ['-c:v', 'av1_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', QP, '-qp_p', QP];
  }
  if (codec === 'av1' && name === 'av1_qsv') {
    return ['-c:v', 'av1_qsv', '-preset', 'veryslow', '-global_quality', QP];
  }
  return null;
}

function vendor(name) {
  if (!name) return null;
  if (name.includes('nvenc')) return 'NVIDIA';
  if (name.includes('qsv')) return 'Intel';
  if (name.includes('amf')) return 'AMD';
  return null;
}

async function probe(codec, name) {
  const args = encodeArgs(codec, name, { profile: codec === 'h264' ? 'high' : 'main', bf: 0 });
  if (!args) return false;
  const r = await run(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.08',
    '-frames:v', '2', '-an',
    ...args, '-pix_fmt', 'yuv420p',
    '-f', 'null', '-',
  ], { allowFailure: true, timeoutMs: 8000 });
  return r.code === 0;
}

let cached = null;
let pending = null;

/** Which hardware encoder actually runs on this PC. Compiled-but-missing hardware is skipped. */
async function gpuEncoders(compiled) {
  if (cached) return cached;
  if (pending) return pending;
  pending = (async () => {
    const out = { h264: null, hevc: null, av1: null };
    for (const codec of ['h264', 'hevc', 'av1']) {
      for (const name of ORDER[codec]) {
        if (compiled && compiled.length && !compiled.includes(name)) continue;
        if (await probe(codec, name)) { out[codec] = name; break; }
      }
    }
    cached = out;
    pending = null;
    return out;
  })();
  return pending;
}

module.exports = { encodeArgs, vendor, gpuEncoders };
