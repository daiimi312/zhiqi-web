# 知期 ZHIQI

校园通知行动助手。每个人使用独立账号整理通知、核对要求、安排待办，并从回答回查原文。

## 功能

- 用户名或邮箱登录；用户名不区分大小写且不可重复。
- 注册、退出、修改密码、验证码重置密码与找回用户名。邮箱发送服务独立配置。
- 个人条件支持学校、专业、学历、学习形式、学籍、年级和团队信息；按账号加密保存。资格核对区分符合、不符合、缺少信息和人工确认，条件或通知更新后原结论失效。
- 通知可以重新整理；已确认字段和待办状态保留，无法回查的模型结果不纳入结论。
- MySQL 保存账号、会话和事项。接口逐项检查事项所属用户，资料与文件不会跨账号读取。
- 密码以随机盐和 scrypt（N=32768、r=8、p=3）保存哈希；会话令牌只保存摘要，验证码使用带密钥摘要并限制尝试次数、有效期和重复使用。
- 通知、索引、上传文件和联系方式以 AES-256-GCM 加密保存，加密密钥通过服务器环境提供。
- PDF、扫描 PDF、PNG/JPEG、TXT、粘贴正文与公开网页导入。PDF 不设页数或总文字数上限，单文件最大 20 MB；长文分批处理并保留原始页码。
- 博学谷公开赛道网页通过其公开正文接口读取；其他网页提取可公开访问的正文，保留快照和链接。每次连接校验公网地址并固定 DNS 结果，阻止内网读取。
- DeepSeek Flash 结构化提取、带来源问答、可选向量检索。结构化请求关闭思考模式，遇到空结果或输出截断时重试。
- AI 整理失败时保留通知，以明确标注的基础提取结果呈现，并说明失败原因。不存在索引的旧事项会从原文重建检索索引。
- Function Calling 通知核对工作流：原文检索、个人资格核对、日期核对、待办草稿；用户采用后才写入清单，重复采用不重复创建。
- SSE 真实流式回答、公开处理步骤、停止生成；问答组件按需加载。
- 待办生成、编辑、确认、完成状态与 ICS 导出；最近事项可直接删除，并有确认提示。

## 运行与配置

需要 Node.js 24、MySQL 8，以及 Poppler、Tesseract 简体中文和英文识别包。生产环境必须使用 MySQL，本地开发和测试可使用 SQLite 适配器。

```sh
npm ci
cp .env.example .env.local
npm run dev
```

生产环境在 `.env.local` 中设置 `DATABASE_URL`、`DATA_ENCRYPTION_KEY`、`AI_API_KEY`。数据库连接示例为 `mysql://应用用户:密码@127.0.0.1:3306/zhiqi`，密码含特殊字符时需要 URL 编码。MySQL 仅监听环回地址，应用数据库用户不具备全局管理权限。

`DATA_ENCRYPTION_KEY` 是 32 随机字节的十六进制编码。必须妥善保管并与数据一起备份；更改或丢失后无法解密已有资料。密钥和数据库密码不得提交 Git。服务器环境文件为 root:zhiqi、0640，上传目录只对应用用户开放。

默认模型接口为 `https://api.deepseek.com/v1`，模型标识为 `deepseek-flash`。该服务默认开启思考模式，应用的通知提取与普通问答显式关闭思考模式。`AI_VISION_MODEL` 可选；未配置时使用 Tesseract 识别图片。

向量检索独立配置 `EMBEDDING_BASE_URL`、`EMBEDDING_MODEL`、`EMBEDDING_API_KEY`，未配置时使用中文/英文 BM25 检索及模型查询改写。长文向量请求按批次提交。

## 邮箱验证

生产环境已接入阿里邮箱 `exampleuser@example.com`，使用 SSL SMTP 465 端口及独立客户端安全密码。域名 MX、SPF 已配置；仅发件账号获准使用三方客户端，并强制使用安全密码。配置格式如下，邮箱和密码中的特殊字符必须进行 URL 编码：

```dotenv
SMTP_URL=smtps://URL编码后的邮箱:URL编码后的专用密码@smtp.qiye.aliyun.com:465
MAIL_FROM=exampleuser@example.com
ALLOW_UNVERIFIED_REGISTRATION=0
```

