// 仅供部署人员在服务器终端使用，不增加公开的提权或密钥读取接口。
import { installationToken, assignSiteAdministrator } from '../lib/installation.ts';
import { closeStore } from '../lib/store.ts';

try {
  const [action, username] = process.argv.slice(2);
  if (action === 'token') {
    // 部署密钥只输出到运行此维护命令的终端，不能放入截图或 Git。
    console.log(await installationToken());
  } else if (action === 'admin' && username) {
    // 旧站点必须明确指定已有账号，不能按注册顺序或用户名自动授予权限。
    await assignSiteAdministrator(username);
    console.log('部署管理员已设置');
  } else throw new Error('请使用 setup:token 或 setup:admin -- 用户名');
} catch (error) {
  console.error(error instanceof Error ? error.message : '部署设置失败');
  process.exitCode = 1;
} finally {
  await closeStore();
}
