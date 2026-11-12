import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const dataDir = path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || '.data');
mkdirSync(path.join(dataDir, 'uploads'), { recursive: true, mode: 0o700 });
let cached: Buffer | undefined;
/**
 * 读取并缓存 32 字节数据密钥。生产环境必须明确配置，不能在密钥缺失时自动换钥。
 * 开发环境可在数据目录生成密钥文件；已有加密数据需要使用原密钥才能恢复。
 */
function key() {
  // 生产密钥只从环境读取；禁止随机换钥，避免已有资料无法解密。
  if (cached) return cached;
  const configured = process.env.DATA_ENCRYPTION_KEY;
  if (configured) {
    if (!/^[a-f\d]{64}$/i.test(configured))
      throw new Error('DATA_ENCRYPTION_KEY 必须为 32 字节十六进制密钥');
    return (cached = Buffer.from(configured, 'hex'));
  }
  if (process.env.NODE_ENV === 'production') throw new Error('请配置 DATA_ENCRYPTION_KEY');
  const file = path.join(dataDir, '.encryption-key');
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (!existsSync(file)) throw e;
    }
  }
  cached = readFileSync(file);
  if (cached.length !== 32) throw new Error('本地加密密钥无效');
  return cached;
}
/**
 * 每次生成独立 IV，以 AES-256-GCM 加密文本或文件。输出同时包含版本、IV、认证标签和密文。
 */
export function seal(data: Buffer | string) {
  // 每次使用独立随机 IV；GCM 同时校验密文完整性。
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  return `v1.${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}
/**
 * 按版本解析加密格式并验证认证标签。内容被改动或密钥不匹配时直接失败，不返回部分明文。
 */
export function unseal(value: string) {
  const [version, iv, tag, body] = value.split('.');
  if (version !== 'v1') throw new Error('加密数据格式无效');
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]);
}
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// 联系方式用带密钥摘要查重，数据库无需保存可检索的明文邮箱。
/**
 * 对邮箱和验证码等低熵标识使用带密钥摘要，避免数据库泄露后按公开邮箱列表直接反查。
 */
export const contactHash = (value: string) =>
  createHmac('sha256', key()).update(value).digest('hex');
