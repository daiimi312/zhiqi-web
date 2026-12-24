# 知期头像接口

上传保存后替换当前头像并进入待审。服务器在事务外尝试视觉模型审核，上传响应返回当时的当前状态。通过后显示公开头像，驳回后显示默认头像和原因。待审时普通展示位使用默认头像，本人和审核管理员可以私下预览。账号进入注销冷静期后立即隐藏头像。

## Web 与小程序

| 方法 | Web（Cookie） | 小程序（用户 Bearer） | 响应 |
| --- | --- | --- | --- |
| GET | `/api/status` | `/api/mobile/status` | 活跃登录账号的 `user.avatar` |
| GET | `/api/account/avatar` | `/api/mobile/account/avatar` | `{ avatar }` |
| POST | `/api/account/avatar` | `/api/mobile/account/avatar` | 201，`{ avatar, uploadIsCurrent }` |
| GET | `/api/account/avatar/preview` | `/api/mobile/account/avatar/preview` | 当前本人待审图片，禁止缓存 |
| GET | `/api/avatars/:id` | 同左 | 已通过的图片，无需会话 |

`avatar` 为 `{ status, url, note, submittedAt? }`。初态为 `{ "status": "none", "url": null, "note": null }`。`status` 可为 `none`、`pending`、`approved`、`rejected`。`url` 仅在 `approved` 有值，`note` 为驳回理由或通过备注，其余为 null。`submittedAt` 为毫秒时间戳，仅有记录时返回。未登录或注销冷静期使用原状态契约。名册、学生查找、队伍成员和队长、管理员用户和教师工作台 DTO 使用 `avatarUrl: string | null`，沿用原有人员数据授权。小程序将相对 URL 拼接已配置的 HTTPS API 域名，直接用于图片加载。

上传使用 `multipart/form-data` 中一个 `file`。服务器按 Sharp 实际能解码的栅格内容识别，常见格式包括 JPEG、PNG、WebP、GIF、AVIF、TIFF。HEIC 是否可读取决于安装构建的 HEVC 解码能力。采用首帧或第一页，校正 EXIF 方向后居中方裁成 512×512，再编码为去除元数据的 WebP。SVG、网页和无法解码的内容会返回中文错误。上传没有每账号的分钟或每日配额。

Web 选图后本地预览方图并自动提交。浏览器无法处理的原图由服务器尝试解码。小程序在「我的」用临时图片填满预览框，选图后自动提交，遇到传输或解码资源边界时尝试用微信生成压缩副本。仅在本次上传仍是当前记录时（`uploadIsCurrent: true`）保留小程序的待审临时预览。本人待审预览接口要求正在登录且可访问该账号，响应为 `private, no-store`。Web 发送 `X-Zhiqi-Avatar-Owner` 绑定发起操作的账号，和已认证账号不一致时返回 403。Web 写入沿用同源检查。学生与已认证教师可以上传，已配置组织时需完成身份资料。

仓库 Nginx 模板的整个请求上限为 22 MiB（含 multipart 开销），实际入口可能另有限制。头像服务的 multipart 安全边界为 32 MiB，每个进程同时接收或处理最多两张，Sharp 的首帧解码保护为 128 Mi 像素并设有处理超时。本地裁切的 Web 请求通常远低于传输边界。必须上传原图时，能否通过取决于入口、微信平台和服务端解码能力。这里走 Next.js Route Handler，Server Actions 的正文大小配置不参与此路径。管理员审核接口每账号每 60 秒最多 120 次请求，达到限额时按 `Retry-After` 秒数重试。

## 管理员人工复核

| 操作 | 管理员双 Cookie 会话 |
| --- | --- |
| 队列 | GET `/api/admin/avatars` |
| 私有图片 | GET `/api/admin/avatars/:id/content` |
| 审核 | POST `/api/admin/avatars/:id/review` |

队列参数 `status=pending|approved|rejected`（默认 pending）、`limit`（默认 25，范围 1–100）、`cursor`。返回 `{ items, nextCursor }`，用 `nextCursor` 加载下一页，null 表示结束。条目为 `{ id, userId, username, realName, status, submittedAt, reviewedAt, reviewerName, reviewReason, previewUrl }`。未审核的审核字段为 null。可预览的条目返回对应审核鉴权 URL，已无图片时返回 null。列表和私有图片禁止缓存。

