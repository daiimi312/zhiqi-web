#!/bin/bash
# 安装路径 /usr/local/sbin/deploy-server-revision，文件和上级目录只能由 root 写入。
# Git 用户只提交 SHA，安装依赖、检查和构建均降权为应用用户执行。
set -euo pipefail
export PATH=/opt/node-v24.16.0-linux-x64/bin:/usr/sbin:/usr/bin:/sbin:/bin
repo=/srv/git/example-app.git
app=/opt/example-app
node=/opt/node-v24.16.0-linux-x64/bin/node
status=/var/lib/deploy-server/status.json
build=''
backup=''
activating=0
oldrev=''
revision=${1:-}
[[ $# = 1 && "$revision" =~ ^[a-f0-9]{40}$ ]] || { printf '需要完整的提交 SHA。\n' >&2; exit 2; }

# 锁覆盖检查、构建和切换，避免同时发布的两个终端互相移动目录。
exec 9>/run/lock/deploy-server.lock
flock -n 9 || { printf '已有发布任务正在执行。\n' >&2; exit 1; }
[[ "$(git --git-dir="$repo" rev-parse refs/heads/main)" = "$revision" ]] || { printf '只能发布远端 main 的最新提交。\n' >&2; exit 1; }
[[ "$(git --git-dir="$repo" cat-file -t "$revision")" = commit ]]
cd "$app"
git diff --quiet
git diff --cached --quiet
oldrev=$(git rev-parse HEAD)

write_status() {
  # 内容仅为提交号与状态，不写入环境变量、凭据或业务数据。
  local state=$1
  printf '{"state":"%s","revision":"%s","previousRevision":"%s","updatedAt":"%s"}\n' "$state" "$revision" "$oldrev" "$(date -u +%FT%TZ)" > "$status.tmp"
  chmod 644 "$status.tmp"
  mv "$status.tmp" "$status"
}
clean_build() {
  if [[ -n "$build" && "$build" == /opt/example-app-builds/release-* ]]; then
    "$node" -e 'require("node:fs").rmSync(process.argv[1], {recursive:true, force:true})' "$build"
  fi
}
failed() {
  local result=$?
  trap - ERR
  if [[ "$activating" = 1 ]]; then
    systemctl stop zhiqi || true
    for name in .next node_modules; do
      if [[ -d "$backup/$name" ]]; then
        if [[ -e "$app/$name" ]]; then mv "$app/$name" "$backup/failed-$name"; fi
        mv "$backup/$name" "$app/$name"
      fi
    done
    git switch --detach "$oldrev"
    systemctl start zhiqi
  fi
  write_status failed
  clean_build
  printf '发布失败，原版本已保留；修复后可重新执行 npm run deploy。\n' >&2
  exit "$result"
}
trap failed ERR
write_status building
build=$(mktemp -d /opt/example-app-builds/release-XXXXXXXX)
git --git-dir="$repo" archive "$revision" | tar -x -C "$build"
chown -R zhiqi:zhiqi "$build"
chmod 755 "$build"
cd "$build"
# 构建进程不加载生产环境文件，测试只连接专用测试库。
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm ci --include=dev --no-audit --no-fund
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm run format:check
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm run typecheck
if [[ -f /root/.zhiqi-mysql-test.env ]]; then
  TEST_MYSQL_URL=$("$node" --env-file=/root/.zhiqi-mysql-test.env -p 'process.env.TEST_MYSQL_URL || ""')
  export TEST_MYSQL_URL
fi
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build npm test
unset TEST_MYSQL_URL
runuser -u zhiqi -- env HOME=/var/lib/zhiqi-build NODE_ENV=production npm run build
cd "$app"
git fetch "$repo" main
git merge-base --is-ancestor "$oldrev" "$revision"
backup=$(mktemp -d /opt/example-app-release-backups/release-XXXXXXXX)
# 备份仅包含构建产物与依赖；.data 和 .env.local 始终留在原位置。
write_status activating
activating=1
systemctl stop zhiqi
for name in .next node_modules; do
  if [[ -e "$app/$name" ]]; then mv "$app/$name" "$backup/$name"; fi
done
git merge --ff-only "$revision"
mv "$build/.next" "$app/.next"
mv "$build/node_modules" "$app/node_modules"
chown -R zhiqi:zhiqi "$app/.next"
systemctl start zhiqi
healthy=0
for attempt in $(seq 1 20); do
  if curl -fsS http://127.0.0.1:3000/api/status >/dev/null 2>&1; then healthy=1; break; fi
  sleep 1
done
[[ "$healthy" = 1 ]]
activating=0
git --git-dir="$repo" update-ref refs/deployed/main "$revision"
write_status ready
trap - ERR
clean_build
printf '发布完成：%s\n' "$revision"
