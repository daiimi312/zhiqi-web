# 小程序端 v2 API 契约草案

教师认证使用 `POST /api/mobile/auth/code`（用途 `teacher-register`）、`POST /api/mobile/auth/register-teacher` 和 `POST /api/mobile/teacher/apply`。注册成功返回 201、认证状态、截止时间及 `token`、`expiresIn`。`GET /api/mobile/status` 返回教师认证状态、截止时间和驳回原因。管理员审核仅通过 Web 提供。状态和请求字段见 [教师邮箱认证与审核 API](teacher-auth-api.md)。

## 1. 兼容与鉴权约定

- 请求前缀为 `/api/mobile`。以下路径均相对于此前缀；例如 `GET /workspaces` 的完整路径是 `GET /api/mobile/workspaces`。
- 现有登录、状态、事项、导入、原文页、个人资料与隐私接口保持现状和响应兼容。v2 只新增精确白名单路由，不改变 Web API 路径及 DTO。
- 登录后使用 `Authorization: Bearer <64位十六进制会话令牌>`。令牌只映射到服务端会话；不接受请求体中的 `userId`、`ownerId`、`teacherId` 或 `memberId` 作为权限依据。身份和权限从会话及 membership 关系表推导。
- 移动端没有原生 PATCH：JSON 更新用 `POST` 并加 `X-Zhiqi-Method: PATCH`。服务端校验该头只能与 POST 同用；字段仍按对应 PATCH 契约严格校验。
- 上传用 `wx.uploadFile`，携带 Bearer 头及 multipart 字段；下载用 `wx.downloadFile` 携带 Bearer 头。文件不得经临时公开 URL 暴露。
- 业务 JSON 响应 `Cache-Control: private, no-store`。越权、跨账号、已退出成员、教师跨班/跨通知均返回统一 404，不泄露资源是否存在。
- 现有错误 envelope 为 `{ "error": "..." }`；状态码：400 参数/方法错误，401 未登录或令牌失效，403 请求来源不符，404 不存在或无权访问，413 超限，503 未配置服务或意外服务故障。重复领取等幂等操作可返回 200。

## 2. 原有移动端接口（保持兼容）

保持现有 `/status`、`/privacy`、`/profile`、`/auth/*`、`/workspaces`、`/workspaces/:id`、`/workspaces/:id/imports`、`/workspaces/:id/pages/:documentId?page=N` 等路径、请求体及行为不变。既有 `/workspaces` 列表/详情继续移除消息历史；列表不返回原文页全文，原文分页仍需单独请求。原文页返回 `{ document: { id, name, mime, mode, createdAt, pageCount }, page, text }`，只返回请求页文本，不返回 `path` 或完整 `pages` 数组；owner/member 可读，跨账号、非成员统一 404。小程序原有页面和登录令牌存储流程保持可用。

## 3. P0 来源核验与材料缺口

### 来源核验（owner only）

| 方法 | 路径 | 入参 | 成功响应 |
|---|---|---|---|
| GET | `/workspaces/:workspaceId/verification` | 无 | `{ reports: VerificationReport[] }`，每个文档仅保留最新报告 |
| POST | `/workspaces/:workspaceId/verification` | 严格 JSON `{ documentId: string }` | 201 `{ report: VerificationReport }` |

`VerificationReport` 的字段为 `id, documentId, sourceType, verdict, checkedAt, evidence, limitations`。`verdict` 仅为 `official | unverified | risk | incomplete`；截图来源为 `unverified` 并带 `screenshot_only` 依据；核验失败为 `incomplete`，不得降级为官方可信。教师与队员不得调用核验操作；非 owner 统一 404。客户端不能提交 URL 或任意待核文本，服务端根据所属事项内的 documentId 读取来源。

### 材料清单与提醒

