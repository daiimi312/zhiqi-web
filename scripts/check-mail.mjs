// 只检测服务器配置，不打印配置对象、授权信息或验证码。
import { verifyMailConnection } from '../lib/mail.ts';

try {
  // 检测与注册、找回使用同一个发信模块，不发送额外测试邮件。
  const result = await verifyMailConnection();
  console.log(JSON.stringify(result));
} catch (error) {
  // 仅允许输出固定格式的错误代号，不输出可能包含授权信息的原始异常。
  const code =
    typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code)
      ? error.code
      : 'MAIL_CHECK_FAILED';
  console.error(JSON.stringify({ verified: false, code }));
  // 检测失败返回非零退出码，方便服务器发布或维护命令判断结果。
  process.exitCode = 1;
}
