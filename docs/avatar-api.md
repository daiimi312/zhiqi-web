# 知期头像接口

上传成功即替换当前头像并进入待审。自有资料进入 `pending`，其他页面立即回退到默认头像。只有 DeepSeek 专用审核入口明确批准当前待审记录后，才会出现新的公开头像 URL。驳回后保留本人可见原因，删除图片。账号进入注销冷静期后立即隐藏头像。

## Web 与小程序

| 方法 | Web（Cookie） | 小程序（用户 Bearer） | 响应 |
| --- | --- | --- | --- |
| GET | `/api/status` | `/api/mobile/status` | 活跃登录账号的 `user.avatar` |
| GET | `/api/account/avatar` | `/api/mobile/account/avatar` | `{ avatar }` |
| POST | `/api/account/avatar` | `/api/mobile/account/avatar` | 201，`{ avatar }` |
| GET | `/api/account/avatar/preview` | `/api/mobile/account/avatar/preview` | 当前本人待审图片，禁止缓存 |
| GET | `/api/avatars/:id` | 同左 | 已通过的图片，无需会话 |

`avatar` 为 `{ status, url, note, submittedAt? }`。初态为 `{ "status": "none", "url": null, "note": null }`。`status` 可为 `none`、`pending`、`approved`、`rejected`。`url` 仅在 `approved` 有值，`note` 为驳回理由或通过备注，其余为 null。`submittedAt` 为毫秒时间戳，仅有记录时返回。未登录或注销冷静期使用原状态契约。名册、学生查找、队伍成员和队长、管理员用户和教师工作台 DTO 使用 `avatarUrl: string | null`，沿用原有人员数据授权。小程序将相对 URL 拼接已配置的 HTTPS API 域名，直接用于图片加载。

上传使用 `multipart/form-data` 单个 `file`。每边 64 到 4096 像素，最多 16,777,216 像素，文件最多 5 MiB。接受非动画 JPEG、PNG、WebP，重新编码为最长边 1024 像素以内的 WebP 并去除元数据。使用默认头像表示 `url: null`，本人待审预览用鉴权请求，并在上传后重新获取。Web 写入沿用同源检查。学生与已认证教师可以上传，已配置组织时需完成身份资料。管理员和待认证教师禁止上传。

每个账号每 60 秒最多 1 次、每 24 小时最多 5 次上传请求，校验失败也会计入限额。审核接口每个审核身份每 60 秒最多 120 次请求。达到限额时按 `Retry-After` 秒数重试。

## 管理员与 DeepSeek 审核

| 操作 | 管理员 Cookie | DeepSeek 专用 Bearer |
| --- | --- | --- |
| 队列 | GET `/api/admin/avatars` | GET `/api/reviewer/avatars` |
| 私有图片 | GET `/api/admin/avatars/:id/content` | GET `/api/reviewer/avatars/:id/content` |
| 审核 | POST `/api/admin/avatars/:id/review`（仅驳回） | POST `/api/reviewer/avatars/:id/review` |

队列参数 `status=pending|approved|rejected`（默认 pending）、`limit`（默认 25，范围 1–100）、`cursor`。返回 `{ items, nextCursor }`，用 `nextCursor` 加载下一页，null 表示结束。条目为 `{ id, userId, username, realName, status, submittedAt, reviewedAt, reviewerName, reviewReason, previewUrl }`。未审核的审核字段为 null。可预览的条目返回对应审核鉴权 URL，已无图片时返回 null。列表和私有图片禁止缓存。

管理员用户列表 GET `/api/admin/users` 和单用户详情 GET `/api/admin/users/:userId` 返回同样的用户字段，分别用 `{ users, nextCursor }` 和 `{ user }` 包装。每个用户对象包含 `avatarUrl`。

请求体为 `{ decision: "approve" | "reject", reason?: string }`，驳回要求去除首尾空白后 1–1000 字，通过备注可省略。成功返回 `{ item }`。仅当前 pending 可审核，刷新队列后重试过期项目。管理员驳回审计归管理员本人。专用审核归服务端配置身份，审核人仍需明确发出审核请求。专用凭据缺失或错误返回 401。DeepSeek 凭据只用于服务端专用审核进程或实际审核者，不可置入前端、查询参数、图片 URL 或日志。

## 错误和缓存

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | 表单、队列参数、审核决定或理由无效 |
| 401 | `UNAUTHORIZED` | 头像账号会话无效或专用审核未授权 |
| 401 | `ADMIN_AUTH_REQUIRED` | 管理员会话缺失或无效 |
| 403 | `AVATAR_FORBIDDEN` | 账号权限不足或管理员尝试批准 |
| 404 | `NOT_FOUND` | 图片不存在、已替换、已撤销或不可见 |
| 409 | `AVATAR_REVIEW_CONFLICT` | 当前记录已经审核 |
| 413 | `AVATAR_TOO_LARGE` | 上传超过 5 MiB |
| 415 | `AVATAR_UNSUPPORTED_FORMAT` | 格式不支持或声明与实际不一致 |
| 422 | `AVATAR_INVALID_IMAGE` | 损坏、动画或尺寸不合规 |
| 429 | `AVATAR_RATE_LIMITED` | 超过请求限额 |
| 503 | `AVATAR_BUSY` | 图片处理繁忙，请稍后重试 |

头像业务错误含 `{ error, code }`，`error` 为中文文案。沿用站点会话、注销及同源拒绝响应。公开头像返回 MIME、`X-Content-Type-Options: nosniff` 和 ETag，每次读取均需重验证。旧 URL 在替换或注销后返回同样的 404。

## 配置与隐私

在后端环境配置独立随机的 `AVATAR_REVIEW_TOKEN`。同一凭据通过 `Authorization: Bearer …` 由服务端专用审核进程或实际审核者提交。`AVATAR_REVIEWER_NAME` 指定审计显示名，默认 DeepSeek。留空 token 会关闭专用审核，上传继续进入 pending。普通管理员通过自己的会话驳回，审计保存管理员账号和用户名。

净化后的文件位于 `DATA_DIR/uploads/avatars`。文件采用随机名称，由 API 检查记录后读取。替换立即撤销旧图片，驳回后保留状态、原因和审计。注销冷静期隐藏头像，最终注销删除头像记录、文件和该账号的头像审计。待删除文件由持久化队列重试处理。

头像专项测试默认使用临时 SQLite。可在新建的独立 MySQL 测试库上设置 `AVATAR_TEST_MYSQL_URL` 并运行 `node --experimental-strip-types --test tests/avatar.test.ts`。测试仅接受 `127.0.0.1` 的连接配置，库名须符合 `avatar_*_test`，测试结束后可删除该测试库。
