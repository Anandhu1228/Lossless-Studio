'use strict';
const path = require('path');

// In a packaged app the binaries live in app.asar.unpacked (see "asarUnpack" in package.json);
// executables cannot be spawned from inside the asar archive.
function unpacked(p) {
  return p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
}

const ffmpegPath = unpacked(require('ffmpeg-static'));
const ffprobePath = unpacked(require('ffprobe-static').path);

module.exports = { ffmpegPath, ffprobePath };
