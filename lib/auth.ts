// 使用系统提供的随机数、密码派生和常量时间比较，不自行实现密码算法。
import {
  randomBytes,
  randomInt,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual,
} from 'node:crypto';
// 发件服务由独立模块配置，账号流程不区分邮箱服务商。
import { mailConfigured, sendVerificationEmail } from './mail.ts';
// 首次部署使用服务器密钥，与普通邮箱注册完全分开。
import {
  installationRequired,
  installationToken,
  createInstallationAccount,
} from './installation.ts';
// 在处理请求前校验字段类型、长度和格式。
import { z } from 'zod';
import { modelSchema, verifyModel } from './model-settings.ts';
// 统一使用项目的参数化查询和事务接口访问数据库。
import { query, transaction } from './store.ts';
// 联系方式使用摘要查询、密文保存，会话令牌只保存摘要。
import {
  contactHash,
  digest,
  normalizeTeacherRealName,
  seal,
  teacherRealNameHash,
} from './crypto.ts';
import {
  expirePendingTeachers,
  lockAccountEmail,
  requireSchoolEmail,
  saveTeacherApplication,
  teacherApplicationInput,
  TeacherAuthError,
} from './teacher-auth.ts';
import { readJson } from './api-errors.ts';
import { studentNameHash, memberName } from './account-schema.ts';
import { readSiteSetting } from './site-settings.ts';
import { deletionView } from './account-deletion.ts';
import {
  AccountError,
  accountChange,
  latestIdentity,
  registrationDepartment,
  registrationIdentity,
  requireAccountActive,
  storeIdentity,
  studentRegistrationFields,
  teacherOrganization,
  teacherRegistrationFields,
} from './account-identity.ts';
// 与前端共用密码长度，避免页面允许提交而接口拒绝。
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  EXISTING_PASSWORD_MAX_LENGTH,
} from './password-policy.ts';

// 新密码必须是 1—20 位字符串，不裁剪空格，也不改变用户输入的大小写。
const passwordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);
// 用户名先去除首尾空白，再限制字符范围，最后统一转成小写。
const usernameSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_]{3,40}$/)
  .transform((value) => value.toLowerCase());
// 固定 scrypt 参数，计算需要的内存上限为 64 MiB。
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
// 将回调形式的 scrypt 包装成 Promise，供注册和密码校验等待结果。
const derive = (password: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) => {
    // 使用输入密码和随机盐派生 64 字节结果，失败时把错误交给调用方处理。
    scryptCallback(password, salt, 64, scryptOptions, (error, derived) =>
      error ? reject(error) : resolve(derived),
    );
  });
// 账号不存在时仍执行一次密码派生，减少通过响应耗时判断账号是否存在的机会。
const dummyHash = `scrypt-v1:${'0'.repeat(32)}:${'0'.repeat(128)}`;
// 认证错误携带可展示的中文提示和 HTTP 状态码，由接口入口统一返回。
export class AuthError extends Error {
  // 保存接口响应应使用的状态码。
  status: number;
  constructor(message = '请先登录', status = 401) {
    // 将提示传给 Error，调用方可以通过 error.message 读取。
    super(message);
    // 默认使用 401，参数错误和频率限制等场景可传入其他状态码。
    this.status = status;
  }
}
// 注册、登录和找回流程都使用同一种邮箱格式，保证查询和验证码绑定一致。
export const normalizeEmail = (value: string) => {
  // 邮箱去除首尾空白并转为小写，密码不会经过这里。
  const text = value.trim().toLowerCase();
  // 只接收格式有效且长度不超过 254 位的邮箱。
  if (z.email().safeParse(text).success && text.length <= 254) return text;
  // 无效输入按参数错误处理，不继续查询账号或发送邮件。
  throw new AuthError('请输入有效邮箱', 400);
};
/**
 * 用随机盐和 scrypt 计算密码哈希。相同密码每次得到不同结果，存储值中包含算法版本与盐。
 */
