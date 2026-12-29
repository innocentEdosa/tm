/**
 * Duration of an MP3 file in seconds, read from its frame headers (no decoder, no ffmpeg). Needed
 * because fal's text-to-speech models return only a URL, yet every video model has a hard limit on
 * audio length and bills per second of audio — so we must know the length before choosing what to
 * submit. Walks every frame so VBR files are measured correctly too.
 */
const BITRATES: Record<string, number[]> = {
  // [version][layer] → kbps by index; version 1 = MPEG1, 2 = MPEG2/2.5
  "1-1": [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  "1-2": [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  "1-3": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2-1": [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  "2-2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  "2-3": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export function mp3DurationSeconds(buffer: Buffer): number | null {
  let offset = 0;
  // Skip an ID3v2 tag if present.
  if (buffer.length > 10 && buffer.toString("latin1", 0, 3) === "ID3") {
    const size = ((buffer[6] & 0x7f) << 21) | ((buffer[7] & 0x7f) << 14) | ((buffer[8] & 0x7f) << 7) | (buffer[9] & 0x7f);
    offset = 10 + size;
  }
  let seconds = 0;
  let frames = 0;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xe0) !== 0xe0) {
      offset++; // resync
      continue;
    }
    const versionBits = (buffer[offset + 1] >> 3) & 0x03; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layerBits = (buffer[offset + 1] >> 1) & 0x03; // 1 = layer III, 2 = II, 3 = I
    const bitrateIndex = (buffer[offset + 2] >> 4) & 0x0f;
    const sampleIndex = (buffer[offset + 2] >> 2) & 0x03;
    const padding = (buffer[offset + 2] >> 1) & 0x01;
    if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) {
      offset++;
      continue;
    }
    const layer = 4 - layerBits; // 1..3
    const bitrate = BITRATES[`${versionBits === 3 ? 1 : 2}-${layer}`]?.[bitrateIndex];
    const sampleRate = SAMPLE_RATES[versionBits]?.[sampleIndex];
    if (!bitrate || !sampleRate) {
      offset++;
      continue;
    }
    const samplesPerFrame = layer === 1 ? 384 : layer === 3 && versionBits !== 3 ? 576 : 1152;
    const frameLength = layer === 1 ? Math.floor(((12 * bitrate * 1000) / sampleRate + padding) * 4) : Math.floor((samplesPerFrame / 8) * (bitrate * 1000) / sampleRate + padding);
    if (frameLength < 4) {
      offset++;
      continue;
    }
    seconds += samplesPerFrame / sampleRate;
    frames++;
    offset += frameLength;
  }
  return frames > 0 ? seconds : null;
}
