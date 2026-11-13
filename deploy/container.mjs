// 容器启动与维护命令共用环境处理，避免命令行和网站连接到不同数据库。
import { pathToFileURL } from 'node:url';
import path from 'node:path';

try {
  // 数据密钥必须固定配置；重启时不能自动生成新密钥覆盖已有资料。
  if (!/^[a-f0-9]{64}$/i.test(process.env.DATA_ENCRYPTION_KEY || ''))
    throw new Error('请配置 64 位十六进制 DATA_ENCRYPTION_KEY');
  if (!process.env.DATABASE_URL) {
    // 使用 URL 编码保护密码中的 @、冒号等字符，不把密码拼成未经转义的连接串。
    for (const name of ['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD'])
      if (!process.env[name]) throw new Error(`缺少容器配置 ${name}`);
    const url = new URL('mysql://localhost');
    url.hostname = process.env.MYSQL_HOST;
    url.port = process.env.MYSQL_PORT || '3306';
    url.username = encodeURIComponent(process.env.MYSQL_USER);
    url.password = encodeURIComponent(process.env.MYSQL_PASSWORD);
    url.pathname = `/${encodeURIComponent(process.env.MYSQL_DATABASE)}`;
    process.env.DATABASE_URL = url.toString();
  }
  const [command = 'start', ...args] = process.argv.slice(2);
  // 只提供正式运行、初始化和邮箱检查入口，不执行传入的任意 shell 命令。
  if (command === 'start') {
    await import(pathToFileURL(path.resolve('server.js')).href);
  } else if (command === 'setup:token' || command === 'setup:admin') {
    process.argv = [process.execPath, 'scripts/setup.mjs', command.split(':')[1], ...args];
    await import('../scripts/setup.mjs');
  } else if (command === 'mail:check') {
    await import('../scripts/check-mail.mjs');
  } else if (command === 'model:check') {
    await import('../scripts/check-model.mjs');
  } else throw new Error('容器命令支持 start、setup:token、setup:admin、mail:check、model:check');
} catch (error) {
  // 不输出环境对象或底层连接错误，避免数据库密码出现在容器日志。
  console.error(
    error instanceof Error && /^(请配置|缺少容器配置|容器命令支持)/.test(error.message)
      ? error.message
      : '容器启动失败，请检查数据库连接、持久化目录权限和运行配置',
  );
  process.exitCode = 1;
}