| 方法 | 路径 | 入参 | 成功响应 |
|---|---|---|---|
| GET | `/workspaces/:workspaceId/materials` | 无 | `{ items: MaterialItem[], summary: MaterialsSummary }` |
| POST | `/workspaces/:workspaceId/materials` | 严格 JSON `{}` | owner: 201 同 GET；member: 404 |
| POST | `/workspaces/:workspaceId/materials/:materialId/reminders/read` | 严格 JSON `{}` | `{ items, summary }` |
| POST | `/workspaces/:workspaceId/materials/:materialId/files` | multipart `file` | 201 `{ file, item, summary }` |
| POST + `X-Zhiqi-Method: PATCH` | `/workspaces/:workspaceId/materials/:materialId` | `{ status?: not_started\|preparing\|uploaded\|revisions_needed, dueAt?: ISO-date\|ISO-datetime\|null }`，至少一项 | `{ item, summary }` |
| GET | `/workspaces/:workspaceId/materials/:materialId/files/:fileId` | 无 | 鉴权二进制 inline 下载，`nosniff`、`private, no-store` |
| DELETE | `/workspaces/:workspaceId/materials/:materialId/files/:fileId` | 无 | `{ ok: true, item, summary }` |

owner 和当前事项成员可读清单、上传/删除附件并更新材料状态；只有 owner 可生成或同步清单。成员不能更改通知原字段。状态由用户显式维护，不因上传自动推断。`MaterialItem` 沿用 Web DTO：`id, fieldId, name, requirement, source, required, submissionMethod, status, dueAt, constraints, gapReasons, files, reminders, updatedAt`。其中 `fieldId` 是字符串，`source` 为 `{ documentId, name, page, quote }`，`submissionMethod` 为字符串或 null；`constraints` 固定包含 `formats: string[]`、`filenamePattern: string|null`、`copies: number|null`、`requiresSignature: boolean|null`。`files[]` 的白名单 DTO 为 `{ id, name, mime, format, size, uploadedAt, downloadUrl }`。`reminders` 是摘要对象 `{ unread: boolean, stagesSent: ("t3"|"t1")[], nextAt: string|null }`，不是事件数组。`gapReasons` 仅使用 `required_not_ready | format_mismatch | filename_mismatch | overdue | signature_missing | copies_insufficient`。无附件时不得误报格式或命名不符，签字盖章仍需人工核验。提醒最多每项 `t3`、`t1` 各一条，未读数在 `summary.unreadReminderCount`。

附件单文件二进制不超过 20 MiB（20×1024×1024 字节），最多 10 个/材料项；multipart 整体沿用 22 MiB 请求头预检。服务端检查文件签名而非信任文件名/MIME。允许 PDF、PNG、JPEG、UTF-8 TXT、MD；不支持 DOCX/ZIP。附件加密存储，响应不得包含内部存储路径。上传超限 413，格式不支持或签名不匹配 400。

## 4. 成员、任务与材料包

### 事项与成员

| 方法 | 路径 | 入参 | 成功响应 |
|---|---|---|---|
| GET | `/workspaces` | 无 | owner 自有 + 已加入事项；每项带 `membershipRole: owner\|leader\|member` |
| GET | `/workspaces/:workspaceId` | 无 | owner/member 可读 `WorkspaceDTO`；保留 `membershipRole`、领取通知事项时的 `noticeId`；成员视图省略 `messages` 与 `eligibility` |
| GET | `/workspaces/:workspaceId/members` | 无 | `{ members: [{ memberId, userId, role, displayName, joinedAt }] }` |
| POST | `/workspaces/:workspaceId/members/invitations` | `{ expiresInHours?: 1..720, maxUses?: 1..100 }` | owner: 201 `{ invitation: { code, expiresAt, maxUses } }` |
| POST | `/workspaces/:workspaceId/members` | `{ inviteCode, displayName }` | 201 `{ member: { memberId, userId, role: "member", displayName, joinedAt } }` |
| DELETE | `/workspaces/:workspaceId/members/:memberId` | 无 | owner 移除成员或成员退出：204 |

邀请码由服务端生成、范围绑定并仅存哈希；owner 之外不可邀请/移除他人。退出或移除后立即失权。仅 owner 可导入、重新整理、改/确认来源字段、删除事项、管理成员、导出及提交材料包。队员可看事项、原文、待办和材料；不可读取 `messages`、`eligibility`、个人条件或原始附件之外的他项数据，不可修改队长导入原文。

### 待办认领

