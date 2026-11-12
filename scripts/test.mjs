// 普通测试并行运行；首次部署的 MySQL 验收必须等待其他测试释放专用数据库。
import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

// 显式列出测试文件，不依赖系统 shell 的通配符规则。
const files = (await readdir('tests'))
  .filter((file) => file.endsWith('.test.ts'))
  .sort()
  .map((file) => `tests/${file}`);
const common = ['--experimental-strip-types', '--test'];
// 常规套件中的首次部署测试强制使用自己的临时 SQLite 数据库。
let result = spawnSync(process.execPath, [...common, ...files], {
  stdio: 'inherit',
  env: { ...process.env, INSTALLATION_MYSQL_TEST: '0' },
});
if (result.status !== 0) process.exit(result.status || 1);
if (process.env.TEST_MYSQL_URL) {
  // 当前套件已退出，不会与并行账号测试争用“空站点”条件。
  result = spawnSync(process.execPath, [...common, 'tests/installation.test.ts'], {
    stdio: 'inherit',
    env: { ...process.env, INSTALLATION_MYSQL_TEST: '1' },
  });
  if (result.status !== 0) process.exit(result.status || 1);
} else {
  // 本地未配置专用 MySQL 时明确说明，不能把 SQLite 结果当成 MySQL 验收。
  console.log('未配置 TEST_MYSQL_URL，首次部署的 MySQL 验收留待发布服务器执行。');
}
