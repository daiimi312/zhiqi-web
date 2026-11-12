#!/bin/bash
# 此文件由 root 安装到 /usr/local/libexec/zhiqi-git-command。
# SSH 专用密钥只能读写一个仓库、查询发布状态或发布指定提交，不能执行任意命令。
set -eu
case "${SSH_ORIGINAL_COMMAND:-}" in
  "git-upload-pack '/srv/git/example-app.git'"|"git-upload-pack /srv/git/example-app.git")
    exec /usr/bin/git-upload-pack /srv/git/example-app.git ;;
  "git-receive-pack '/srv/git/example-app.git'"|"git-receive-pack /srv/git/example-app.git")
    exec /usr/bin/git-receive-pack /srv/git/example-app.git ;;
  "zhiqi-status")
    exec /usr/bin/cat /var/lib/deploy-server/status.json ;;
  *)
    if [[ "${SSH_ORIGINAL_COMMAND:-}" =~ ^deploy-server\ ([a-f0-9]{40})$ ]]; then
      exec /usr/bin/sudo -n /usr/local/sbin/deploy-server-revision "${BASH_REMATCH[1]}"
    fi
    printf 'This key only supports the project Git repository and release commands.\n' >&2
    exit 1 ;;
esac