| 方法 | 路径 | 入参 | 成功响应 |
|---|---|---|---|
| POST | `/workspaces/:workspaceId/tasks/:taskId/claim` | 严格 JSON `{}` | `{ task }`，任务包含 `assigneeMemberId` |
| POST + `X-Zhiqi-Method: PATCH` | `/workspaces/:workspaceId/tasks/:taskId` | `{ status?: todo\|doing\|done, assigneeMemberId?: uuid\|null }` | `{ task }` |

owner 可指派/改派给本事项成员；member 仅可认领空闲任务或更新自己已认领任务的状态。不能认领/指派给非本事项成员；member 不能改写其他任务状态。

### 材料包、导出及批注

| 方法 | 路径 | 入参 | 成功响应 |
|---|---|---|---|
| GET | `/workspaces/:workspaceId/packs` | 无 | `{ packs: PackSummary[] }` |
| POST | 同上 | 严格 JSON `{}` | owner/member: 201 `{ pack: Pack }`，注明 `AI 草稿` |
| GET | `/workspaces/:workspaceId/packs/:packId` | 无 | owner/member: `{ pack }`；教师仅已提交版本可见，否则 404 |
| POST + `X-Zhiqi-Method: PATCH` | 同上 | `{ title?: string, sections?: PackSection[] }` | `{ pack }`；改动递增版本 |
| POST | `.../:packId/export` | `{ confirmed: true }` | owner only: 201 `{ export: { version, createdAt, downloadUrl } }` |
| GET | `.../:packId/exports/:version` | 无 | 事项 owner/member 鉴权 ZIP 下载；不包含原始上传附件；`nosniff` |
| POST | `.../:packId/submit` | `{ version: number, confirmed: true }` | owner only: `{ pack: { id, status: "submitted", version, submittedAt } }` |
| GET | `.../:packId/annotations` | 无 | `{ annotations: Annotation[] }` |
| POST | 同上 | `{ sectionId: string\|null, body: string }` | 201 `{ annotation }` |

导出和提交须由 owner 明确确认，服务端生成 ZIP 并递增版本；引用必须指向该事项真实文档页和原文。教师仅能在学生提交审核后读取该提交版本的草稿并批注；未提交草稿对教师统一 404。教师不能读学生原始上传附件、问答、个人条件。批注为独立记录，绑定版本且不改材料包原件；学生回复需使用有效 sectionId 或 null。非空 sectionId 必须属于当前包。教师批注不得用于绕过工作区权限。

## 5. 班级、通知与轻看板

| 方法 | 路径 | 入参 | 成功响应 |
|---|---|---|---|
| GET | `/teacher/context` | 无 | `{ user: { id }, capabilities, classes: TeacherClass[] }`，角色只从关系表推导 |
| POST | `/classes/join` | 学生 `{ code, realName, studentNumber }`；协作教师 `{ code }` | 201 `{ membership }` |
| GET | `/classes/mine` | 无 | `{ classes: [{ id, name, role, realName, studentNumber, joinedAt }] }` |
| GET | `/classes/:classId/notices` | 无 | `{ notices: [{ id, title, dueAt, requirePack, createdAt, claimed }] }` |
| GET | `/notices/:noticeId` | 无 | `{ notice, fields, documents, tasks }`；记录 `readAt`，不返回原始存储路径 |
| POST | `/notices/:noticeId/claim` | `{}` | 首次 201 `{ workspace, created: true }`；重复领取 200，返回既有副本 |
| POST | `/notices/:noticeId/confirm` | `{}` | `{ confirmedAt }`，需先领取 |
| GET | `/teacher/notices/:noticeId/dashboard` | 无 | `{ notice, metrics, materials }`，限自有/协作事项 |
| GET | `.../dashboard/students?materialId=&cursor=&limit=` | 可选筛选 | `{ students, nextCursor }`，显式白名单 DTO |
| GET | `/teacher/notices?classId=` | 可选 | `{ notices }`，仅自有/受邀协作通知 |

