# 站点管理 API

管理接口仅在 Web 开放。访问后台数据须同时携带普通会话 `zhiqi_session` 和独立管理员会话 `zhiqi_admin`，两者必须属于同一位当前站点管理员。缺失、过期、无效或账号不匹配时返回 HTTP 401，响应为 `{error, code: "ADMIN_AUTH_REQUIRED"}`。

- `POST /api/admin/login` 接收 `{identifier,password}`，支持账号名或邮箱。成功返回 `{username,adminExpiresAt}`，并分别设置两个 Cookie。密码错误返回 401，密码正确的非管理员账号返回 403，两种情况均不签发会话。
- `POST /api/admin/logout` 撤销当前请求携带的两个会话并清除对应 Cookie，返回 `{ok:true}`。改密或重置密码会撤销该账号的全部会话。使用普通登录接口时，当前请求携带的管理员会话会被撤销。
- `GET /api/status` 通过顶层 `adminAuthenticated` 指明两个会话是否都有效且绑定当前管理员。
- 管理员 Cookie 有效期为 8 小时，使用 `HttpOnly; SameSite=Strict; Path=/`，HTTPS 请求加 `Secure`。两个会话的令牌仅通过 Cookie 传输，数据库保存 SHA-256 摘要。

管理数据接口不返回密码、验证码、原始附件或个人问答。

| 方法 | 路径 | 查询或请求体 | 响应 |
|---|---|---|---|
| GET | `/api/admin/overview` | 无 | `{stats,recentUsers}` |
| GET | `/api/admin/users` | `role=student\|teacher\|admin\|all`、可选 `status`、`q`、`cursor`、`limit` | `{users,nextCursor}` |
| GET | `/api/admin/users/:userId` | 已登录管理员 | `{user}`，包含 `avatarUrl` |
| GET | `/api/admin/avatars` | 可选 `status`、`cursor`、`limit` | `{items,nextCursor}` |
| GET | `/api/admin/avatars/:id/content` | 已登录管理员 | 私有 WebP 预览 |
| POST | `/api/admin/avatars/:id/review` | `{decision:"approve"\|"reject",reason?}` | `{item}` |
| GET | `/api/admin/teams` | 可选 `q`、`cursor`、`limit` | `{teams,nextCursor}` |
| POST | `/api/admin/teachers/:userId/grant` | `{note?}` | `{teacherStatus:"verified",reviewedAt}` |
| POST | `/api/admin/teachers/:userId/revoke` | `{reason?}` | `{teacherStatus:"rejected",reviewedAt}` |

`stats` 包含 `users`、`admins`、`students`、`teachersTotal`、`teachersVerified`、`teachersPending`、`teachersRejected`、`teachersExpired`、`teams`、`competitions`、`notices`、`registeredToday`、`registered7d`。`teams` 只统计未解散队伍。教师状态统计来自认证申请，当前有效教师为已认证或尚未过期的待审核账号。注册统计以北京时间自然日计算，最近七日含当天。存量注册时间使用最早的已有审计、申请或事项时间，缺少历史记录时使用迁移时间。

`recentUsers` 最多十项，字段为 `id,username,role,teacherStatus,createdAt`。`users` 增加 `isAdmin,realName,department,employeeNo,schoolEmail`，`q` 支持用户名、姓名、邮箱和工号。队伍搜索支持队伍名，以及队长和指导教师的姓名、用户名。队伍列表含解散记录，字段为 `id,name,createdAt,dissolvedAt,leader,memberCount,members,teachers,competitions`。两类列表按创建时间倒序，再按 ID 排序，同一筛选条件下使用上一页的 `nextCursor`。默认每页 30 条，上限 100 条。

授权和撤销仅用于已有教师认证申请记录的账号。允许的状态为 `pending`、`rejected`、`expired` 和 `verified`。从未提交教师认证的账号（`teacherStatus: "none"`）调用任一接口时，返回 409 和中文提示，账号的教师状态仍为 `none`。学生需先通过学校邮箱提交教师认证。

授权与撤销记录管理员、时间和动作，并清除原待审核截止日期。对已认证账号重复授权会返回现有结果。撤销时未填写原因会保存默认中文原因。尝试撤销站点管理员会返回 409。原教师申请的分页列表和人工审核端点继续可用。

历史联系方式或身份密文损坏时，列表保留可读记录和其他字段，搜索忽略无法解密的字段。

视觉审核收到的是首帧或第一页经方向校正、居中裁切并去除元数据的 512×512 WebP。管理员可以鉴权预览和人工通过或驳回当前待审头像，预览请求不会改变审核状态。通过可以附备注，驳回必须填写去除首尾空白后 1–1000 字的理由。待审和驳回图不会公开，驳回时清理图片并保留理由和审计。审核写入沿用同源检查，已审核记录返回 409。完整契约见[头像接口](avatar-api.md)。
