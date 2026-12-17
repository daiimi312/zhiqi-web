import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StoredDataError } from './api-errors.ts';

// 把配置的数据目录转成绝对路径，未配置时使用项目下的 .data。
export const dataDir = path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || '.data');
// 创建上传目录，仅允许目录所有者访问新建目录。
mkdirSync(path.join(dataDir, 'uploads'), { recursive: true, mode: 0o700 });
// 在进程内复用已经读取的密钥，避免每次加解密重复读取文件。
let cached: Buffer | undefined;
/**
 * 读取并缓存 32 字节数据密钥。生产环境必须明确配置，不能在密钥缺失时自动换钥。
 * 开发环境可在数据目录生成密钥文件；已有加密数据需要使用原密钥才能恢复。
 */
function key() {
  // 生产密钥只从环境读取；禁止随机换钥，避免已有资料无法解密。
  // 本进程已经载入密钥时直接复用，不能为每次请求重新生成密钥。
  if (cached) return cached;
  // 优先读取服务器环境中的固定数据密钥。
  const configured = process.env.DATA_ENCRYPTION_KEY;
  if (configured) {
    // 64 个十六进制字符正好对应 AES-256 所需的 32 字节密钥。
    if (!/^[a-f\d]{64}$/i.test(configured))
      throw new Error('DATA_ENCRYPTION_KEY 必须为 32 字节十六进制密钥');
    // 验证通过后转换成字节并缓存。
    return (cached = Buffer.from(configured, 'hex'));
  }
  // 正式环境缺少密钥时停止处理，不能生成新钥匙导致旧资料无法解密。
  if (process.env.NODE_ENV === 'production') throw new Error('请配置 DATA_ENCRYPTION_KEY');
  // 开发环境把固定密钥放在自身的数据目录中。
  const file = path.join(dataDir, '.encryption-key');
  if (!existsSync(file)) {
    try {
      // 仅当文件不存在时生成密钥，独占创建可以避免并发覆盖。
      writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      // 其他进程已经创建密钥时继续读取，真正的写入失败仍需上抛。
      if (!existsSync(file)) throw e;
    }
  }
  // 读取已有本地密钥，已有加密资料必须继续使用它。
  cached = readFileSync(file);
  // 本地文件必须恰好包含 32 字节，否则拒绝加解密。
  if (cached.length !== 32) throw new Error('本地加密密钥无效');
  // 返回验证过的密钥字节。
  return cached;
}
/**
 * 每次生成独立 IV，以 AES-256-GCM 加密文本或文件。输出同时包含版本、IV、认证标签和密文。
 */
export function seal(data: Buffer | string) {
  // 每次使用独立随机 IV；GCM 同时校验密文完整性。
  const iv = randomBytes(12);
  // 使用固定数据密钥和本次随机 IV 建立 GCM 加密器。
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  // 组合加密输出，final 完成加密并生成认证标签。
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  // 输出版本、IV、认证标签和密文，全部按约定格式保存。
  return `v1.${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}
/**
 * 按版本解析加密格式并验证认证标签。内容被改动或密钥不匹配时直接失败，不返回部分明文。
 */
export function unseal(value: string) {
  // 按存储格式拆出解密所需的四部分。
  const [version, iv, tag, body] = value.split('.');
  // 未知格式不能继续按当前算法解密。
  if (version !== 'v1') throw new Error('加密数据格式无效');
  // 使用原密钥和保存的 IV 建立解密器。
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  // 载入原认证标签，final 时检查密文是否被篡改。
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  // 完整性验证成功后才返回完整明文，验证失败会直接抛错。
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]);
}
export function decodeStored<T>(value: unknown): T {
  try {
    return JSON.parse(unseal(String(value)).toString()) as T;
  } catch (error) {
    throw new StoredDataError('已保存的数据无法读取', { cause: error });
  }
}
// 高随机度会话令牌使用 SHA-256 摘要保存，数据库无需持有原令牌。
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// 联系方式用带密钥摘要查重，数据库无需保存可检索的明文邮箱。
/**
 * 对邮箱和验证码等低熵标识使用带密钥摘要，避免数据库泄露后按公开邮箱列表直接反查。
 */
export const contactHash = (value: string) =>
  createHmac('sha256', key()).update(value).digest('hex');

export const normalizeTeacherRealName = (value: string) =>
  value.trim().replace(/\s+/gu, ' ').toLowerCase();

export const teacherRealNameHash = (name: string) =>
  contactHash(`teacher-real-name:${normalizeTeacherRealName(name)}`);
