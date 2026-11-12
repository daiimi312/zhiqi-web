/**
 * 本地发布入口：代码通过 Git 传输，随后要求服务器发布同一个提交。
 * 不同步 .env.local 或数据目录；远端只有构建和健康检查通过后才切换运行版本。
 */
import { execFileSync, spawnSync } from 'node:child_process';

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

if (process.argv.includes('--status')) {
  run('ssh', ['deploy-server', 'zhiqi-status']);
} else {
  const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
  if (dirty.trim()) throw new Error('请先提交本地修改，再运行 npm run deploy。');
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('无法读取当前 Git 提交。');
  run('git', ['push', 'deploy', 'HEAD:main']);
  // 分开上传和发布，使构建失败后能直接重试同一提交，不必制造空提交。
  run('ssh', ['deploy-server', `deploy-server ${revision}`]);
}