网站已要求新注册用户验证邮箱，支持通过邮箱验证码找回用户名和重置密码。生产验收已完成真实邮件收取、验证码校验、错误码拒绝、验证码防重放及用户名找回；`exampleuser` 账号的邮箱已验证。

凭据只保存在服务器私有环境配置中，不写入源码、客户端或日志。迁移前已存在的未验证账号可通过邮箱找回流程证明邮箱所有权。`ALLOW_UNVERIFIED_REGISTRATION=1` 仅用于明确需要的本地调试，不用于当前生产部署。

SMTP 开通后，对该邮箱渠道的新注册将要求验证码，不会因上述临时开关而跳过验证。验证码有效期 10 分钟，发送间隔 60 秒，每个挑战最多 5 次验证尝试。

## 服务器与 HTTPS

生产目录 `/opt/example-app`，systemd 服务 `zhiqi` 以独立用户运行在 `127.0.0.1:3000`，Nginx 反向代理。外网 SSH 2091 映射至内网 22，HTTP 5674 映射至内网 80。

当前入口为 `http://example.com:5674`，尚未配置公网 HTTPS。上述加密指密码哈希与数据静态加密，HTTP 不提供传输加密。正式公开多人使用应为公网入口配置有效 TLS 证书；HTTPS 下应用自动为会话 Cookie 添加 Secure。

```sh
npm run build
systemctl restart zhiqi
systemctl status zhiqi mysqld nginx
```

更新时保留 `.env.local`、`.data` 与 MySQL 数据。回滚源码时需要同时回滚相应数据格式，不能让旧 SQLite 版本读取已加密文件。

## 旧版本迁移

先停止应用。`scripts/migrate-mysql.ts` 将原 SQLite 中的事项与上传文件迁入指定用户，保留原始 ID、时间、确认内容和待办状态，并修复缺失索引。首次迁移使用原工作空间访问码作为 `exampleuser` 账号的初始密码，登录后可以在左下角修改。

脚本从服务器环境读取 `DATABASE_URL`、`DATA_ENCRYPTION_KEY`、`ACCESS_CODE`（或 `LEGACY_OWNER_PASSWORD`），要求通过 `MIGRATION_BACKUP_DIR` 指定独立备份目录。可选 `LEGACY_OWNER_USERNAME` 和 `LEGACY_OWNER_CONTACT` 指定归属，默认 `exampleuser` / `exampleuser@example.com`。

```sh
node --env-file=.env.local --experimental-strip-types scripts/migrate-mysql.ts
```

迁移前生成加密数据库、加密文件与加密清单备份；事务及文件核对通过后移除活动目录的旧明文 SQLite。失败时恢复旧文件。应用停止后可使用同一环境与备份目录执行 `scripts/migrate-mysql.ts --restore` 恢复旧 SQLite 与文件，再切回旧版本及原环境文件。

## 验证

```sh
npm run typecheck
npm test
npm run build
node scripts/smoke.mjs
```

`tests/accounts.test.ts` 覆盖密码哈希、加密完整性、用户名冲突、验证码绑定/失效/重放/限速、会话注销、密码重置和跨用户访问保护。默认使用临时 SQLite；服务器验证通过 `TEST_MYSQL_URL` 指向独立的 `_test` 数据库，并额外验证加密迁移与回滚。测试邮箱传输为内存适配器，不向真实联系人发送邮件。

接口烟雾测试使用 `TEST_USERNAME`、`TEST_PASSWORD` 和可选 `TEST_BASE_URL`，验证后会删除自行创建的临时事项，不删除已有资料。

## 第三方组件

Next.js、React、Lucide、Zod、mysql2、Nodemailer、Cheerio 与 ipaddr.js 提供相应应用接口；Poppler 和 Tesseract 负责 PDF 与 OCR。许可见各依赖发行包。

评分对应和当前交付边界见 [评分验收](docs/评分验收.md)。

本次资格核对、真实通知与响应式验收详见 [完整验收记录](docs/完整验收-20261112.md)。
