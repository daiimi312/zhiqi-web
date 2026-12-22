#!/usr/bin/env bash
# 在源码所在目录部署应用和MySQL；所有运行数据留在Docker卷和本机环境文件中。
set -Eeuo pipefail

# 路径由脚本自身确定，从其他目录运行也不会在错误位置生成配置。
project_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$project_dir"
mode="${1:-start}"
project_name="${ZHIQI_DEPLOY_PROJECT:-zhiqi}"

fail() { printf '\n%s\n' "$1" >&2; exit 1; }
trap 'printf "\n操作在第 %s 行停止。请查看上一条错误，并对照docs/delivery/零基础部署.md排查。\n" "$LINENO" >&2' ERR

# 参数只选择固定操作，项目名只允许Compose支持的字符，不执行传入的任意命令。
case "$mode" in start|status|stop|key) ;; *) fail '用法：bash 一键部署.sh [start|status|stop|key]' ;; esac
[[ "$project_name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || fail '部署项目名格式不正确。'
command -v docker >/dev/null 2>&1 || fail '没有找到Docker。请先完成 docs/delivery/零基础部署.md中的安装Docker步骤。'
docker compose version >/dev/null 2>&1 || fail '缺少Docker Compose插件。请按 docs/delivery/零基础部署.md安装docker-compose-plugin。'
docker info >/dev/null 2>&1 || fail 'Docker 未启动或当前账号无权连接。请启动 Docker Desktop，或在 Linux 使用有 Docker 权限的账号。'
if [[ "$mode" == start ]]; then
  compose_help="$(docker compose up --help)"
  [[ "$compose_help" == *--wait-timeout* ]] || fail 'Compose 插件过旧，请更新到支持 up --wait --wait-timeout 的版本。'
fi
for file in Dockerfile compose.yaml scripts/docker-config.mjs deploy/docker.env.example; do
  [[ -f "$file" ]] || fail "源码不完整，缺少 $file。请复制整个源代码目录。"
done

compose=(docker compose -p "$project_name" --env-file .env.docker)
if [[ "$mode" != start ]]; then
  [[ -f .env.docker ]] || fail '还没有部署配置。请先运行bash 一键部署.sh。'
  case "$mode" in
    status) "${compose[@]}" ps ;;
    stop) "${compose[@]}" stop ;;
    key) "${compose[@]}" exec -T app node deploy/container.mjs setup:token ;;
  esac
  exit 0
fi

if [[ ! -f .env.docker ]]; then
  # 已有同名数据卷但丢失密钥时停止，避免新建密钥导致原数据无法解密。
  old_volumes="$(docker volume ls --filter "label=com.docker.compose.project=$project_name" --format '{{.Name}}')"
  [[ -z "$old_volumes" ]] || fail '发现已有同名数据卷，但缺少.env.docker。请找回原配置文件，不要生成新密钥。'
  printf '\n[1/3] 正在生成本机配置……\n'
  # 本机没有Node.js 24时使用官方Node容器，不要求部署者另外安装Node。
  if command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' >/dev/null 2>&1; then
    node scripts/docker-config.mjs
  else
    (
      config_dir="$(mktemp -d "$project_dir/.zhiqi-config.XXXXXXXX")"
      trap 'rm -rf -- "$config_dir"' EXIT
      mkdir "$config_dir/scripts" "$config_dir/deploy"
      cp scripts/docker-config.mjs "$config_dir/scripts/"
      cp deploy/docker.env.example "$config_dir/deploy/"
      # 只允许 SELinux 重标记这个本次创建的目录。
      mount="$config_dir:/work"
      if [[ "$(uname -s)" == Linux ]]; then mount="$mount:Z"; fi
      docker run --rm --user "$(id -u):$(id -g)" -v "$mount" -w /work node:24-bookworm-slim node scripts/docker-config.mjs
      ln "$config_dir/.env.docker" .env.docker
    )
  fi
else
  # 重复运行只更新程序，始终复用已有的数据库密码和数据加密密钥。
  printf '\n[1/3] 已有配置，继续使用原配置。\n'
fi

# 只读取公开的监听设置；不通过source执行环境文件，不打印数据库或服务密码。
port="$(sed -n 's/^APP_PORT=//p' .env.docker | tail -n 1 | tr -d '\r')"
bind_host="$(sed -n 's/^BIND_HOST=//p' .env.docker | tail -n 1 | tr -d '\r')"
port="${port:-3000}"
bind_host="${bind_host:-127.0.0.1}"
[[ "$port" =~ ^[0-9]{1,5}$ ]] && ((10#$port >= 1 && 10#$port <= 65535)) || fail 'APP_PORT需要填写1至65535之间的端口。'
[[ "$bind_host" == 127.0.0.1 || "$bind_host" == 0.0.0.0 ]] || fail '本脚本支持BIND_HOST=127.0.0.1或0.0.0.0，请按 docs/delivery/零基础部署.md修改。'
export APP_PORT="$port" BIND_HOST="$bind_host"
"${compose[@]}" config --quiet
printf '\n[2/3] 正在构建并启动，首次运行需要下载依赖，请等待……\n'
"${compose[@]}" up -d --build --wait --wait-timeout 300

# 健康检查通过后再检查实际业务接口，不把容器启动当作网站已经就绪。
setup_required="$("${compose[@]}" exec -T app node -e "fetch('http://127.0.0.1:3000/api/status',{signal:AbortSignal.timeout(10000)}).then(async r=>{if(!r.ok)throw Error('status');console.log((await r.json()).setupRequired===true?'true':'false')}).catch(()=>process.exit(1))")"
printf '\n[3/3] 网站已经启动。\n本机访问：http://127.0.0.1:%s\n' "$port"
if [[ "$bind_host" == 127.0.0.1 ]]; then
  printf '远程服务器：按 docs/delivery/零基础部署.md的SSH转发步骤打开；当前端口只允许服务器本机连接。\n'
else
  printf '局域网访问：http://服务器IP:%s；公开访问请继续配置HTTPS。\n' "$port"
fi
if [[ "$setup_required" == true ]]; then
  printf '\n首次初始化，请复制下面的部署密钥到网页；随后设置自己的账号及模型API。\n'
  "${compose[@]}" exec -T app node deploy/container.mjs setup:token
else
  printf '\n已有账号，直接使用原账号登录，无需重新初始化。\n'
fi
printf '\n查看状态：bash 一键部署.sh status\n停止服务：bash 一键部署.sh stop\n'
