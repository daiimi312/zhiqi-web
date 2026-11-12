// 只检测服务器配置，不打印配置对象、授权信息或验证码。
import { verifyMailConnection } from '../lib/mail.ts';
// 读取网页配置会打开数据库，维护命令结束时也必须释放连接池。
import { closeStore } from '../lib/store.ts';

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
} finally {
  // SMTP 成功、配置缺失和认证失败都关闭数据库，避免终端一直等待连接超时。
  await closeStore();
}
