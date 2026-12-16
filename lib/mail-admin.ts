// 发件配置接口与普通账号资料接口分开，必须先检查部署管理员身份。
import { z } from 'zod';
import { AuthError, currentUser, rateLimit, verifyPassword } from './auth.ts';
import { isSiteAdministrator } from './installation.ts';
import { query } from './store.ts';
import { mailEnvironment, writeSiteSetting } from './site-settings.ts';
import { mailConfiguration, verifyMailConnection } from './mail.ts';
import { mailProviderChoices, type MailSettingsView } from './mail-options.ts';

type Environment = Record<string, string | undefined>;
// 表单字段到服务端环境字段的映射固定，客户端不能写入数据库或加密密钥配置。
const fields = {
  provider: 'SMTP_PROVIDER',
  from: 'MAIL_FROM',
  user: 'SMTP_USER',
  host: 'SMTP_HOST',
  port: 'SMTP_PORT',
  authType: 'SMTP_AUTH_TYPE',
  password: 'SMTP_PASS',
  accessToken: 'SMTP_OAUTH2_ACCESS_TOKEN',
  clientId: 'SMTP_OAUTH2_CLIENT_ID',
  clientSecret: 'SMTP_OAUTH2_CLIENT_SECRET',
  refreshToken: 'SMTP_OAUTH2_REFRESH_TOKEN',
  tokenUrl: 'SMTP_OAUTH2_TOKEN_URL',
} as const;
const secrets = ['password', 'accessToken', 'clientSecret', 'refreshToken'] as const;

/** 将原来的 SMTP_URL 转成可编辑表单；连接串和密码不会整体返回浏览器。 */
function editableEnvironment(environment: Environment): Environment {
  if (environment.SMTP_PROVIDER || !environment.SMTP_URL) return environment;
  const url = new URL(environment.SMTP_URL);
  return {
    SMTP_PROVIDER: 'custom',
    MAIL_FROM: environment.MAIL_FROM,
    SMTP_HOST: url.hostname,
    SMTP_PORT: url.port || (url.protocol === 'smtps:' ? '465' : '587'),
    SMTP_USER: decodeURIComponent(url.username),
    SMTP_PASS: decodeURIComponent(url.password),
    SMTP_AUTH_TYPE: 'password',
  };
}

/** 只返回表单可见字段与秘密存在标记。 */
export function mailSettingsView(environment: Environment): MailSettingsView {
  const value = editableEnvironment(environment);
  return {
    provider: value.SMTP_PROVIDER || 'qq',
    from: value.MAIL_FROM || '',
    user: value.SMTP_USER || '',
    host: value.SMTP_HOST || '',
    port: value.SMTP_PORT || '465',
    authType: value.SMTP_AUTH_TYPE === 'oauth2' ? 'oauth2' : 'password',
    clientId: value.SMTP_OAUTH2_CLIENT_ID || '',
    tokenUrl: value.SMTP_OAUTH2_TOKEN_URL || '',
    hasPassword: Boolean(value.SMTP_PASS),
    hasAccessToken: Boolean(value.SMTP_OAUTH2_ACCESS_TOKEN),
    hasClientSecret: Boolean(value.SMTP_OAUTH2_CLIENT_SECRET),
    hasRefreshToken: Boolean(value.SMTP_OAUTH2_REFRESH_TOKEN),
  };
}

// 严格限制可保存字段、字符串长度和服务商；当前密码只用于本次身份确认。
const schema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    provider: z
      .string()
      .refine((value) => mailProviderChoices.some((item) => item.value === value)),
    from: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .refine((value) => !/[\r\n]/.test(value)),
    user: z.string().trim().min(1).max(254),
    host: z.string().trim().max(254).default(''),
    port: z.string().max(5).default('465'),
    authType: z.enum(['password', 'oauth2']),
    password: z.string().max(4096).default(''),
    accessToken: z.string().max(16000).default(''),
    clientId: z.string().trim().max(2048).default(''),
    clientSecret: z.string().max(4096).default(''),
    refreshToken: z.string().max(16000).default(''),
    tokenUrl: z.string().trim().max(2048).default(''),
  })
  .strict();

/** 修改服务、账号、服务器或授权应用时，禁止沿用原服务的秘密。 */
function mergeConfiguration(input: z.infer<typeof schema>, existing: Environment) {
  const previous = editableEnvironment(existing);
  const sameConnection =
    previous.SMTP_PROVIDER === input.provider &&
    previous.SMTP_USER === input.user &&
    (previous.SMTP_AUTH_TYPE || 'password') === input.authType &&
    (input.provider !== 'custom' ||
      (previous.SMTP_HOST === input.host && (previous.SMTP_PORT || '465') === input.port)) &&
    (input.authType !== 'oauth2' ||
      ((previous.SMTP_OAUTH2_CLIENT_ID || '') === input.clientId &&
        (previous.SMTP_OAUTH2_TOKEN_URL || '') === input.tokenUrl));
  const environment: Environment = {};
  for (const [field, key] of Object.entries(fields)) {
    const name = field as keyof typeof fields;
    const value = input[name];
    // 只有相同连接的空白秘密字段才能保留，切换服务必须提供新授权。
    environment[key] =
      value ||
      (sameConnection && secrets.some((secret) => secret === name) ? previous[key] : '') ||
      '';
  }
  return environment;
}

/** GET 读取脱敏配置；POST 测试连接；PUT 认证成功后保存加密配置。 */
export async function handleMailSettings(request: Request) {
  const user = await currentUser(request);
  if (!user) throw new AuthError();
  if (!(await isSiteAdministrator(user.id)))
    throw new AuthError('仅部署管理员可以配置发件邮箱', 403);
  const existing = await mailEnvironment();
  const reply = (body: unknown) =>
    Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
  if (request.method === 'GET') return reply(mailSettingsView(existing));
  if (!['POST', 'PUT'].includes(request.method)) throw new AuthError('接口不存在', 404);
  await rateLimit(`site-mail:${user.id}`, 20, 300000);
  const input = schema.parse(await request.json());
  const [record] = await query('SELECT password FROM users WHERE id=?', [user.id]);
  // Cookie 之外再核对一次当前账号密码，降低遗留登录设备被用来替换发件邮箱的风险。
  if (!record || !(await verifyPassword(input.currentPassword, String(record.password))))
    throw new AuthError('当前密码不正确', 403);
  const environment = mergeConfiguration(input, existing);
  try {
    // 验证配置和连接均成功后才能替换旧服务，失败时保留原来的可用配置。
    mailConfiguration(environment);
    await verifyMailConnection(environment);
  } catch {
    throw new AuthError('发件邮箱连接或认证失败，请检查配置与授权信息', 502);
  }
  if (request.method === 'POST')
    return reply({ verified: true, message: '连接和认证正常，尚未保存' });
  await writeSiteSetting('mail', environment);
  return reply({
    saved: true,
    message: '发件邮箱已保存',
    settings: mailSettingsView(environment),
  });
}