教师轻看板允许的移动端路径仅为 `GET /teacher/context`、`GET /teacher/notices`、`GET /teacher/notices/:noticeId/dashboard`、`GET /teacher/notices/:noticeId/dashboard/students`，以及下表的已提交 pack 查看和批注。创建班级、发邀请码、教师发布通知、模板及协作教师邀请仍只在 Web 工作台操作；对应 `POST /teacher/classes`、`POST /teacher/classes/:id/invitations`、`POST /teacher/notices`、`GET/POST /teacher/templates`、`POST /teacher/notices/:id/invitations`、`POST /notices/:id/collaborators/join` 不加入移动端白名单。

教师下钻以目标班级全体学生为名册，未领取/未读计入未读侧，未有回执时 `readAt`、`confirmedAt` 为 null。每行仅允许返回 `memberId, userId, realName, studentNumber, readAt, confirmedAt, materials[{ name, status, gapReasons, updatedAt }], packSubmissions[{ id, status, version, submittedAt, workspaceId }]`。不得返回个人条件/资料、消息或问答、通知全文、原始附件及下载 URL、其他班级/事项字段。按材料筛选和分页也必须在后端查询层校验范围。班级创建对任意登录用户开放仅限其自行创建的班级，不表示平台认证教师身份。

本轮小程序教师端以入口/身份切换、聚合轻看板、白名单下钻和已提交包批注为目标；教师发布/模板、完整审核页面仍需主人确认客户端范围，服务端已有接口可以先不在小程序暴露。

## 6. 移动端路由白名单草案

`mobileGateway` 应精确允许下列路径和方法，不能以“所有 workspaces 子路径”替代匹配。当前小程序页面既有接口继续开放：`GET/POST /workspaces`、`GET/DELETE /workspaces/:id`、`GET/POST /workspaces/:id/imports`、`GET/POST/DELETE /workspaces/:id/imports/:jobId`、`GET /workspaces/:id/pages/:documentId`、`GET /workspaces/:id/files/:documentId`、`POST /workspaces/:id/reanalyze/:documentId`、`PATCH /workspaces/:id/fields/:fieldId`、`GET/POST /workspaces/:id/eligibility`、`POST /workspaces/:id/ask`、`POST /workspaces/:id/adopt-plan`、`GET /workspaces/:id/calendar`、`POST /workspaces/:id/confirm-tasks`、`POST /workspaces/:id/tasks`、`PATCH /workspaces/:id/tasks/:taskId`。

新增 P0/P1 白名单按本契约对应方法开放：verification GET/POST；materials collection GET/POST、item GET/PATCH、files collection POST、file GET/DELETE、reminders/read POST；members GET/POST、invitations POST、member DELETE；task claim POST；packs collection GET/POST、pack GET/PATCH、export POST、submit POST、exports/:version GET、annotations GET/POST；classes/join POST、classes/mine GET、classes/:id/notices GET、notices/:id GET/claim POST/confirm POST；teacher/context GET、teacher/notices GET、teacher/notices/:id/dashboard GET 与 /dashboard/students GET。教师班级/发布/模板/协作邀请写接口不进入移动端白名单。未知路径或方法返回 404。

`PUT /profile` 保持现状；仅 `POST` + `X-Zhiqi-Method: PATCH` 映射到 PATCH，直接 PATCH 或其他 override 返回 400。对 web business handler 的转发继续清除 Cookie、校验可选 Origin，并由有效 Bearer token 生成服务端会话上下文。不得将管理设置、安装初始化、站点管理员功能开放给小程序。

移动端响应复用 Web 的 `lib/p1.ts`、`lib/remind.ts` 与 `lib/veracity.ts` 的业务规则和白名单 DTO；仅传输适配，不建立另一套权限逻辑。P0 核验操作仅 owner；member 可读/改材料和上传附件，但不能生成清单；教师只看自己班、本通知聚合及上述下钻白名单。引用页仍通过受限的 `/workspaces/:id/pages/:documentId?page=N` 读取，不能把整篇文档正文放进列表。

## 7. 上传/下载与安全验收

- 导入沿用现有 `POST /workspaces/:workspaceId/imports`；材料附件单文件 multipart `file` ≤20 MiB，签名白名单 PDF/PNG/JPEG/TXT/MD，单项最多 10 个；服务端校验、加密落盘、owner/member 事项范围检查。
- 录音和语音接口不在本轮白名单。禁止复制或实现 `voice/*`、`recordings/*`。
- 所有文件下载以当前会话再次鉴权，不返回存储 key/path；`private, no-store` 与 `X-Content-Type-Options: nosniff`，ZIP、原文、附件均适用。
- 严格 JSON schema 拒绝额外权限字段；所有创建/更新时忽略或拒绝客户端 owner/teacher/member 身份字段。

