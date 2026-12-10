// Minimal AIFF / AIFF-C (uncompressed, 'NONE' or 'sowt') to WAV converter.
// Chromium cannot play AIFF, so these are converted in memory before playback.

function readExtended(buf, off) {
  // 80-bit IEEE 754 extended float (sample rate)
  const exp = buf.readUInt16BE(off) & 0x7fff;
  const sign = buf.readUInt16BE(off) & 0x8000 ? -1 : 1;
  const hi = buf.readUInt32BE(off + 2);
  const lo = buf.readUInt32BE(off + 6);
  if (exp === 0 && hi === 0 && lo === 0) return 0;
  const mant = hi * 2 ** 32 + lo;
  return sign * mant * 2 ** (exp - 16383 - 63);
}

function aiffToWav(buf) {
  if (buf.toString('ascii', 0, 4) !== 'FORM') throw new Error('Not an AIFF file');
  const form = buf.toString('ascii', 8, 12);
  const isAifc = form === 'AIFC';
  let off = 12;
  let channels = 0, bits = 0, rate = 0, littleEndian = false;
  let ssnd = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32BE(off + 4);
    const body = off + 8;
    if (id === 'COMM') {
      channels = buf.readUInt16BE(body);
      bits = buf.readUInt16BE(body + 6);
      rate = readExtended(buf, body + 8);
      if (isAifc) {
        const comp = buf.toString('ascii', body + 18, body + 22);
        if (comp === 'sowt') littleEndian = true;
        else if (comp !== 'NONE' && comp !== 'twos') throw new Error('Compressed AIFF-C not supported: ' + comp);
      }
    } else if (id === 'SSND') {
      const dataOffset = buf.readUInt32BE(body);
      const start = body + 8 + dataOffset;
      const end = Math.min(body + size, buf.length);
      ssnd = buf.subarray(start, end);
    }
    off = body + size + (size & 1);
  }
  if (!ssnd || !channels || !bits) throw new Error('Bad AIFF file');

  const bytesPer = Math.ceil(bits / 8);
  const frameBytes = bytesPer * channels;
  const frames = Math.floor(ssnd.length / frameBytes);
  const dataLen = frames * frameBytes;
  const out = Buffer.alloc(44 + dataLen);
  out.write('RIFF', 0); out.writeUInt32LE(36 + dataLen, 4); out.write('WAVE', 8);
  out.write('fmt ', 12); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22); out.writeUInt32LE(Math.round(rate), 24);
  out.writeUInt32LE(Math.round(rate) * frameBytes, 28); out.writeUInt16LE(frameBytes, 32);
  out.writeUInt16LE(bytesPer * 8, 34); out.write('data', 36); out.writeUInt32LE(dataLen, 40);

  const dst = out.subarray(44);
  if (bytesPer === 1) {
    // AIFF 8-bit is signed, WAV 8-bit is unsigned
    for (let i = 0; i < dataLen; i++) dst[i] = (ssnd[i] + 128) & 0xff;
  } else if (littleEndian) {
    ssnd.copy(dst, 0, 0, dataLen);
  } else {
    for (let i = 0; i < dataLen; i += bytesPer) {
      for (let b = 0; b < bytesPer; b++) dst[i + b] = ssnd[i + bytesPer - 1 - b];
    }
  }
  return out;
}

module.exports = { aiffToWav };
