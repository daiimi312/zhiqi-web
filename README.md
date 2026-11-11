# 知期 ZHIQI

校园通知行动助手。上传通知后，核对资格、材料与时间，点击引用查看原文，确认待办后导出日历。

## 当前功能

- PDF、扫描 PDF、PNG/JPEG、UTF-8 文本、粘贴正文和公开网页 URL 导入。
- 网页导入：服务器读取正文后交给 DeepSeek，保存正文快照、最终来源链接与抓取时间；跳转逐次校验，拒绝内网地址。仅支持标准 HTTP/HTTPS 端口，最多 4 MB、8 万字、25 秒；登录、验证码、纯动态页面及网页内附件/图片需改用粘贴或上传。
- 文件保留、中文 OCR、逐页正文、原始 PDF 或图片预览。PDF 不设页数或总文字数上限，长文按批次整理并保留真实页码；单文件仍为 20 MB，扫描文件与长文处理耗时随内容增加。
- 结构化提取、字段修改确认、不同通知的同类时间差异提示。
- DeepSeek 兼容接口、引用校验、关键词检索，以及可选 Embedding 混合检索。
- 规则提取和原文检索可在模型配置之前使用，界面显示实际处理模式。
- 待办生成、编辑、确认、完成状态保存与标准 ICS 导出。
- SQLite 持久化、重复文件检查、任务重复生成保护、可选工作空间访问码。

## 运行

需要 Node.js 24、poppler-utils、Tesseract 及简体中文和英文识别包。

Rocky Linux 可安装解析组件。

```sh
dnf install poppler-utils tesseract tesseract-langpack-chi_sim tesseract-langpack-eng
```

macOS 可以使用 Homebrew 的 poppler、tesseract 和 tesseract-lang。

```sh
npm ci
cp .env.example .env.local
npm run dev
```

开发地址为终端显示的本机 URL。生产运行使用 `npm run build` 和 `npm start`。

## 模型配置

在 `.env.local` 中设置以下值，并重启应用。密钥仅由服务端读取。

```dotenv
AI_BASE_URL=https://api.deepseek.com/v1
AI_MODEL=deepseek-flash
AI_API_KEY=填写自己的密钥
```

`AI_MODEL` 可以根据账户可用模型修改。基础 OCR 使用本机 Tesseract。设置 `AI_VISION_MODEL` 后，图片识别可切换为支持视觉输入的兼容模型。

语义检索需额外配置 `EMBEDDING_BASE_URL`、`EMBEDDING_MODEL`、`EMBEDDING_API_KEY`。DeepSeek 文本问答配置与 Embedding 配置独立。

`ACCESS_CODE` 用于保护单用户工作空间。设置后，访问者先输入访问码，通过 HttpOnly 会话 Cookie 访问资料。

## 服务器部署

本次部署目录为 `/opt/example-app`。应用由独立的 `zhiqi` 用户运行，systemd 服务名为 `zhiqi`，监听 `127.0.0.1:3000`。Nginx 在 80 端口反向代理。

项目中的 `deploy/zhiqi.service` 与 `deploy/nginx.conf` 保存本次使用的服务配置。示例完整 Nginx 配置适合新安装的服务器，已有网站应将对应 server 配置合并到现有配置中。

本次用户提供的路由映射为外网 2091 至 SSH 22、外网 5674 至 HTTP 80。公网访问地址为 `http://example.com:5674`，实际可达性以部署后的验证为准。

```sh
systemctl status zhiqi nginx
systemctl restart zhiqi
journalctl -u zhiqi -n 50
```

资料保存于 `.data/zhiqi.sqlite` 和 `.data/uploads/`。备份时先停止应用或使用 SQLite 在线备份，再复制数据库与上传目录。更新代码时保留 `.env.local` 和 `.data/`。

## 验证

```sh
npm run typecheck
npm test
npm run build
node scripts/smoke.mjs
```

烟雾测试默认访问 `http://127.0.0.1:3000`。可通过 `TEST_BASE_URL` 指定运行地址，启用访问码时从进程环境传入 `ACCESS_CODE`。

单元测试覆盖日期精度、跨年与无效日期、引用页码、任务幂等、ICS 时区、全天事件、中文折行与换行注入。接口测试覆盖创建、来源、待办确认与更新、导出、未知问题、文件上传、重复检测、文件读取与清理。

## 当前验证边界

2026 年 11 月 11 日，类型检查、生产构建、6 项核心单元测试与完整接口烟雾测试通过。外网端点实测完成中文 PNG OCR、扫描 PDF OCR 和文本 PDF 提取，服务重启后验证了资料持久化。

DeepSeek 文本提取与带来源问答已使用服务器密钥完成实测。规则模式按明确关键词与日期整理内容，日期缺少年份或同一句出现多个完整日期时交由用户核对。扫描文字识别效果取决于图像质量。实际比赛资料请以官方通知为准，内置资料清晰标注为演示数据。

## 第三方组件

Next.js 与 React 提供 Web 应用框架，Lucide 提供图标，Zod 校验数据，SQLite 保存工作空间。PDF 解析使用 Poppler，中文 OCR 使用 Tesseract。字体优先使用 Noto Sans SC，并提供系统字体回退。项目使用这些组件的公开接口，具体许可见各依赖发行包。
