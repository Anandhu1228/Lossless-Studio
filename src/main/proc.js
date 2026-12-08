'use strict';
const { spawn } = require('child_process');

class CancelledError extends Error {
  constructor() { super('Cancelled'); this.cancelled = true; }
}

/**
 * Spawns a binary with an argument array (never through a shell, so paths with spaces,
 * quotes or unicode are passed verbatim).
 *
 * opts.onStderrLine(line)  - called per stderr line (ffmpeg writes progress with '\r')
 * opts.onStdoutData(buf)   - streaming stdout consumer; when given, stdout is not buffered
 * opts.job                 - { kill() registered here } used for cancellation
 */
function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (opts.job && opts.job.cancelled) return reject(new CancelledError());
    const child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let timer = null;
    if (opts.timeoutMs) {
      timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, opts.timeoutMs);
    }
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const out = [];
    let err = '';
    let lineBuf = '';
    if (opts.job) opts.job.child = child;

    child.stdout.on('data', (d) => {
      if (opts.onStdoutData) opts.onStdoutData(d);
      else out.push(d);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      if (err.length < 2_000_000) err += d;
      if (!opts.onStderrLine) return;
      lineBuf += d;
      const parts = lineBuf.split(/[\r\n]+/);
      lineBuf = parts.pop();
      for (const p of parts) if (p) opts.onStderrLine(p);
    });
    child.on('error', (e) => { clearTimer(); reject(e); });
    child.on('close', (code) => {
      clearTimer();
      if (opts.job) opts.job.child = null;
      if (lineBuf && opts.onStderrLine) opts.onStderrLine(lineBuf);
      if (opts.job && opts.job.cancelled) return reject(new CancelledError());
      const stdout = Buffer.concat(out);
      if (code !== 0 && !opts.allowFailure) {
        const e = new Error(`${require('path').basename(bin)} exited with code ${code}: ${err.trim().split(/\r?\n/).slice(-6).join('\n')}`);
        e.stderr = err;
        return reject(e);
      }
      resolve({ code, stdout, stderr: err });
    });
  });
}

function createJob() {
  return {
    cancelled: false,
    child: null,
    cancel() {
      this.cancelled = true;
      if (this.child) {
        try { this.child.kill(); } catch { /* already gone */ }
      }
    },
  };
}

/** Runs async tasks with limited concurrency. */
function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

/** Parses "time=HH:MM:SS.xx" from an ffmpeg stats line; returns seconds or null. */
function parseTime(line) {
  const m = /time=\s*(-?)(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
  if (!m) return null;
  const t = (+m[2]) * 3600 + (+m[3]) * 60 + parseFloat(m[4]);
  return m[1] ? -t : t;
}

module.exports = { run, createJob, limiter, parseTime, CancelledError };