管理员用户列表 GET `/api/admin/users` 和单用户详情 GET `/api/admin/users/:userId` 返回同样的用户字段，分别用 `{ users, nextCursor }` 和 `{ user }` 包装。每个用户对象包含 `avatarUrl`。

请求体为 `{ decision: "approve" | "reject", reason?: string }`，驳回要求去除首尾空白后 1–1000 字，通过备注可省略。成功返回 `{ item }`。仅当前 pending 可审核，若已审核则返回 409，若记录已替换或不可见则返回 404。管理员人工审核记录账号、用户名和时间，自动审核记录为视觉模型。历史系统审核记录保留。

## 错误和缓存

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | 表单、队列参数、审核决定或理由无效 |
| 401 | `UNAUTHORIZED` | 头像账号会话无效 |
| 401 | `ADMIN_AUTH_REQUIRED` | 管理员会话缺失或无效 |
| 403 | `AVATAR_FORBIDDEN` | 账号无权上传，或当前会话已切换 |
| 404 | `NOT_FOUND` | 图片不存在、已替换、已撤销或不可见 |
| 408 | `AVATAR_UPLOAD_TIMEOUT` | 原图未能在请求接收时限内传完 |
| 409 | `AVATAR_REVIEW_CONFLICT` | 当前记录已经审核 |
| 413 | `AVATAR_TRANSPORT_LIMIT` | 原图超过头像服务的请求接收容量，入口也可能独立返回 413 |
| 415 | `AVATAR_UNSUPPORTED_FORMAT` | 无法识别为可解码的栅格图片 |
| 422 | `AVATAR_INVALID_IMAGE` | 图片无法完整解码 |
| 422 | `AVATAR_DECODE_LIMIT` | 原图超过解码资源或处理时间边界 |
| 429 | `AVATAR_RATE_LIMITED` | 超过管理员审核请求限额 |
| 503 | `AVATAR_BUSY` | 图片处理繁忙，请稍后重试 |

头像业务错误含 `{ error, code }`，`error` 为中文文案。沿用站点会话、注销及同源拒绝响应。公开头像返回 MIME、`X-Content-Type-Options: nosniff` 和 ETag，每次读取均需重验证。旧 URL 在替换或注销后返回同样的 404。

## 配置与隐私

在站点管理员的「模型配置」中保存供应商、接口基础地址、API Key 和支持图像输入的视觉模型名称。未保存站点配置时，沿用现有 `AI_PROVIDER`、`AI_BASE_URL`、`AI_API_KEY` 和 `AI_VISION_MODEL` 环境配置。自动审核要求显式配置 Key 和视觉模型。普通对话模型不参与审核。

服务器向所配置的外部服务发送净化后的方形 WebP 和内容规范提示词，请求不附带账号、身份、原文件名或其他用户记录。模型审核最多约 20 秒，每个服务器进程最多同时审核四张。未配置、繁忙、接口错误、超时或输出不合规时保留 pending，由管理员处理。模型驳回原因仅使用固定中文类别。审计不保留上游请求、密钥或原始回复。旧专用 Bearer 接口已移除。

净化后的文件位于 `DATA_DIR/uploads/avatars`。文件采用随机名称，由 API 检查记录后读取。替换立即撤销旧图片，驳回后保留状态、原因和审计。注销冷静期隐藏头像，最终注销删除头像记录、文件和该账号的头像审计。待删除文件由持久化队列重试处理。

头像专项测试默认使用临时 SQLite。可在新建的独立 MySQL 测试库上设置 `AVATAR_TEST_MYSQL_URL` 并运行 `node --experimental-strip-types --test tests/avatar.test.ts`。测试仅接受 `127.0.0.1` 的连接配置，库名须符合 `avatar_*_test`，测试结束后可删除该测试库。

本机安装 Chrome 和 Playwright 后先运行 `npm run build`，把 `AVATAR_TEST_MYSQL_URL` 指向另一新建的回环测试库，再运行 `node scripts/accept-avatar-browser.mjs`。也可以传入现有 Playwright 包的 `index.mjs` 路径。浏览器验收启动回环 Next.js，使用合成图片和本地人工审核测试待审、通过、驳回和账号切换。
