import { crc32 } from 'node:zlib';
import sharp, { type Metadata } from 'sharp';

const frameProperties = new Set(['PLTE', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP']);

function writeChunk(target: Buffer, offset: number, type: string, data: Buffer) {
  target.writeUInt32BE(data.length, offset);
  target.write(type, offset + 4, 4, 'ascii');
  data.copy(target, offset + 8);
  const end = offset + 8 + data.length;
  target.writeUInt32BE(crc32(target.subarray(offset + 4, end)), end);
  return end + 4;
}

// libpng reads IDAT. If an APNG has a separate poster in IDAT, remap only the
// first animation frame's fdAT chunks to a standalone PNG for Sharp to decode.
export async function firstApngFrame(bytes: Buffer, metadata: Metadata, pixelLimit: number) {
  const properties = new Map<string, Buffer>();
  let animated = false;
  let poster = false;
  let frame: { width: number; height: number; x: number; y: number } | undefined;
  let result: Buffer | undefined;
  let written = 0;
  let sequence = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + length;
    const start = offset;
    if (end + 4 > bytes.length) break;
    const data = bytes.subarray(offset + 8, end);
    offset = end + 4;
    if (type === 'acTL') animated = true;
    if (type === 'IDAT') {
      if (!animated) return null;
      poster = true;
    }
    if (!poster && frameProperties.has(type)) properties.set(type, data);
    if (type === 'fcTL') {
      if (!poster) return null; // The default image is also frame zero.
      if (frame) break;
      if (
        length !== 26 ||
        crc32(bytes.subarray(start + 4, end)) !== bytes.readUInt32BE(end) ||
        data.readUInt32BE(0) !== sequence++
      )
        throw new Error('invalid frame header');
      frame = {
        width: data.readUInt32BE(4),
        height: data.readUInt32BE(8),
        x: data.readUInt32BE(12),
        y: data.readUInt32BE(16),
      };
      if (
        !frame.width ||
        !frame.height ||
        frame.x + frame.width > metadata.width ||
        frame.y + frame.height > metadata.height
      )
        throw new Error('invalid frame bounds');
    }
    if (type === 'fdAT' && frame) {
      if (
        length < 4 ||
        crc32(bytes.subarray(start + 4, end)) !== bytes.readUInt32BE(end) ||
        data.readUInt32BE(0) !== sequence++
      )
        throw new Error('invalid frame data');
      if (!result) {
        result = Buffer.allocUnsafe(bytes.length);
        bytes.copy(result, 0, 0, 8);
        const header = Buffer.from(bytes.subarray(16, 29));
        header.writeUInt32BE(frame.width, 0);
        header.writeUInt32BE(frame.height, 4);
        written = writeChunk(result, 8, 'IHDR', header);
        for (const [name, chunk] of properties) written = writeChunk(result, written, name, chunk);
      }
      written = writeChunk(result, written, 'IDAT', data.subarray(4));
    }
    if (type === 'IEND') break;
  }
  if (!animated || !poster) return null;
  if (!frame || !result) throw new Error('missing first frame');
  written = writeChunk(result, written, 'IEND', Buffer.alloc(0));
  const input = sharp(result.subarray(0, written), { limitInputPixels: pixelLimit });
  const right = metadata.width - frame.x - frame.width;
  const bottom = metadata.height - frame.y - frame.height;
  if (frame.x || frame.y || right || bottom) {
    input.ensureAlpha().extend({
      top: frame.y,
      bottom,
      left: frame.x,
      right,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    });
  }
  if (metadata.orientation) input.withMetadata({ orientation: metadata.orientation });
  return input.png().timeout({ seconds: 10 }).toBuffer();
}
