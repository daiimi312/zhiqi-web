// 未配置数据库时并行；共用专用 MySQL 的账号、迁移与初始化验收必须串行。
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

// 显式列出测试文件，不依赖系统 shell 的通配符规则。
const files = (await readdir('tests'))
  .filter((file) => file.endsWith('.test.ts'))
  .sort()
  .map((file) => `tests/${file}`);
// 迁移测试会临时创建账号；并发时会让另一套件误以为空站已经初始化。
const common = [
  '--experimental-strip-types',
  '--test',
  ...(process.env.TEST_MYSQL_URL ? ['--test-concurrency=1'] : []),
];
// 即使测试在顶层载入数据库模块，默认路径也是本次运行的临时目录。
const directory = await mkdtemp(path.join(process.cwd(), '.zhiqi-test-'));
const environment = { ...process.env, DATA_DIR: directory };
delete environment.DATABASE_URL;
try {
  const result = spawnSync(process.execPath, [...common, ...files], {
    stdio: 'inherit',
    env: { ...environment, INSTALLATION_MYSQL_TEST: '0' },
  });
  if (result.status !== 0) process.exitCode = result.status || 1;
  else if (process.env.TEST_MYSQL_URL) {
    // 当前套件已退出，不会与并行账号测试争用“空站点”条件。
    const installation = spawnSync(process.execPath, [...common, 'tests/installation.test.ts'], {
      stdio: 'inherit',
      env: { ...environment, INSTALLATION_MYSQL_TEST: '1' },
    });
    if (installation.status !== 0) process.exitCode = installation.status || 1;
  } else {
    console.log('未配置 TEST_MYSQL_URL，MySQL 验收需要独立测试库。');
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
