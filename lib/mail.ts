// 所有发信服务共用 SMTP 实现，业务接口不直接依赖某一家邮箱。
import nodemailer from 'nodemailer';
// 连接参数只用于服务端类型检查，不加入浏览器代码。
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
// 网页保存的发信配置优先于原有环境配置，读取始终留在服务端。
import { mailEnvironment } from './site-settings.ts';

// 预设沿用 Nodemailer 的服务名称，企业邮箱与个人邮箱分别配置。
const providers: Record<string, string> = {
  qq: 'QQ',
  'qq-enterprise': 'QQex',
  '163': '163',
  '126': '126',
  gmail: 'Gmail',
  outlook: 'Hotmail',
  microsoft365: 'Outlook365',
  icloud: 'iCloud',
  aliyun: 'Aliyun',
  'aliyun-enterprise': 'AliyunQiye',
};

// 配置读取函数接受独立环境，测试无需修改真实服务器配置。
type Environment = Record<string, string | undefined>;
// 配置异常只包含固定提示，不把授权码或连接地址拼进错误。
const configurationError = () => new Error('发信服务配置不完整或无效');

/** 读取已选发信服务；显式选择服务时，不再使用旧的 SMTP_URL。 */
export function mailConfiguration(environment: Environment = process.env) {
  // 去掉服务名和发件地址的首尾空白，密码与令牌保持原值。
  const provider = environment.SMTP_PROVIDER?.trim().toLowerCase();
  const from = environment.MAIL_FROM?.trim();
  // 发件地址必填，且不能包含换行符。
  if (!from || /[\r\n]/.test(from)) throw configurationError();
  // 所有预设都要求加密传输，限制等待时间并关闭含邮件正文的调试日志。
  const options: SMTPTransport.Options = {
    requireTLS: true,
    connectionTimeout: 20000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
    logger: false,
    debug: false,
  };
  // 未选择新服务时保留已有连接串，升级不会自动更换生产发件邮箱。
  if (!provider && environment.SMTP_URL) {
    // 只接受 SMTP 协议，拒绝把错误配置当作其他邮件传输方式运行。
    const url = new URL(environment.SMTP_URL);
    if (!['smtp:', 'smtps:'].includes(url.protocol)) throw configurationError();
    // URL 内的账号和授权码只传给服务端邮件库。
    options.url = environment.SMTP_URL;
    return { provider: 'smtp-url', from, options };
  }
  // 没有指定服务但提供了服务器地址时，按自定义 SMTP 处理。
  const selected = provider || 'custom';
  if (selected === 'custom') {
    // 自定义模式适用于企业邮箱和其他支持 SMTP 的发信平台。
    const host = environment.SMTP_HOST?.trim();
    const port = Number(environment.SMTP_PORT || 465);
    // 端口必须是有效整数，主机名不能混入协议、路径或空白。
    if (!host || /[\s/@?#]/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)
      throw configurationError();
    // 465 使用直接 TLS，其余端口必须成功升级到 STARTTLS。
    options.host = host;
    options.port = port;
    options.secure = port === 465;
  } else {
    // 未识别的服务名直接报错，避免悄悄回退到旧服务或本机邮件服务器。
    if (!Object.hasOwn(providers, selected)) throw configurationError();
    options.service = providers[selected];
  }
  // 账号独立于发件地址，可使用服务商允许的发件别名。
  const user = environment.SMTP_USER?.trim();
  if (!user) throw configurationError();
  // 授权码与 OAuth2 两种方式都由环境配置选择。
  const authType = environment.SMTP_AUTH_TYPE?.trim().toLowerCase() || 'password';
  if (authType === 'password') {
    // 使用服务商的 SMTP 授权码或应用专用密码，不要求普通登录密码。
    if (!environment.SMTP_PASS) throw configurationError();
    options.auth = { user, pass: environment.SMTP_PASS };
  } else if (authType === 'oauth2') {
    // 已有访问令牌可直接使用；长期运行可配置刷新令牌和应用凭据。
    const accessToken = environment.SMTP_OAUTH2_ACCESS_TOKEN;
    const refreshToken = environment.SMTP_OAUTH2_REFRESH_TOKEN;
    const clientId = environment.SMTP_OAUTH2_CLIENT_ID;
    const clientSecret = environment.SMTP_OAUTH2_CLIENT_SECRET;
    const accessUrl = environment.SMTP_OAUTH2_TOKEN_URL;
    // Gmail 使用库内置刷新地址，其他服务刷新时必须显式指定自己的地址。
    const canRefresh = Boolean(
      refreshToken && clientId && clientSecret && (selected === 'gmail' || accessUrl),
    );
    if (!accessToken && !canRefresh) throw configurationError();
    // 刷新凭据只允许提交到 HTTPS 地址。
    if (accessUrl && new URL(accessUrl).protocol !== 'https:') throw configurationError();
    // 不把不完整的刷新参数交给库，避免错误地向默认服务发送凭据。
    options.auth = {
      type: 'OAuth2',
      user,
      accessToken,
      ...(canRefresh
        ? {
            refreshToken,
            clientId,
            clientSecret,
            accessUrl,
            requestTimeout: 15000,
          }
        : {}),
    };
  } else throw configurationError();
  // 只返回服务端需要的配置，公开状态接口不使用这个对象。
  return { provider: selected, from, options };
}

/** 公开状态只表示已填写发信配置，不返回连接参数或授权信息。 */
export async function mailConfigured() {
  const environment = await mailEnvironment();
  return Boolean(
    environment.MAIL_FROM &&
    (environment.SMTP_PROVIDER || environment.SMTP_URL || environment.SMTP_HOST),
  );
}

/** 检查连接与认证；不发送邮件，也不读取任何人的收件箱。 */
export async function verifyMailConnection(environment?: Environment) {
  // 使用与正式验证码完全相同的配置，避免检测和实际发信走不同服务。
  const configuration = mailConfiguration(environment ?? (await mailEnvironment()));
  const transport = nodemailer.createTransport(configuration.options);
  try {
    // 校验连接、TLS 和认证，成功并不代表某个收件地址一定能够入箱。
    await transport.verify();
    return { provider: configuration.provider, verified: true };
  } finally {
    // 无论成功失败都释放连接，检测命令不会留下空闲会话。
    transport.close();
  }
}

/** 提交验证码，并确认发信服务器实际接受了目标收件地址。 */
export async function sendVerificationEmail(
  contact: string,
  text: string,
  environment?: Environment,
) {
  // 每次读取当前配置，测试环境和正式环境分别使用自己的授权信息。
  const configuration = mailConfiguration(environment ?? (await mailEnvironment()));
  const transport = nodemailer.createTransport(configuration.options);
  try {
    // 邮件主题固定，禁用邮件内容引用本地文件或外部 URL 的能力。
    const info = await transport.sendMail({
      from: configuration.from,
      to: contact,
      subject: '知期账号验证',
      text,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    // 只检查当前收件人，不能将其他地址被接受误认为本次发送成功。
    const accepted = info.accepted?.some((value) => value.toLowerCase() === contact.toLowerCase());
    if (!accepted) throw new Error('发信服务器未接受收件地址');
    // 日志只保留服务名和邮件编号，不记录收件地址、验证码、正文或授权信息。
    console.info('[mail] submitted', {
      provider: configuration.provider,
      messageId: info.messageId,
    });
  } finally {
    // 单封邮件提交结束后关闭连接，不保留跨用户复用的发件状态。
    transport.close();
  }
}
