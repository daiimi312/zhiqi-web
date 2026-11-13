// 仅在首次部署时生成容器配置，不读取或复制现有站点密钥及用户数据。
import { randomBytes } from 'node:crypto';
import { readFile, open } from 'node:fs/promises';

const target = new URL('../.env.docker', import.meta.url);
try {
  // 随机密码互不复用；模板可公开提交，生成的真实值只能保存在部署主机。
  let content = await readFile(new URL('../deploy/docker.env.example', import.meta.url), 'utf8');
  for (const name of ['MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD', 'DATA_ENCRYPTION_KEY'])
    content = content.replace(
      new RegExp(`^${name}=$`, 'm'),
      `${name}=${randomBytes(32).toString('hex')}`,
    );
  // 排他创建，已有环境配置时停止，不能因为重复部署更换数据密钥。
  const file = await open(target, 'wx', 0o600);
  try {
    await file.writeFile(content);
  } finally {
    await file.close();
  }
  console.log('已生成 .env.docker。启动后请在网页初始化时填写并验证自己的模型服务与 API Key。');
} catch (error) {
  console.error(error?.code === 'EEXIST' ? '.env.docker 已存在，未覆盖。' : '生成容器配置失败。');
  process.exitCode = 1;
}
