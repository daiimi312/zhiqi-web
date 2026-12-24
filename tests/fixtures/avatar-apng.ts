import { crc32 } from 'node:zlib';
import sharp from 'sharp';

function chunk(type: string, bytes: Buffer) {
  const name = Buffer.from(type);
  const size = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  checksum.writeUInt32BE(crc32(bytes, crc32(name)));
  return Buffer.concat([size, name, bytes, checksum]);
}

export async function avatarApng() {
  const canvas = await sharp({
    create: { width: 100, height: 60, channels: 3, background: '#d21e19' },
  })
    .png()
    .toBuffer();
  const image = async (background: string) =>
    sharp({ create: { width: 40, height: 30, channels: 3, background } })
      .png()
      .toBuffer();
  function frames(png: Buffer, sequence: number) {
    const control = Buffer.alloc(26);
    [sequence, 40, 30, 30, 15].forEach((value, i) => control.writeUInt32BE(value, 4 * i));
    control.writeUInt16BE(1, 20);
    control.writeUInt16BE(10, 22);
    const result = [chunk('fcTL', control)];
    for (let offset = 8; offset + 12 <= png.length;) {
      const length = png.readUInt32BE(offset);
      if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
        const index = Buffer.alloc(4);
        index.writeUInt32BE(++sequence);
        result.push(
          chunk('fdAT', Buffer.concat([index, png.subarray(offset + 8, offset + 8 + length)])),
        );
      }
      offset += length + 12;
    }
    return { chunks: result, next: sequence + 1 };
  }
  const animation = Buffer.alloc(8);
  animation.writeUInt32BE(2);
  const first = frames(await image('#14af32'), 0);
  const second = frames(await image('#193cd7'), first.next);
  const headerEnd = 33;
  return Buffer.concat([
    canvas.subarray(0, headerEnd),
    chunk('acTL', animation),
    canvas.subarray(headerEnd, -12),
    ...first.chunks,
    ...second.chunks,
    canvas.subarray(-12),
  ]);
}
