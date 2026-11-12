import {
  randomBytes,
  randomInt,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { query, transaction } from './store.ts';
import { contactHash, digest, seal } from './crypto.ts';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  EXISTING_PASSWORD_MAX_LENGTH,
} from './password-policy.ts';

const passwordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);
const usernameSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_]{3,40}$/)
  .transform((value) => value.toLowerCase());
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derive = (password: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) => {
    scryptCallback(password, salt, 64, scryptOptions, (error, derived) =>
      error ? reject(error) : resolve(derived),
    );
  });
const dummyHash = `scrypt-v1:${'0'.repeat(32)}:${'0'.repeat(128)}`;
export class AuthError extends Error {
  status: number;
  constructor(message = '请先登录', status = 401) {
    super(message);
    this.status = status;
  }
}
export const normalizeEmail = (value: string) => {
  const text = value.trim().toLowerCase();
  if (z.email().safeParse(text).success && text.length <= 254) return text;
  throw new AuthError('请输入有效邮箱', 400);
};
/**
 * 用随机盐和 scrypt 计算密码哈希。相同密码每次得到不同结果，存储值中包含算法版本与盐。
 */
export async function hashPassword(password: string) {
  // 密码只保存带随机盐的 scrypt 哈希，不保存可解密的密码密文。
  passwordSchema.parse(password);
  const salt = randomBytes(16).toString('hex');
  const derived = await derive(password, salt);
  return `scrypt-v1:${salt}:${derived.toString('hex')}`;
}
/**
 * 先检查哈希格式再派生密码，并用常量时间比较，避免按匹配前缀暴露差异。
 */
export async function verifyPassword(password: string, stored: string) {
  const [version, salt, hash] = stored.split(':');
  if (
    version !== 'scrypt-v1' ||
    !/^[a-f\d]{32}$/.test(salt || '') ||
    !/^[a-f\d]{128}$/.test(hash || '')
  )
    return false;
  const actual = await derive(password, salt);
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}
function cookieToken(request: Request) {
  return request.headers
    .get('cookie')
    ?.split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith('zhiqi_session='))
    ?.slice(14);
}
/**
 * 从 HttpOnly Cookie 取得令牌，只查询其摘要和有效期。
 * 不接收客户端用户 ID；过期、无效或已注销的会话均返回 null。
 */
export async function currentUser(request: Request) {
  const token = cookieToken(request);
  if (!token || !/^[a-f\d]{64}$/.test(token)) return null;
  const [user] = await query(
    'SELECT users.id, users.username, users.contact_verified FROM sessions JOIN users ON sessions.user_id=users.id WHERE sessions.token=? AND sessions.expires>?',
    [digest(token), Date.now()],
  );
  return user
    ? {
        id: String(user.id),
        username: String(user.username),
        contactVerified: Boolean(user.contact_verified),
      }
    : null;
}
/**
 * 创建七天会话，浏览器保存随机令牌，数据库仅保存摘要。
 * 反向代理声明 HTTPS 时增加 Secure，SameSite=Strict 用于限制跨站携带 Cookie。
 */
async function session(userId: string, request: Request) {
  // 浏览器持有随机令牌，数据库仅保存摘要；令牌失效后无法继续访问资料。
  const token = randomBytes(32).toString('hex');
  await query('DELETE FROM sessions WHERE expires<=?', [Date.now()]);
  await query('INSERT INTO sessions (token,user_id,expires) VALUES (?,?,?)', [
    digest(token),
    userId,
    Date.now() + 604800000,
  ]);
  const secure =
    new URL(request.url).protocol === 'https:' ||
    request.headers.get('x-forwarded-proto') === 'https';
  return `zhiqi_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`;
}
/**
 * 按操作和联系方式等维度计数，过期后重新建立窗口。
 * 使用原子递增避免并发请求绕过次数上限；传入标识先做摘要再入库。
 */
