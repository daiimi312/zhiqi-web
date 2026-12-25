#!/bin/bash
# 安装路径 /usr/local/sbin/example-deploy-revision，文件和上级目录只能由 root 写入。
# Git 用户只提交 SHA，安装依赖、检查和构建均降权为应用用户执行。
# 命令失败、未定义变量或管道任一环节失败时都触发停止与回滚。
set -euo pipefail
# 固定工具搜索路径，避免使用普通用户目录中同名程序。
export PATH=/opt/node-v24.16.0-linux-x64/bin:/usr/sbin:/usr/bin:/sbin:/bin
# 发布源码只能来自受限 Git 仓库。
repo=/srv/git/example-app.git
# 正式站目录固定，调用方不能指定任意覆盖路径。
app=/opt/example-app
# 维护步骤使用与应用一致的 Node.js 版本。
node=/opt/node-v24.16.0-linux-x64/bin/node
# 状态文件只保存发布进度和提交号。
status=/var/lib/example-deploy/status.json
# 构建目录稍后独立创建，空值时清理函数不能删除任何目录。
build=''
# 切换前才分配构建备份目录，不备份用户数据。
backup=''
# 只有已经开始替换程序时才需要回滚运行目录。
activating=0
# 记录发布前版本，失败时恢复到该提交。
oldrev=''
# 读取唯一的完整目标 SHA，下面继续校验格式和远端分支。
revision=${1:-}
[[ $# = 1 && "$revision" =~ ^[a-f0-9]{40}$ ]] || { printf '需要完整的提交 SHA。\n' >&2; exit 2; }

# 锁覆盖检查、构建和切换，避免同时发布的两个终端互相移动目录。
# 固定锁文件覆盖整次发布，多个终端不能同时替换构建目录。
exec 9>/run/lock/example-deploy.lock
flock -n 9 || { printf '已有发布任务正在执行。\n' >&2; exit 1; }
[[ "$(git --git-dir="$repo" rev-parse refs/heads/main)" = "$revision" ]] || { printf '只能发布远端 main 的最新提交。\n' >&2; exit 1; }
[[ "$(git --git-dir="$repo" cat-file -t "$revision")" = commit ]]
# 涉及工作树的 Git 操作必须在固定正式项目目录内执行。
cd "$app"
# 服务器源码存在未提交修改时停止，避免发布覆盖手工改动。
git diff --quiet
# 暂存区存在未提交修改时同样停止。
git diff --cached --quiet
# 在任何切换之前保存原提交号。
oldrev=$(git rev-parse HEAD)

# 使用临时文件加重命名发布状态，读取者不会看到半条 JSON。
write_status() {
  # 内容仅为提交号与状态，不写入环境变量、凭据或业务数据。
  local state=$1
  printf '{"state":"%s","revision":"%s","previousRevision":"%s","updatedAt":"%s"}\n' "$state" "$revision" "$oldrev" "$(date -u +%FT%TZ)" > "$status.tmp"
  # 发布状态不含敏感信息，允许受限 Git 账号读取。
  chmod 644 "$status.tmp"
  # 完整写入后原子替换当前状态文件。
  mv "$status.tmp" "$status"
}
# 只清理本脚本创建的特定构建目录，不触碰正式数据。
clean_build() {
  if [[ -n "$build" && "$build" == /opt/example-app-builds/release-* ]]; then
    "$node" -e 'require("node:fs").rmSync(process.argv[1], {recursive:true, force:true})' "$build"
  fi
}
# 统一接收发布异常，必要时恢复旧构建并保留失败状态。
failed() {
  # 保留最初失败状态码，回滚结束后仍以失败退出。
  local result=$?
  # 回滚期间取消错误递归处理，避免再次进入同一个失败函数。
  trap - ERR
  # 检查或构建阶段失败无需停止旧站，只有切换中失败才恢复运行目录。
  if [[ "$activating" = 1 ]]; then
    # 先停掉可能使用半切换构建的进程，再恢复旧文件。
    systemctl stop zhiqi || true
    # 切换与回滚只处理构建和依赖，不移动 .env.local 或 .data。
    for name in .next node_modules; do
      if [[ -d "$backup/$name" ]]; then
        if [[ -e "$app/$name" ]]; then mv "$app/$name" "$backup/failed-$name"; fi
        mv "$backup/$name" "$app/$name"
      fi
    done
    # 源码恢复到原版本，避免旧构建搭配新源码。
    git switch --detach "$oldrev"
    # 文件和源码就绪后启动服务，正式健康检查仍会验证接口。
    systemctl start zhiqi
  fi
  # 任何失败都记录为失败，不能伪报新版已上线。
  write_status failed
  # 结束前移除本次临时构建目录。
  clean_build
  printf '发布失败，原版本已保留；修复后可重新执行 npm run deploy。\n' >&2
  # 把原失败状态返回给本地发布命令。
  exit "$result"
}
# 从这里开始任何失败都进入统一回滚流程。
trap failed ERR
# 先记录构建中状态，旧网站仍继续运行。
write_status building
# 每次使用独立构建目录，失败不会污染正式站依赖和产物。
build=$(mktemp -d /opt/example-app-builds/release-XXXXXXXX)
# 只导出指定提交里的已跟踪文件，不复制生产环境配置。
git --git-dir="$repo" archive "$revision" | tar -x -C "$build"
# 让应用用户拥有构建目录，安装和构建不使用 root 执行项目代码。
chown -R zhiqi:zhiqi "$build"
# 构建目录允许应用用户正常进入和读取。
chmod 755 "$build"
# 依赖安装、检查、测试和构建都在独立目录进行。
cd "$build"
# 构建进程不加载生产环境文件，测试只连接专用测试库。
# 严格按锁文件安装依赖，构建检查也需要开发依赖。
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm ci --include=dev --no-audit --no-fund
# 格式检查失败就停止，不自动修改提交内容。
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm run format:check
# 类型检查通过后才允许运行测试和构建。
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm run typecheck
# 测试数据库配置单独保管，不能读取生产数据库作为测试目标。
if [[ -f /root/.zhiqi-mysql-test.env ]]; then
  TEST_MYSQL_URL=$("$node" --env-file=/root/.zhiqi-mysql-test.env -p 'process.env.TEST_MYSQL_URL || ""')
  # 只把专用测试库连接传给测试子进程，不输出连接字符串。
  export TEST_MYSQL_URL
fi
# 完整业务测试全部通过后才继续构建。
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm test
# 测试结束立即移除测试库环境，构建不需要数据库凭据。
unset TEST_MYSQL_URL
# 以正式模式生成新构建，此时尚未停止现有服务。
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build NODE_ENV=production npm run build
# 涉及工作树的 Git 操作必须在固定正式项目目录内执行。
cd "$app"
# 正式工作树取得已经通过仓库接收检查的目标分支。
git fetch "$repo" main
# 只允许向前发布，避免无意回退或替换成无关历史。
git merge-base --is-ancestor "$oldrev" "$revision"
# 切换前为旧构建和旧依赖建立独立回滚位置。
backup=$(mktemp -d /opt/example-app-release-backups/release-XXXXXXXX)
# 备份仅包含构建产物与依赖；.data 和 .env.local 始终留在原位置。
# 全部构建检查通过后才记录切换中。
write_status activating
# 从此刻起失败必须恢复旧运行目录。
activating=1
# 仅在替换程序的短窗口停止服务。
systemctl stop zhiqi
# 切换与回滚只处理构建和依赖，不移动 .env.local 或 .data。
for name in .next node_modules; do
  if [[ -e "$app/$name" ]]; then mv "$app/$name" "$backup/$name"; fi
done
# 源码切换必须能够快进，不能在服务器自动制造合并提交。
git merge --ff-only "$revision"
# 将已验证的新构建移入正式目录。
mv "$build/.next" "$app/.next"
# 同时切换与新构建匹配的依赖。
mv "$build/node_modules" "$app/node_modules"
# 应用运行期间需要写构建缓存，目录归属仍为应用用户。
chown -R zhiqi:zhiqi "$app/.next"
# 文件和源码就绪后启动服务，正式健康检查仍会验证接口。
systemctl start zhiqi
# 健康检查默认失败，只有接口真正响应成功才标记通过。
healthy=0
# 最多等待二十轮本机接口启动。
for attempt in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:3000/api/status >/dev/null 2>&1; then healthy=1; break; fi
  # 两次启动探测之间等待一秒，避免持续占用资源。
  sleep 1
done
# 健康检查未通过会触发回滚，不能保留无法访问的新版本。
[[ "$healthy" = 1 ]]
# 只有已经开始替换程序时才需要回滚运行目录。
activating=0
# 健康检查通过后记录实际部署提交，区分已上传和已上线。
git --git-dir="$repo" update-ref refs/deployed/main "$revision"
# 最终记录就绪状态，供本地查询。
write_status ready
# 回滚期间取消错误递归处理，避免再次进入同一个失败函数。
trap - ERR
# 结束前移除本次临时构建目录。
clean_build
printf '发布完成：%s\n' "$revision"