## 8. 移动端新增测试清单

1. 白名单：每条允许的 P0/P1 方法能进入业务路由；不在清单内的资源/方法 404；Bearer 缺失/格式非法/过期 401；POST+override 只接受 PATCH。
2. 字段隐私：成员工作区列表/详情不含 `messages`、`eligibility`、个人条件；教师下钻 DTO 不含个人资料、正文、消息、原始文件/URL、跨班事项；未提交 pack 对教师 404。
3. 权限：跨账号、成员退出后、队员尝试来源核验/生成清单/改原文字段/导出提交、教师跨班或跨通知均 404；队员可看材料、上传附件、改状态及认领完成自己任务。
4. 文件：MIME 声称与签名不符、超 20 MiB、超附件数拒绝；下载响应不泄露内部路径且带 nosniff；删除附件后不可再取。
5. 兼容：原有 10 页所用 status/login/workspaces/imports/pages/profile/privacy 接口保持原响应语义；`miniprogram:check` 继续通过。

## 9. 契约待对齐项

已确认的实现边界：教师端只做入口/身份切换、轻看板、白名单下钻和已提交材料包查看/批注；不做发布/模板/完整审核页面。`PUT /profile` 原样保留，网关不扩充 override；仅 POST + `X-Zhiqi-Method: PATCH` 表示 PATCH。下钻沿用 Web 的 limit 默认 50、范围 1..100、cursor 为不透明 `class_members.id`，`nextCursor: null` 表示结束。附件单文件上限为 20 MiB（20×1024×1024 字节），multipart 整体沿用 22 MiB 预检。

教师下钻分页查询参数为 `materialId?`、`cursor?`、`limit?`，响应 `{ students, nextCursor }`。GET workspace detail 需保留 `membershipRole` 与来源通知的 `noticeId`，便于客户端正确呈现权限和通知确认入口；详情仍不得向成员返回 `messages` 或 `eligibility`。
# 比赛/队伍迁移提示

新版小程序使用 [比赛与队伍 API](v2-competition-team-api.md)。学生端可查 `GET /competitions/mine`、`GET /competitions/:id/notices`，通过 `POST /competitions/join` 入赛，使用 `/teams` 系列管理自己的队伍，通过 `/notices/:id` 阅读、领取与确认通知。教师查询使用 `GET /teacher/competitions/:id/dashboard`、`/teams` 和 `/review-queue`。已提交材料包与批注仍使用 `/workspaces/:id/packs` 系列。修改队名沿用 `POST + X-Zhiqi-Method: PATCH`。发布、教师邀请管理和模板管理在 Web 完成。

下方班级接口为历史客户端兼容说明。运行迁移脚本后旧写接口关闭，历史查询继续保留。现有个人工作区、账号和附件的移动端接口继续沿用原有路径。


队伍老师管理开放 `POST /api/mobile/teams/:id/teachers`（`{teacherUuid}`）、`DELETE /api/mobile/teams/:id/teachers/me` 和 `DELETE /api/mobile/teams/:id/teachers/:teacherUserId`。教师上下文带 `advisedTeams`。工作区列表和详情携带 `teamId`、`teamName`、`sharedWithTeam`，新建事项可选 `teamId`，`GET /api/mobile/workspaces/:id/tasks` 和 `/fields` 读取共享内容。权限及 DTO 与 [Web 比赛与队伍契约](v2-competition-team-api.md) 一致。站点管理接口仅在 Web 开放。

共享事项的成员接口附带 `teamId`、`teamName` 和 `teachers`，详情中 `canUsePrivateWorkspace` 控制资格核对和私人问答，`documents[].hasOriginalFile` 指示原件是否可取。异步导入的失败状态 `error` 保留已知的中文业务原因（例如传智杯参赛流程页需要登录或提交正文），未知异常使用统一提示。
