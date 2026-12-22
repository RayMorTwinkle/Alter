// Canonical 44-byte little-endian PCM WAV header, also used to validate Hub uploads.
export function monoPcm16Header(bytes: number, rate: number) {
  const wav = Buffer.alloc(44);
  wav.write("RIFF");
  wav.writeUInt32LE(bytes + 36, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(2 * rate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(bytes, 40);
  return wav;
}

// Prefer a quiet 100 ms window straddling an upload boundary. The checkpoint
// stays an exact chunk index even when the selected duration changes.
export function segmentLength(frames: Buffer[]) {
  let best = 30, energy = Infinity;
  for (let i = 30; i >= 25; i--) {
    const left = frames[i - 1]!, right = frames[i]!;
    let sum = 0;
    for (let j = 0; j < 4800 && j < left.length; j += 2) {
      sum += left.readInt16LE(left.length - j - 2) ** 2;
      if (j < right.length) sum += right.readInt16LE(j) ** 2;
    }
    if (sum < energy) { energy = sum; best = i; }
  }
  return best;
}

// Windowed sinc low-pass before 3:1 decimation. Keep the playback original.
const taps = Array.from({ length: 25 }, (_, i) => {
  const x = i - 12;
  return x ? Math.sin(Math.PI * x / 3) / (Math.PI * x) * (0.54 + 0.46 * Math.cos(Math.PI * x / 12)) : 1 / 3;
});
const gain = taps.reduce((a, b) => a + b);
export function speechWav(frames: Buffer[]) {
  const pcm = Buffer.concat(frames);
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
  const output = Buffer.alloc(Math.ceil(samples.length / 3) * 2);
  for (let i = 0; i < samples.length; i += 3) {
    let sum = 0;
    for (let j = 0; j < taps.length; j++) sum += (samples[i + j - 12] ?? 0) * taps[j]!;
    output.writeInt16LE(Math.min(32767, Math.max(-32768, Math.round(sum / gain))), i / 3 * 2);
  }
  return Buffer.concat([monoPcm16Header(output.length, 16000), output]);
}
