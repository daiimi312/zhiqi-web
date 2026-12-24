import sharp from 'sharp';
import { readBoundedForm } from './api-errors.ts';
import { AccountError } from './account-identity.ts';
import { firstApngFrame } from './avatar-apng.ts';

const avatarEdge = 512;
// Bound the raw-image fallback independently of other uploads and the ingress configuration.
const maxMultipartBytes = 32 * 1024 * 1024;
const maxDecodePixels = 128 * 1024 * 1024;
const maxConcurrentImages = 2;
const rasterFormats = new Set([
  'jpeg',
  'png',
  'webp',
  'gif',
  'heif',
  'tiff',
  'jp2',
  'jxl',
  'ppm',
  'fits',
  'rad',
]);
const invalidForm = () => new AccountError('请选择单个头像文件', 400, 'INVALID_INPUT');
const transportLimit = () =>
  new AccountError('原图超过本次请求的传输容量，请尝试发送压缩副本', 413, 'AVATAR_TRANSPORT_LIMIT');
const unsupported = () =>
  new AccountError(
    '无法读取这张图片，请选择设备或服务器能够解码的照片',
    415,
    'AVATAR_UNSUPPORTED_FORMAT',
  );
const invalidImage = () =>
  new AccountError('图片无法完整解码，请重试或选择另一张照片', 422, 'AVATAR_INVALID_IMAGE');
const decodeLimit = () =>
  new AccountError('原图解码所需资源过多，请尝试发送压缩副本', 422, 'AVATAR_DECODE_LIMIT');

async function squareAvatar(bytes: Buffer) {
  const options = { page: 0, pages: 1, limitInputPixels: maxDecodePixels };
  const image = sharp(bytes, options);
  const metadata = await image.metadata().catch(() => {
    throw unsupported();
  });
  if (!rasterFormats.has(metadata.format)) throw unsupported();
  const { width, height } = metadata.autoOrient;
  const edge = Math.min(width, height);
  if (width * height > maxDecodePixels) throw decodeLimit();
  if (!edge) throw invalidImage();

  const firstFrame =
    metadata.format === 'png'
      ? await firstApngFrame(bytes, metadata, maxDecodePixels).catch(() => {
          throw invalidImage();
        })
      : null;
  // Extract before resizing so even extreme panoramas never expand into huge intermediates.
  return (firstFrame ? sharp(firstFrame, options) : image)
    .autoOrient()
    .extract({
      left: Math.floor((width - edge) / 2),
      top: Math.floor((height - edge) / 2),
      width: edge,
      height: edge,
    })
    .resize(avatarEdge, avatarEdge)
    .webp({ quality: 86 })
    .timeout({ seconds: 10 })
    .toBuffer({ resolveWithObject: true })
    .catch(() => {
      throw invalidImage();
    });
}

let processing = 0;
export async function avatarImage(request: Request) {
  if (processing >= maxConcurrentImages)
    throw new AccountError('头像处理繁忙，请稍后重试', 503, 'AVATAR_BUSY');
  processing++;
  const run = async () => {
    const form = await readBoundedForm(request, maxMultipartBytes, transportLimit, invalidForm, {
      deadlineMs: 40_000,
      timedOut: () =>
        new AccountError('头像上传超时，请检查网络后重试', 408, 'AVATAR_UPLOAD_TIMEOUT'),
    });
    const file = form.get('file');
    if (Array.from(form.keys()).length !== 1 || !(file instanceof File) || !file.size)
      throw invalidForm();
    return squareAvatar(Buffer.from(await file.arrayBuffer()));
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      // Hold the slot until native work returns, even if the request has already timed out.
      run().finally(() => processing--),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(decodeLimit()), 55_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
