# 依赖与构建分层，修改业务代码时复用已安装的依赖。
FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 只复制构建所需源码；不读取主机环境文件、账号或上传资料。
FROM dependencies AS builder
COPY next.config.ts tsconfig.json ./
COPY app ./app
COPY lib ./lib
COPY public ./public
RUN DOCKER_BUILD=1 npm run build

# 页面构建会内联部分依赖；终端维护命令仍需完整的生产依赖，不能只依赖页面追踪结果。
FROM dependencies AS production-dependencies
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund

# 运行镜像包含 PDF、简体中文和英文 OCR，不需要在部署主机安装解析工具。
FROM node:24-bookworm-slim AS runtime
# 构建时可选择 Debian 镜像站；APT 继续使用镜像内的 Debian 官方签名密钥验证软件包。
ARG DEBIAN_MIRROR=deb.debian.org
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/app/.data
# slim 基础镜像尚未安装系统 CA：先使用同一官方 Node 镜像内置的根证书引导 HTTPS，再由 Debian 证书包接管。
RUN node -e "const fs=require('fs');fs.mkdirSync('/etc/ssl/certs',{recursive:true});fs.writeFileSync('/etc/ssl/certs/ca-certificates.crt',require('tls').rootCertificates.join('\n'))" \
    && sed -i "s|http://deb.debian.org|https://${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=2 -o Acquire::https::Timeout=30 update \
    && apt-get install -y --no-install-recommends ca-certificates poppler-utils tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
# 维护命令复用业务模块和镜像内依赖，与页面使用同一套加密及权限逻辑。
COPY --chown=node:node lib ./lib
COPY --chown=node:node scripts/setup.mjs scripts/check-mail.mjs scripts/check-model.mjs ./scripts/
COPY --chown=node:node deploy/container.mjs ./deploy/container.mjs
RUN mkdir -p /app/.data /app/.next/cache \
    && chown -R node:node /app/.data /app/.next/cache
USER node
EXPOSE 3000
# 状态接口实际读取数据库，不能仅用进程存活代替应用就绪。
HEALTHCHECK --interval=15s --timeout=10s --start-period=30s --retries=5 \
    CMD node -e "fetch('http://127.0.0.1:3000/api/status',{signal:AbortSignal.timeout(8000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "deploy/container.mjs"]
CMD ["start"]
