#!/bin/bash
# 此文件由 root 安装到 /usr/local/libexec/zhiqi-git-command。
# SSH 专用密钥只能读写一个仓库、查询发布状态或发布指定提交，不能执行任意命令。
# 任意命令失败或读取未定义变量时立即结束，不能继续执行后续发布命令。
set -eu
# SSH 传入命令只能逐项匹配白名单，不交给 shell 任意求值。
case "${SSH_ORIGINAL_COMMAND:-}" in
  "git-upload-pack '/srv/git/example-app.git'"|"git-upload-pack /srv/git/example-app.git")
    # 只允许拉取这个固定项目仓库。
    exec /usr/bin/git-upload-pack /srv/git/example-app.git ;;
  "git-receive-pack '/srv/git/example-app.git'"|"git-receive-pack /srv/git/example-app.git")
    # 只允许推送到固定仓库，接收钩子还会检查分支和文件。
    exec /usr/bin/git-receive-pack /srv/git/example-app.git ;;
  "zhiqi-status")
    # 状态查询只输出发布状态文件，不读取环境配置或业务资料。
    exec /usr/bin/cat /var/lib/example-deploy/status.json ;;
  *)
    # 发布参数只能是完整提交 SHA，禁止附带其他命令或路径。
    if [[ "${SSH_ORIGINAL_COMMAND:-}" =~ ^example-deploy\ ([a-f0-9]{40})$ ]]; then
      # 仅调用管理员安装的固定发布入口，不能任意提升权限。
      exec /usr/bin/sudo -n /usr/local/sbin/example-deploy-revision "${BASH_REMATCH[1]}"
    fi
    # 其他命令统一拒绝，并将说明写到错误输出。
    printf 'This key only supports the project Git repository and release commands.\n' >&2
    # 拒绝请求以失败状态结束，不能回退到交互终端。
    exit 1 ;;
esac