export async function hashPassword(password: string) {
  // 写入新密码前先检查 1—20 位限制。
  passwordSchema.parse(password);
  // 每次生成独立的 16 字节随机盐，相同密码也会得到不同的存储结果。
  const salt = randomBytes(16).toString('hex');
  // 等待 scrypt 计算完成，不将输入密码直接写入数据库。
  const derived = await derive(password, salt);
  // 保存算法版本、盐和结果，验证时按同一格式拆开读取。
  return `scrypt-v1:${salt}:${derived.toString('hex')}`;
}
/**
 * 先检查哈希格式再派生密码，并用常量时间比较，避免按匹配前缀暴露差异。
 */
export async function verifyPassword(password: string, stored: string) {
  // 拆出算法标识、随机盐和哈希结果。
  const [version, salt, hash] = stored.split(':');
  // 先拒绝未知算法或长度不正确的存储值，避免将损坏数据传给密码算法。
  if (
    version !== 'scrypt-v1' ||
    !/^[a-f\d]{32}$/.test(salt || '') ||
    !/^[a-f\d]{128}$/.test(hash || '')
  )
    return false;
  // 使用数据库里的盐重新计算本次输入密码的哈希。
  const actual = await derive(password, salt);
  // 两边都是固定长度字节，使用常量时间比较，不逐字符提前返回。
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}
export function browserSessionToken(
  request: Request,
  name: 'zhiqi_session' | 'zhiqi_admin' = 'zhiqi_session',
) {
  const prefix = name + '=';
  const token = request.headers
    .get('cookie')
    ?.split(';')
    .map((value) => value.trim())
    .find((value) => value.startsWith(prefix))
    ?.slice(prefix.length);
  return token && /^[a-f\d]{64}$/.test(token) ? token : null;
}

