// 新密码长度由页面和接口共用；不裁剪空格，确保输入值与实际保存的密码一致。
export const PASSWORD_MIN_LENGTH = 1;
export const PASSWORD_MAX_LENGTH = 20;
export const PASSWORD_PLACEHOLDER = '1—20 位密码';

// 登录和原密码验证继续接收旧版允许的长度，已有账号可登录后设置新密码。
export const EXISTING_PASSWORD_MAX_LENGTH = 128;
