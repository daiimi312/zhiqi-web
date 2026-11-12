// 注册、重置密码和修改密码共用最短长度，至少输入 1 位。
export const PASSWORD_MIN_LENGTH = 1;
// 设置新密码时最多输入 20 位，页面与后端使用同一个上限。
export const PASSWORD_MAX_LENGTH = 20;
// 新密码输入框共用这句提示，避免不同页面显示不同的长度要求。
export const PASSWORD_PLACEHOLDER = '1—20 位密码';

// 旧版允许设置最多 128 位密码，登录和验证原密码时保留此上限，避免旧账号无法登录。
// 这个兼容上限不用于设置新密码，新密码仍然只能设置为 1—20 位。
export const EXISTING_PASSWORD_MAX_LENGTH = 128;