export async function rateLimit(id: string, max: number, period: number) {
  const key = digest(id);
  await query('DELETE FROM rate_limits WHERE id=? AND expires<=?', [key, Date.now()]);
  const sql = process.env.DATABASE_URL
    ? 'INSERT INTO rate_limits (id,count,expires) VALUES (?,1,?) ON DUPLICATE KEY UPDATE count=count+1'
    : 'INSERT INTO rate_limits (id,count,expires) VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1';
  await query(sql, [key, Date.now() + period]);
  const [row] = await query('SELECT count FROM rate_limits WHERE id=?', [key]);
  if (Number(row.count) > max) throw new AuthError('尝试次数较多，请稍后重试', 429);
}
export const deliveryConfigured = () => ({
  email: Boolean(process.env.SMTP_URL && process.env.MAIL_FROM),
});
export const unverifiedRegistration = () => process.env.ALLOW_UNVERIFIED_REGISTRATION === '1';
/**
 * 通过服务端 SMTP 配置发送账号验证码。授权码只在服务器使用，不进入接口响应或浏览器。
 */
async function deliver(contact: string, text: string) {
  const transport = nodemailer.createTransport(process.env.SMTP_URL!, {
    from: process.env.MAIL_FROM,
  });
  await transport.sendMail({ to: contact, subject: '知期账号验证', text });
}
/**
 * 创建没有初始事项的新账号，联系方式加密保存，唯一性通过摘要判断。
 * 用户名和联系方式冲突统一转换为可展示的注册错误。
 */
async function createUser(username: string, contact: string, password: string, verified: boolean) {
  const id = randomUUID();
  try {
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password) VALUES (?,?,?,?,?,?)',
      [id, username, contactHash(contact), seal(contact), verified ? 1 : 0, password],
    );
  } catch (error) {
    if (/UNIQUE|Duplicate entry/.test(String(error)))
      throw new AuthError('用户名或联系方式已被注册', 409);
    throw error;
  }
  return { id, username };
}
/**
 * 处理注册、登录、修改密码和邮箱找回。
 * 验证码必须匹配邮箱、用途和有效期，在事务中消费后不可重放；找回密码会注销已有会话。
 * 临时免验证注册只有显式启用且没有发信配置时可用，正式部署不启用此开关。
 */