export function sessionCookie(
  request: Request,
  name: 'zhiqi_session' | 'zhiqi_admin',
  token: string,
  maxAge: number,
) {
  const secure =
    new URL(request.url).protocol === 'https:' ||
    request.headers.get('x-forwarded-proto') === 'https';
  return `${name}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export async function revokeAdminBrowserSession(request: Request) {
  const token = browserSessionToken(request, 'zhiqi_admin');
  if (token) await query('DELETE FROM admin_sessions WHERE token=?', [digest(token)]);
}

export async function revokeBrowserSessions(request: Request) {
  await transaction(async () => {
    const normal = browserSessionToken(request);
    if (normal) await query('DELETE FROM sessions WHERE token=?', [digest(normal)]);
    await revokeAdminBrowserSession(request);
  });
}

async function revokeUserSessions(userId: string) {
  await query('DELETE FROM sessions WHERE user_id=?', [userId]);
  await query('DELETE FROM admin_sessions WHERE user_id=?', [userId]);
}

/**
 * 从 HttpOnly Cookie 取得令牌，只查询其摘要和有效期。
 * 不接收客户端用户 ID；过期、无效或已注销的会话均返回 null。
 */
export async function currentUser(request: Request) {
  // 身份只从服务器签发的会话 Cookie 获取，不接受请求体里的用户 ID。
  const token = browserSessionToken(request);
  if (!token) return null;
  // 数据库按令牌摘要查询，同时要求会话没有过期且账号仍然存在。
  const [user] = await query(
    'SELECT users.id, users.username, users.contact_verified FROM sessions JOIN users ON sessions.user_id=users.id WHERE sessions.token=? AND sessions.expires>?',
    [digest(token), Date.now()],
  );
  // 只返回业务需要的身份字段，不返回密码哈希或邮箱密文。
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
export async function createUserSession(userId: string, request: Request) {
  // 浏览器持有 32 字节随机令牌，数据库只保存令牌摘要。
  const token = randomBytes(32).toString('hex');
  // 创建新会话前清理已经过期的会话记录。
  await query('DELETE FROM sessions WHERE expires<=?', [Date.now()]);
  // 会话绑定已验证的账号 ID，有效期为七天。
  await query('INSERT INTO sessions (token,user_id,expires) VALUES (?,?,?)', [
    digest(token),
    userId,
    Date.now() + 604800000,
  ]);
  return sessionCookie(request, 'zhiqi_session', token, 604800);
}
/**
 * 按操作和联系方式等维度计数，过期后重新建立窗口。
 * 使用原子递增避免并发请求绕过次数上限；传入标识先做摘要再入库。
 */
export async function rateLimit(id: string, max: number, period: number) {
  // 计数标识先做摘要，避免把邮箱等原始信息写入限流表。
  const key = digest(id);
  // 旧窗口到期后删除计数，本次请求会重新建立窗口。
  await query('DELETE FROM rate_limits WHERE id=? AND expires<=?', [key, Date.now()]);
  // MySQL 和 SQLite 使用各自的冲突更新语法，计数都在数据库中原子增加。
  const sql = process.env.DATABASE_URL
    ? 'INSERT INTO rate_limits (id,count,expires) VALUES (?,1,?) ON DUPLICATE KEY UPDATE count=count+1'
    : 'INSERT INTO rate_limits (id,count,expires) VALUES (?,1,?) ON CONFLICT(id) DO UPDATE SET count=count+1';
  // 新记录从一次开始计数，已有记录只增加次数，不延长窗口。
  await query(sql, [key, Date.now() + period]);
  // 读取增加后的次数，超过当前操作上限时返回 429。
  const [row] = await query('SELECT count FROM rate_limits WHERE id=?', [key]);
  if (Number(row.count) > max) throw new AuthError('尝试次数较多，请稍后重试', 429);
}
export const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(254),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(EXISTING_PASSWORD_MAX_LENGTH),
});

export function limitPasswordAttempts(identifier: string, teacherEntry = false) {
  const identity = teacherEntry
    ? normalizeTeacherRealName(identifier)
    : memberName(identifier).toLowerCase();
  return rateLimit(`login:${identity}`, 10, 300000);
}

// 登录调用方在事务内验证密码并签发会话，避免与改密交错。
export async function verifyLoginCredentials(
  { identifier, password }: z.infer<typeof loginSchema>,
  teacherEntry = false,
  studentEntry = false,
) {
  const identity = identifier.toLowerCase();
  const emailHash = contactHash(z.email().safeParse(identity).success ? identity : '');
  const lock = process.env.DATABASE_URL ? ' FOR UPDATE' : '';
  const [user] = await query(
    `SELECT u.id,u.username,u.password FROM users u LEFT JOIN teacher_applications a ON a.user_id=u.id
      WHERE LOWER(u.username)=? OR u.contact_hash=? OR a.school_email_hash=?
      ORDER BY CASE WHEN u.username=? OR u.contact_hash=? THEN 0 ELSE 1 END,u.id LIMIT 1${lock}`,
    [identity, emailHash, emailHash, identity, emailHash],
  );
  let candidates = user ? [user] : [];
  if (!user && teacherEntry) {
    candidates = await query(
      `SELECT u.id,u.username,u.password FROM teacher_applications a INNER JOIN users u ON u.id=a.user_id
       WHERE a.real_name_hash=? AND a.teacher_status IN ('pending','verified','rejected','expired') ORDER BY u.id${lock}`,
      [teacherRealNameHash(identifier)],
    );
  }
  if (!user && studentEntry) {
    const installation = await readSiteSetting<{ ownerId?: string }>('installation');
    candidates = await query(
      `SELECT u.id,u.username,u.password FROM account_identities i INNER JOIN users u ON u.id=i.user_id
       LEFT JOIN teacher_applications a ON a.user_id=u.id
       WHERE i.name_hash=? AND a.user_id IS NULL AND u.id<>? ORDER BY u.id${lock}`,
      [studentNameHash(identifier), installation?.ownerId ?? ''],
    );
  }
  if (!candidates.length) await verifyPassword(password, dummyHash);
  const matches = [];
  for (const candidate of candidates) {
    if (await verifyPassword(password, String(candidate.password))) matches.push(candidate);
  }
  if (matches.length !== 1) throw new AuthError('账号或密码不正确');
  return { id: String(matches[0].id), username: String(matches[0].username) };
}

// 公开状态只返回是否填写了发信配置，服务商、账号和授权信息不进入响应。
export const deliveryConfigured = async () => ({
  email: await mailConfigured(),
});
// 开发环境必须显式设置为 1，才允许使用临时免邮箱验证注册。
export const unverifiedRegistration = () => process.env.ALLOW_UNVERIFIED_REGISTRATION === '1';
/**
 * 创建没有初始事项的新账号，联系方式加密保存，唯一性通过摘要判断。
 * 用户名和联系方式冲突统一转换为可展示的注册错误。
 */
async function createUser(username: string, contact: string, password: string, verified: boolean) {
  // 账号 ID 独立生成，不使用邮箱或用户名作为内部主键。
  const id = randomUUID();
  try {
    await lockAccountEmail(contact);
    const [existing] = await query('SELECT id FROM users WHERE LOWER(username)=?', [username]);
    if (existing) throw new AuthError('用户名或联系方式已被注册', 409);
    // 参数 password 已由上层计算为哈希，邮箱另外保存查询摘要和加密内容。
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
      [id, username, contactHash(contact), seal(contact), verified ? 1 : 0, password, Date.now()],
    );
  } catch (error) {
    // 将两种数据库的唯一键冲突转换成同一条中文提示。
    if (error instanceof TeacherAuthError || /UNIQUE|Duplicate entry/.test(String(error)))
      throw new AuthError('用户名或联系方式已被注册', 409);
    // 非重复注册错误继续上抛，避免把数据库异常误报成账号冲突。
    throw error;
  }
  // 创建结果只包含账号 ID 和用户名，不附带凭据或初始业务资料。
  return { id, username };
}

async function consumeChallenge(
  challengeId: string,
  code: string,
  contact: string,
  purpose: 'register' | 'recover' | 'teacher-register',
) {
  const [challenge] = await query(
    `SELECT * FROM challenges WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
    [challengeId],
  );
  const stored = Buffer.from(String(challenge?.code_hash ?? ''));
  const expected = Buffer.from(contactHash(`${challengeId}:${code}`));
  if (
    !challenge ||
    challenge.contact_hash !== contactHash(contact) ||
    challenge.purpose !== purpose ||
    Number(challenge.expires) <= Date.now() ||
    stored.length !== expected.length ||
    !timingSafeEqual(stored, expected)
  )
    throw new AuthError('验证码不正确或已过期', 400);
  await query('DELETE FROM challenges WHERE id=?', [challengeId]);
}

