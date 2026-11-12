// 页面只使用服务名称和表单类型，不导入服务器邮件库或真实授权配置。
export const mailProviderChoices = [
  { value: 'qq', label: 'QQ 邮箱' },
  { value: 'qq-enterprise', label: '腾讯企业邮箱' },
  { value: '163', label: '网易 163' },
  { value: '126', label: '网易 126' },
  { value: 'gmail', label: 'Gmail' },
  { value: 'outlook', label: 'Outlook / Hotmail' },
  { value: 'microsoft365', label: 'Microsoft 365' },
  { value: 'icloud', label: 'iCloud' },
  { value: 'aliyun', label: '阿里个人邮箱' },
  { value: 'aliyun-enterprise', label: '阿里企业邮箱' },
  { value: 'custom', label: '自定义 SMTP' },
] as const;

// 秘密字段只用于本次提交，接口读取结果不包含它们的实际值。
export type MailForm = {
  provider: string;
  from: string;
  user: string;
  host: string;
  port: string;
  authType: 'password' | 'oauth2';
  password: string;
  accessToken: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  tokenUrl: string;
};
// 已保存状态只提供“是否已填写”，不向页面回传授权码或令牌。
export type MailSettingsView = Omit<
  MailForm,
  'password' | 'accessToken' | 'clientSecret' | 'refreshToken'
> & {
  hasPassword: boolean;
  hasAccessToken: boolean;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
};
