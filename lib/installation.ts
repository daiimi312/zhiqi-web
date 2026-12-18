// 首次部署只创建一个由部署人员指定的账号，不生成默认账号或示例资料。
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, stat, link, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { query, transaction, dataDir } from './store.ts';
import { contactHash, seal } from './crypto.ts';
import { readSiteSetting, writeSiteSetting } from './site-settings.ts';
import { modelSchema } from './model-settings.ts';
import type { ModelForm } from './model-options.ts';

type Installation = { ownerId: string; completedAt: number };

/** 只有空数据库且没有初始化记录时，才开放首次部署页面。 */
export async function installationRequired() {
  // 初始化完成后即永久关闭入口，不依赖用户数量重新打开。
  if (await readSiteSetting<Installation>('installation')) return false;
  const [row] = await query('SELECT COUNT(*) AS total FROM users');
  return Number(row.total) === 0;
}

/** 密钥只在服务器本地读取，不通过公开状态接口或初始化页面下发。 */
export async function installationToken() {
  if (!(await installationRequired())) throw new Error('网站已有账号，不能重新初始化');
  await mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, '.setup-token');
  // 不跟随数据目录中意外出现的符号链接，也不输出格式异常的本地文件内容。
  const readToken = async () => {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if ((await handle.stat()).size !== 43) throw new Error('部署密钥文件无效');
      const value = await handle.readFile('utf8');
      if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('部署密钥文件无效');
      return value;
    } finally {
      await handle.close();
    }
  };
  try {
    return await readToken();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // 先完整写入临时文件，再通过硬链接排他发布，避免并发请求读到半份密钥。
  const temporary = path.join(dataDir, `.setup-token-${randomUUID()}`);
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(randomBytes(32).toString('base64url'));
      // root 维护命令生成文件时沿用数据目录所属账号，避免网站进程无法读取。
      // 对已打开的文件句柄修改归属，不跟随可能被替换的路径或符号链接。
      if (process.getuid?.() === 0) {
        const directory = await stat(dataDir);
        await handle.chown(directory.uid, directory.gid);
      }
    } finally {
      await handle.close();
    }
    try {
      await link(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    // 并发落败的临时文件也立即移除，只保留最终生效的一份部署密钥。
    await unlink(temporary).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  return readToken();
}

/** 通过固定数据库行串行处理初始化，避免并发请求各自创建管理员。 */
async function lockInstallation() {
  const insert = process.env.DATABASE_URL
    ? 'INSERT IGNORE INTO site_settings (id,body) VALUES (?,?)'
    : 'INSERT INTO site_settings (id,body) VALUES (?,?) ON CONFLICT(id) DO NOTHING';
  // 锁记录不保存凭据，只用于取得同一行的事务锁。
  await query(insert, ['installation-lock', 'lock']);
  await query(
    `SELECT id FROM site_settings WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
    ['installation-lock'],
  );
}

/** 调用方先核对部署密钥与密码规则，再把已计算的密码哈希交给这里。 */
export async function createInstallationAccount(
  username: string,
  passwordHash: string,
  model: ModelForm,
) {
  // 即使被维护代码直接调用，也不能写入缺少 Key 的首次部署记录。
  const configuration = modelSchema.parse(model);
  return transaction(async () => {
    await lockInstallation();
    // 必须在锁内再次检查，不能依赖表单打开时的旧状态。
    if (!(await installationRequired())) return null;
    const id = randomUUID();
    // 未绑定邮箱使用独立占位摘要，不占用真实邮箱，也不标记为已验证。
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
      [id, username, contactHash(`unbound:${id}`), seal(''), 0, passwordHash, Date.now()],
    );
    // 管理员和服务配置在同一个事务提交，任一写入失败都不能留下半初始化站点。
    await writeSiteSetting('model', configuration);
    await writeSiteSetting('installation', {
      ownerId: id,
      completedAt: Date.now(),
    });
    return id;
  });
}

/** 管理员身份来自初始化记录，不按用户名、页面参数或前端标志猜测。 */
export async function isSiteAdministrator(userId: string) {
  const installation = await readSiteSetting<Installation>('installation');
  return installation?.ownerId === userId;
}

/** 旧站点升级时，由服务器维护者明确指定已有账号；不自动提升任何用户。 */
export async function assignSiteAdministrator(username: string) {
  return transaction(async () => {
    await lockInstallation();
    const [user] = await query(
      'SELECT id FROM users WHERE LOWER(username)=?' +
        (process.env.DATABASE_URL ? ' FOR UPDATE' : ''),
      [username.trim().toLowerCase()],
    );
    if (!user) throw new Error('账号不存在');
    const [pending] = await query('SELECT user_id FROM account_deletions WHERE user_id=?', [
      String(user.id),
    ]);
    if (pending) throw new Error('待注销账号不能设为管理员');
    const existing = await readSiteSetting<Installation>('installation');
    // 重复指定同一账号可安全重跑，禁止悄悄替换已有管理员。
    if (existing && existing.ownerId !== String(user.id))
      throw new Error('网站已经指定了部署管理员');
    if (!existing)
      await writeSiteSetting('installation', {
        ownerId: String(user.id),
        completedAt: Date.now(),
      });
    return String(user.id);
  });
}