export async function applyForTeacher(request: Request, userId: string) {
  await expirePendingTeachers(Date.now(), userId);
  const body = await readJson(request);
  const selected = registrationIdentity(body, teacherRegistrationFields, latestIdentity(request));
  const organization = selected && teacherOrganization.parse(selected);
  const input = teacherApplicationInput.parse(body);
  const schoolEmail = requireSchoolEmail(normalizeEmail(input.contact));
  await rateLimit(`verify:${input.challengeId}`, 5, 600000);
  return accountChange(async () => {
    await requireAccountActive(userId);
    const [account] = await query(
      `SELECT id FROM users WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [userId],
    );
    if (!account) throw new AuthError();
    const application = await saveTeacherApplication(
      userId,
      {
        schoolEmail,
        realName: input.realName,
        department: organization ? await registrationDepartment(organization) : input.department!,
        employeeNo: input.employeeNo,
      },
      () => consumeChallenge(input.challengeId, input.code, schoolEmail, 'teacher-register'),
    );
    if (organization) await storeIdentity(userId, organization);
    return application;
  });
}
/**
 * 处理注册、登录、修改密码和邮箱找回。
 * 验证码必须匹配邮箱、用途和有效期，在事务中消费后不可重放；找回密码会注销已有会话。
 * 临时免验证注册只有显式启用且没有发信配置时可用，正式部署不启用此开关。
 */
export async function handleAuth(request: Request, action: string) {
  // 账号接口不允许缓存响应，需要登录时通过响应头写入 Cookie。
  const reply = (body: unknown, cookie?: string, status = 200) =>
    Response.json(body, {
      status,
      headers: {
        'Cache-Control': 'no-store',
        ...(cookie ? { 'Set-Cookie': cookie } : {}),
      },
    });
  if (action === 'logout') {
    await revokeBrowserSessions(request);
    const response = reply({ ok: true }, sessionCookie(request, 'zhiqi_session', '', 0));
    if (browserSessionToken(request, 'zhiqi_admin'))
      response.headers.append('Set-Cookie', sessionCookie(request, 'zhiqi_admin', '', 0));
    return response;
  }
  // 只接收下面列出的账号操作，未知路径不进入后续校验流程。
  if (
    ![
      'login',
      'code',
      'register',
      'register-teacher',
      'reset-password',
      'recover-username',
      'change-password',
      'setup',
    ].includes(action)
  )
    throw new AuthError('接口不存在', 404);
  // 使用反向代理传入的来源地址作为认证接口限流标识。
  const ip = request.headers.get('x-real-ip') || 'local';
  // 同一来源五分钟内最多处理四十次认证请求。
  await rateLimit(`auth:${ip}`, 40, 300000);
  // 读取 JSON 请求体，后续按不同操作校验所需字段。
  const body = await readJson(request);
  if (action === 'setup') {
    // 已有站点关闭初始化；外部访问者不能用这个接口再创建免邮箱账号。
    if (!(await installationRequired())) throw new AuthError('网站已初始化，请直接登录', 409);
    await rateLimit(`setup:${ip}`, 5, 300000);
    const input = z
      .object({
        token: z.string().min(24).max(128),
        username: usernameSchema,
        password: passwordSchema,
        confirmPassword: passwordSchema,
        model: modelSchema,
      })
      .strict()
      .parse(body);
    if (input.password !== input.confirmPassword) throw new AuthError('两次输入的密码不一致', 400);
    // 只比较固定长度摘要，不把部署密钥写入日志、会话或数据库。
    const expected = await installationToken();
    if (!timingSafeEqual(Buffer.from(digest(input.token)), Buffer.from(digest(expected))))
      throw new AuthError('部署密钥不正确', 403);
    // 部署密钥核对成功后才访问模型接口，验证失败不创建账号或保存任何 Key。
    await verifyModel(input.model);
    const id = await createInstallationAccount(
      input.username,
      await hashPassword(input.password),
      input.model,
    );
    if (!id) throw new AuthError('网站已初始化，请直接登录', 409);
    // 首个账号可以先不绑定邮箱，创建后签发正常的登录会话。
    return reply(
      { username: input.username, message: '初始化完成' },
      await createUserSession(id, request),
    );
  }
  if (action === 'login') {
    const credentials = loginSchema.extend({ role: z.unknown().optional() }).parse(body);
    const teacherEntry = credentials.role === 'teacher';
    await limitPasswordAttempts(credentials.identifier, teacherEntry);
    const result = await transaction(async () => {
      const user = await verifyLoginCredentials(credentials, teacherEntry, !teacherEntry);
      const deletion = await deletionView(user.id);
      if (deletion && !deletion.remainingMs) throw new AuthError('账号或密码不正确');
      await expirePendingTeachers(Date.now(), user.id);
      await revokeAdminBrowserSession(request);
      return {
        username: user.username,
        deletion,
        cookie: await createUserSession(user.id, request),
      };
    });
    const response = reply(
      { username: result.username, ...(result.deletion ? { deletion: result.deletion } : {}) },
      result.cookie,
    );
    if (browserSessionToken(request, 'zhiqi_admin'))
      response.headers.append('Set-Cookie', sessionCookie(request, 'zhiqi_admin', '', 0));
    return response;
  }
  if (action === 'change-password') {
    // 修改密码要求已有有效会话，不能仅凭请求中的账号名称操作。
    const user = await currentUser(request);
    // 会话失效时立即停止，避免继续读取或修改密码。
    if (!user) throw new AuthError();
    // 原密码保留旧长度兼容，新密码必须满足当前 1—20 位要求。
    const input = z
      .object({
        currentPassword: z.string().min(PASSWORD_MIN_LENGTH).max(EXISTING_PASSWORD_MAX_LENGTH),
        password: passwordSchema,
        signOut: z.boolean().optional(),
      })
      .parse(body);
    // 先在事务外计算新哈希，减少数据库行锁占用时间。
    const hashed = await hashPassword(input.password);
    // 验证原密码、更新哈希和撤销旧会话必须同时成功。
    const cookie = await accountChange(async () => {
      await requireAccountActive(user.id);
      // 账号 ID 来自已经验证的会话，不从客户端请求体取值。
      const [stored] = await query(
        `SELECT password FROM users WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
        [user.id],
      );
      // 即使已登录，仍需再次验证原密码，失败时不更新任何凭据。
      if (!(await verifyPassword(input.currentPassword, String(stored.password))))
        throw new AuthError('原密码不正确', 400);
      // 数据库只保存新哈希，不保存原密码或新密码明文。
      await query('UPDATE users SET password=? WHERE id=?', [hashed, user.id]);
      // 撤销该账号的全部旧会话，使其他设备退出登录。
      await revokeUserSessions(user.id);
      if (input.signOut) return sessionCookie(request, 'zhiqi_session', '', 0);
      // 为当前请求重新创建会话，当前设备可以继续使用。
      return createUserSession(user.id, request);
    });
    // 用新 Cookie 替换当前设备的旧令牌。
    const response = reply(
      {
        message: input.signOut
          ? '密码已更新，请使用新密码重新登录'
          : '密码已更新，其他设备已退出登录',
      },
      cookie,
    );
    if (input.signOut && browserSessionToken(request, 'zhiqi_admin'))
      response.headers.append('Set-Cookie', sessionCookie(request, 'zhiqi_admin', '', 0));
    return response;
  }
  if (action === 'code') {
    // 验证码请求只接收邮箱和用途，不接受客户端指定验证码。
    const input = z
      .object({
        contact: z.string().max(254),
        purpose: z.enum(['register', 'recover', 'teacher-register']),
      })
      .parse(body);
    // 发信前先标准化邮箱，后续查询和限流都使用此值。
    const contact = normalizeEmail(input.contact);
    if (input.purpose === 'teacher-register') requireSchoolEmail(contact);
    // 首次部署尚未完成时，不允许普通注册抢先占用空站点。
    if (input.purpose !== 'recover' && (await installationRequired()))
      throw new AuthError('请先完成网站初始化', 409);
    // 发信未配置时明确报错，不生成可被误认为已发送的验证码。
    if (!(await deliveryConfigured()).email)
      throw new AuthError('邮箱验证码服务尚未开通，请联系管理员', 503);
    // 同一邮箱一分钟内最多请求发送一次验证码。
    await rateLimit(`send:${contact}`, 1, 60000);
    // 清理失效验证码，旧记录不会重新获得有效期。
    await query('DELETE FROM challenges WHERE expires<=?', [Date.now()]);
    // 挑战 ID 标识本次验证请求，不能代替验证码本身。
    const id = randomUUID();
    // 使用密码学随机数生成六位验证码。
    const code = String(randomInt(100000, 1000000));
    // 找回流程只向已注册邮箱发信，注册流程允许验证新邮箱。
    const [user] = await query(
      'SELECT u.id FROM users u LEFT JOIN account_deletions d ON d.user_id=u.id WHERE u.contact_hash=? AND d.user_id IS NULL',
      [contactHash(contact)],
    );
    if (input.purpose !== 'recover' || user) {
      // 验证码绑定邮箱、用途和挑战 ID，有效期十分钟，只保存摘要。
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
        // 等邮件提交成功后再返回，验证码不出现在接口响应中。
        await sendVerificationEmail(
          contact,
          `你的知期验证码为 ${code}，10 分钟内有效。请勿向他人透露。`,
        );
      } catch {
        // 发信失败后删除本次验证码，避免留下无法正常使用的记录。
        await query('DELETE FROM challenges WHERE id=?', [id]);
        // 返回可展示的错误，不透出 SMTP 连接信息。
        throw new AuthError('验证码发送失败，请稍后重试', 502);
      }
    }
    // 找回邮箱不存在时仍返回相同格式，防止通过接口枚举注册邮箱。
    return reply({
      challengeId: id,
      message: '如该邮箱可用于此操作，验证码将发送至邮箱。',
    });
  }
  if (action === 'register-teacher') {
    const input = teacherApplicationInput
      .safeExtend({ username: usernameSchema, password: passwordSchema })
      .parse(body);
    const selected = registrationIdentity(body, teacherRegistrationFields, latestIdentity(request));
    const organization = selected && teacherOrganization.parse(selected);
    const schoolEmail = requireSchoolEmail(normalizeEmail(input.contact));
    if (await installationRequired()) throw new AuthError('请先完成网站初始化', 409);
    await rateLimit(`verify:${input.challengeId}`, 5, 600000);
    const password = await hashPassword(input.password);
    const result = await accountChange(async () => {
      await consumeChallenge(input.challengeId, input.code, schoolEmail, 'teacher-register');
      const user = await createUser(input.username, schoolEmail, password, true);
      const application = await saveTeacherApplication(user.id, {
        schoolEmail,
        realName: input.realName,
        department: organization ? await registrationDepartment(organization) : input.department!,
        employeeNo: input.employeeNo,
      });
      if (organization) await storeIdentity(user.id, organization);
      return {
        username: user.username,
        ...application,
        cookie: await createUserSession(user.id, request),
      };
    });
    const { cookie, ...view } = result;
    return reply(view, cookie, 201);
  }
  // 注册、重置密码和找回用户名共用验证字段，具体必填条件在下面分别处理。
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
  // 校验并标准化本次操作要证明归属的邮箱。
  const contact = normalizeEmail(input.contact);
  // 找回用户名不需要新密码，其他操作先校验并派生密码哈希。
  const hashed =
    action !== 'recover-username' ? await hashPassword(passwordSchema.parse(input.password)) : '';
  // 只有注册可以提交新用户名，找回流程从数据库读取原用户名。
  const username = action === 'register' ? usernameSchema.parse(input.username) : '';
  const identity =
    action === 'register'
      ? registrationIdentity(body, studentRegistrationFields, latestIdentity(request))
      : null;
  // 即使已经取得邮箱验证码，也不能绕过首次部署密钥创建首个账号。
  if (action === 'register' && (await installationRequired()))
    throw new AuthError('请先完成网站初始化', 409);
  if (action === 'register' && !(await deliveryConfigured()).email && unverifiedRegistration()) {
    // 邮件暂未开通时允许基础注册，但不把联系方式标为已验证；找回流程仍必须验证。
    // 开发环境创建的账号保留未验证标记。
    if (identity)
      throw new AccountError('邮箱验证码服务尚未开通，请联系管理员', 503, 'EMAIL_UNAVAILABLE');
    const user = await accountChange(() => createUser(username, contact, hashed, false));
    // 注册成功后签发会话，但不赋予已验证邮箱状态。
    return reply({ username: user.username }, await createUserSession(user.id, request));
  }
  // 正常注册和所有找回操作都必须提交挑战 ID 及六位验证码。
  if (!input.challengeId || !input.code) throw new AuthError('请先获取并填写验证码', 400);
  // 同一挑战十分钟内最多验证五次，防止持续猜测验证码。
  await rateLimit(`verify:${input.challengeId}`, 5, 600000);
  // 注册验证码不能用于找回账号，找回验证码也不能用于注册。
  const purpose = action === 'register' ? 'register' : 'recover';
  // 消费验证码与账号变更在同一事务内完成，失败时一起回滚。
  const result = await accountChange(async () => {
    await consumeChallenge(input.challengeId!, input.code!, contact, purpose);
    // 注册分支创建已验证邮箱的账号，仍不生成示例事项。
    if (action === 'register') {
      const user = await createUser(username, contact, hashed, true);
      if (identity) await storeIdentity(user.id, identity);
      return user;
    }
    // 找回操作只查询刚刚完成邮箱验证的账号。
    const [user] = await query(
      `SELECT id,username FROM users WHERE contact_hash=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [contactHash(contact)],
    );
    // 账号已删除等情况统一视为本次验证不可用。
    if (!user) throw new AuthError('验证码不正确或已过期', 400);
    if (await deletionView(String(user.id))) throw new AuthError('验证码不正确或已过期', 400);
    // 本次验证证明邮箱归属，可以更新账号的邮箱验证状态。
    await query('UPDATE users SET contact_verified=1 WHERE id=?', [String(user.id)]);
    if (action === 'reset-password') {
      // 将通过长度校验的新密码哈希写入当前账号。
      await query('UPDATE users SET password=? WHERE id=?', [hashed, String(user.id)]);
      // 重置密码后撤销全部旧会话，要求各设备使用新密码重新登录。
      await revokeUserSessions(String(user.id));
    }
    // 事务只返回账号标识，验证码和密码哈希都不会传到浏览器。
    return { id: String(user.id), username: String(user.username) };
  });
  // 注册成功自动登录，找回用户名和重置密码只返回操作结果。
  return reply(
    {
      username: result.username,
      message: action === 'recover-username' ? `你的用户名是：${result.username}` : '操作成功',
    },
    action === 'register' ? await createUserSession(result.id, request) : undefined,
  );
}
