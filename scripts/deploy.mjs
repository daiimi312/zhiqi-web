/**
 * 本地发布入口：代码通过 Git 传输，随后要求服务器发布同一个提交。
 * 不同步 .env.local 或数据目录；远端只有构建和健康检查通过后才切换运行版本。
 */
import { execFileSync, spawnSync } from 'node:child_process';

// 统一通过参数数组执行命令，避免把提交号拼进 shell 脚本。
function run(command, args) {
  // 等待子命令完成，并让用户直接看到检查和构建输出。
  const result = spawnSync(command, args, { stdio: 'inherit' });
  // 程序无法启动时保留系统错误，不继续发布。
  if (result.error) throw result.error;
  // 任一步骤失败就以失败状态退出，不能跳过错误继续上线。
  if (result.status !== 0) process.exit(result.status || 1);
}

// 状态模式只查询服务器已保存发布状态，不上传代码。
if (process.argv.includes('--status')) {
  // 使用受限部署连接读取状态，不需要远程交互终端。
  run('ssh', ['example-deploy', 'zhiqi-status']);
} else {
  // 发布前先确认 PDF 与 OCR 运行依赖可用，缺失时按项目锁文件自动准备。
  run(process.execPath, ['scripts/prepare-runtime.mjs']);
  // 发布前检查工作区，避免上传版本与本机可见修改不一致。
  const dirty = execFileSync('git', ['status', '--porcelain'], {
    encoding: 'utf8',
  });
  // 有未提交文件就停止，确保发布内容能够用提交号准确追溯。
  if (dirty.trim()) throw new Error('请先提交本地修改，再运行 npm run deploy。');
  // 取得当前完整提交号，上传和发布必须使用同一个版本。
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  // 只接受完整十六进制 SHA，拒绝异常输出。
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('无法读取当前 Git 提交。');
  // 先把当前提交推送到服务器 main，推送成功后才申请发布。
  run('git', ['push', 'deploy', 'HEAD:main']);
  // 分开上传和发布，使构建失败后能直接重试同一提交，不必制造空提交。
  run('ssh', ['example-deploy', `example-deploy ${revision}`]);
}
