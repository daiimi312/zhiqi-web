// 站点配置由服务端读写，不能将整个配置对象返回给浏览器。
import { query } from './store.ts';
// 授权码和令牌同其他敏感资料一样加密落库。
import { seal, unseal } from './crypto.ts';

/** 读取固定名称的配置；权限由调用方在进入配置接口前校验。 */
export async function readSiteSetting<T>(
  id: 'installation' | 'mail' | 'model',
): Promise<T | undefined> {
  // 配置名称由服务端固定，不接收页面任意指定的记录名。
  const [row] = await query('SELECT body FROM site_settings WHERE id=?', [id]);
  // 没有站点级配置时允许调用方继续使用原有环境配置。
  return row ? (JSON.parse(unseal(String(row.body)).toString()) as T) : undefined;
}

/** 使用参数绑定和数据库原子写入更新一份加密配置。 */
export async function writeSiteSetting(id: 'installation' | 'mail' | 'model', value: unknown) {
  // 数据库只保存密文，日志和响应不包含明文授权信息。
  const body = seal(JSON.stringify(value));
  const sql = process.env.DATABASE_URL
    ? 'INSERT INTO site_settings (id,body) VALUES (?,?) ON DUPLICATE KEY UPDATE body=VALUES(body)'
    : 'INSERT INTO site_settings (id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body';
  await query(sql, [id, body]);
}

// 只允许这些服务端发信字段进入站点配置，其他环境值保持原有来源。
export const mailEnvironmentKeys = [
  'SMTP_PROVIDER',
  'SMTP_URL',
  'MAIL_FROM',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_AUTH_TYPE',
  'SMTP_OAUTH2_ACCESS_TOKEN',
  'SMTP_OAUTH2_CLIENT_ID',
  'SMTP_OAUTH2_CLIENT_SECRET',
  'SMTP_OAUTH2_REFRESH_TOKEN',
  'SMTP_OAUTH2_TOKEN_URL',
] as const;

/** 已保存的网页配置优先；未保存时兼容服务器原有的 .env.local。 */
export async function mailEnvironment(): Promise<Record<string, string | undefined>> {
  const saved = await readSiteSetting<Record<string, string>>('mail');
  if (!saved) return process.env;
  // 清除旧发信字段后再加入新配置，防止切换服务时误用旧授权码或连接串。
  const environment = { ...process.env };
  for (const key of mailEnvironmentKeys) delete environment[key];
  for (const key of mailEnvironmentKeys)
    if (saved[key] !== undefined) environment[key] = saved[key];
  return environment;
}