export async function handleAuth(request: Request, action: string) {
  const reply = (body: unknown, cookie?: string) =>
    Response.json(body, {
      headers: { 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) },
    });
  if (action === 'logout') {
    const token = cookieToken(request);
    if (token) await query('DELETE FROM sessions WHERE token=?', [digest(token)]);
    return reply({ ok: true }, 'zhiqi_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  }
  if (
    ![
      'login',
      'code',
      'register',
      'reset-password',
      'recover-username',
      'change-password',
    ].includes(action)
  )
    throw new AuthError('接口不存在', 404);
  const ip = request.headers.get('x-real-ip') || 'local';
  await rateLimit(`auth:${ip}`, 40, 300000);
  const body = await request.json();
  if (action === 'login') {
    const { identifier, password } = z
      .object({
        identifier: z.string().trim().min(1).max(254),
        password: z.string().min(PASSWORD_MIN_LENGTH).max(EXISTING_PASSWORD_MAX_LENGTH),
      })
      .parse(body);
    await rateLimit(`login:${identifier.toLowerCase()}`, 10, 300000);
    // 只有邮箱参与联系方式摘要匹配，其余输入仅作为用户名查询。
    let contact = '';
    try {
      contact = normalizeEmail(identifier);
    } catch {
      /* 用户名登录。 */
    }
    const result = await transaction(async () => {
      const [user] = await query(
        `SELECT * FROM users WHERE username=? OR contact_hash=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
        [identifier.toLowerCase(), contactHash(contact)],
      );
      const valid = await verifyPassword(password, user ? String(user.password) : dummyHash);
      if (!user || !valid) throw new AuthError('账号或密码不正确');
      return { username: user.username, cookie: await session(String(user.id), request) };
    });
    return reply({ username: result.username }, result.cookie);
  }
  if (action === 'change-password') {
    const user = await currentUser(request);
    if (!user) throw new AuthError();
    const input = z
      .object({
        currentPassword: z.string().min(PASSWORD_MIN_LENGTH).max(EXISTING_PASSWORD_MAX_LENGTH),
        password: passwordSchema,
      })
      .parse(body);
    const hashed = await hashPassword(input.password);
    const cookie = await transaction(async () => {
      const [stored] = await query(
        `SELECT password FROM users WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
        [user.id],
      );
      if (!(await verifyPassword(input.currentPassword, String(stored.password))))
        throw new AuthError('原密码不正确', 400);
      await query('UPDATE users SET password=? WHERE id=?', [hashed, user.id]);
      await query('DELETE FROM sessions WHERE user_id=?', [user.id]);
      return session(user.id, request);
    });
    return reply({ message: '密码已更新，其他设备已退出登录' }, cookie);
  }
  if (action === 'code') {
    const input = z
      .object({ contact: z.string().max(254), purpose: z.enum(['register', 'recover']) })
      .parse(body);
    const contact = normalizeEmail(input.contact);
    if (!deliveryConfigured().email)
      throw new AuthError('邮箱验证码服务尚未开通，请联系管理员', 503);
    await rateLimit(`send:${contact}`, 1, 60000);
    await query('DELETE FROM challenges WHERE expires<=?', [Date.now()]);
    const id = randomUUID();
    const code = String(randomInt(100000, 1000000));
    const [user] = await query('SELECT id FROM users WHERE contact_hash=?', [contactHash(contact)]);
    if (input.purpose === 'register' || user) {
      await query(
        'INSERT INTO challenges (id,contact_hash,purpose,code_hash,expires) VALUES (?,?,?,?,?)',
        [
          id,
          contactHash(contact),
          input.purpose,
          contactHash(`${id}:${code}`),
          Date.now() + 600000,
        ],
      );
      try {
        await deliver(contact, `你的知期验证码为 ${code}，10 分钟内有效。请勿向他人透露。`);
      } catch {
        await query('DELETE FROM challenges WHERE id=?', [id]);
        throw new AuthError('验证码发送失败，请稍后重试', 502);
      }
    }
    return reply({ challengeId: id, message: '如该邮箱可用于此操作，验证码将发送至邮箱。' });
  }
  const input = z
    .object({
      challengeId: z.uuid().optional(),
      contact: z.string().max(254),
      code: z
        .string()
        .regex(/^\d{6}$/)
        .optional(),
      username: z.string().optional(),
      password: passwordSchema.optional(),
    })
    .parse(body);
  const contact = normalizeEmail(input.contact);
  const hashed =
    action !== 'recover-username' ? await hashPassword(passwordSchema.parse(input.password)) : '';
  const username = action === 'register' ? usernameSchema.parse(input.username) : '';
  if (action === 'register' && !deliveryConfigured().email && unverifiedRegistration()) {
    // 邮件暂未开通时允许基础注册，但不把联系方式标为已验证；找回流程仍必须验证。
    const user = await createUser(username, contact, hashed, false);
    return reply({ username: user.username }, await session(user.id, request));
  }
  if (!input.challengeId || !input.code) throw new AuthError('请先获取并填写验证码', 400);
  await rateLimit(`verify:${input.challengeId}`, 5, 600000);
  const purpose = action === 'register' ? 'register' : 'recover';
  const result = await transaction(async () => {
    // 锁定验证码并在同一事务中消费，防止并发请求重复使用同一验证码。
    const [challenge] = await query(
      `SELECT * FROM challenges WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [input.challengeId!],
    );
    if (
      !challenge ||
      String(challenge.contact_hash) !== contactHash(contact) ||
      challenge.purpose !== purpose ||
      Number(challenge.expires) <= Date.now() ||
      !timingSafeEqual(
        Buffer.from(String(challenge.code_hash)),
        Buffer.from(contactHash(`${input.challengeId}:${input.code}`)),
      )
    )
      throw new AuthError('验证码不正确或已过期', 400);
    await query('DELETE FROM challenges WHERE id=?', [input.challengeId!]);
    if (action === 'register') return createUser(username, contact, hashed, true);
    const [user] = await query(
      `SELECT id,username FROM users WHERE contact_hash=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [contactHash(contact)],
    );
    if (!user) throw new AuthError('验证码不正确或已过期', 400);
    await query('UPDATE users SET contact_verified=1 WHERE id=?', [String(user.id)]);
    if (action === 'reset-password') {
      await query('UPDATE users SET password=? WHERE id=?', [hashed, String(user.id)]);
      await query('DELETE FROM sessions WHERE user_id=?', [String(user.id)]);
    }
    return { id: String(user.id), username: String(user.username) };
  });
  return reply(
    {
      username: result.username,
      message: action === 'recover-username' ? `你的用户名是：${result.username}` : '操作成功',
    },
    action === 'register' ? await session(result.id, request) : undefined,
  );
}
