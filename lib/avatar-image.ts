import sharp from 'sharp';
import { readBoundedForm } from './api-errors.ts';
import { AccountError } from './account-identity.ts';

const maxBytes = 5 * 1024 * 1024;
const maxEdge = 4096;
const formats = new Map([
  ['image/jpeg', 'jpeg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalidForm = () => new AccountError('请选择单个头像文件', 400, 'INVALID_INPUT');
const tooLarge = () => new AccountError('头像文件不能超过 5 MB', 413, 'AVATAR_TOO_LARGE');
const unsupported = () =>
  new AccountError('头像仅支持与文件类型一致的 JPEG、PNG、WebP', 415, 'AVATAR_UNSUPPORTED_FORMAT');
const invalidImage = () =>
  new AccountError('头像须为 64 至 4096 像素的完整静态图片', 422, 'AVATAR_INVALID_IMAGE');

function detectedFormat(bytes: Buffer) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg';
  if (bytes.subarray(0, 8).equals(pngSignature)) return 'png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'webp';
  return null;
}

function checkJpeg(bytes: Buffer) {
  let offset = 2;
  while (offset < bytes.length) {
    offset = bytes.indexOf(255, offset);
    if (offset < 0) break;
    do offset++;
    while (bytes[offset] === 255);
    const marker = bytes[offset++];
    if (marker === 217 && offset === bytes.length) return;
    if (marker === 0 || (marker >= 208 && marker <= 215)) continue;
    if (marker === 216 || marker === 217 || offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2) break;
    if (marker === 226 && bytes.toString('ascii', offset + 2, offset + 6) === 'MPF\0') break;
    offset += length;
  }
  throw invalidImage();
}

function checkContainer(bytes: Buffer, format: string) {
  if (format === 'jpeg') return checkJpeg(bytes);
  const png = format === 'png';
  if (!png && (bytes.length < 12 || bytes.readUInt32LE(4) + 8 !== bytes.length))
    throw invalidImage();
  for (let offset = png ? 8 : 12; offset + (png ? 12 : 8) <= bytes.length;) {
    const size = png ? bytes.readUInt32BE(offset) : bytes.readUInt32LE(offset + 4);
    const type = bytes.toString('ascii', offset + (png ? 4 : 0), offset + (png ? 8 : 4));
    const next = offset + (png ? size + 12 : size + 8 + (size % 2));
    if (next > bytes.length || ['acTL', 'fcTL', 'fdAT', 'ANIM', 'ANMF'].includes(type))
      throw invalidImage();
    if (!png && type === 'VP8X' && (bytes[offset + 8] & 2) !== 0) throw invalidImage();
    if (png && type === 'IEND' && size === 0 && next === bytes.length) return;
    if (!png && next === bytes.length) return;
    offset = next;
  }
  throw invalidImage();
}

let decoding = 0;
export async function avatarImage(request: Request) {
  if (decoding >= 4) throw new AccountError('头像处理繁忙，请稍后重试', 503, 'AVATAR_BUSY');
  decoding++;
  try {
    const form = await readBoundedForm(request, maxBytes + 64 * 1024, tooLarge, invalidForm, {
      deadlineMs: 30_000,
    });
    const fields = [...form.entries()];
    const file = form.get('file');
    if (fields.length !== 1 || !(file instanceof File) || !file.size) throw invalidForm();
    if (file.size > maxBytes) throw tooLarge();
    const bytes = Buffer.from(await file.arrayBuffer());
    const format = detectedFormat(bytes);
    if (!format || format !== formats.get(file.type)) throw unsupported();
    checkContainer(bytes, format);
    try {
      const image = sharp(bytes, { failOn: 'warning', limitInputPixels: maxEdge ** 2 });
      const metadata = await image.metadata();
      if (
        metadata.format !== format ||
        (metadata.pages ?? 1) !== 1 ||
        [metadata.width, metadata.height].some((edge) => edge < 64 || edge > maxEdge)
      )
        throw invalidImage();
      return await image
        .autoOrient()
        .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true, fastShrinkOnLoad: false })
        .webp({ quality: 85 })
        .timeout({ seconds: 8 })
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw invalidImage();
    }
  } finally {
    decoding--;
  }
}
