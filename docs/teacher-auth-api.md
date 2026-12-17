# 教师邮箱认证与审核 API

教师注册和补交认证都需要学校邮箱验证码。验证码为 6 位数字，发送起 10 分钟内有效。同一邮箱 60 秒内只能发送一次。教师认证验证码绑定 `teacher-register` 用途，普通注册和找回账号使用各自用途。SMTP 未配置返回 503，发送失败返回 502，两种情况均有对应中文提示。

学校邮箱采用完整域名标签匹配，内置 `edu`、`edu.cn`、`ac.uk`、`ac.jp` 等教育域名后缀，常见个人邮箱不予接受。部署者可用 `TEACHER_EMAIL_DOMAINS` 增加学校专用域名或后缀，用逗号分隔，如 `campus.example,mail.school.example`。

## 接口

| 方法与路径 | 输入 | 成功响应 |
| --- | --- | --- |
| `POST /api/auth/code` | `{contact, purpose: 'teacher-register'}` | `{challengeId, message}` |
| `POST /api/auth/register-teacher` | `{challengeId, code, contact, username, password, realName, department, employeeNo}` | 201，`{username, teacherStatus: 'pending', reviewDeadline}`，签发会话 |
| `POST /api/auth/login` | `{identifier,password,role?}`，登录标识可使用学校邮箱、原账号邮箱或用户名。教师入口发送 `role: 'teacher'`，还可输入认证时填写的真实姓名 | `{username}`，签发会话 |
| `GET /api/status` | 会话 Cookie 或移动端令牌 | 现有状态及 `user.teacherStatus`、`user.teacherReviewDeadline`、`user.teacherRejectReason` |
| `POST /api/teacher/apply` | `{challengeId, code, contact, realName, department, employeeNo}` | `{teacherStatus: 'pending', reviewDeadline}` |
| `GET /api/admin/teachers` | 可选 `status=pending\|verified\|rejected\|expired\|all`、`cursor`、`limit`（默认 30，1–100） | `{applications,nextCursor}`，按提交时间和账号 ID 分页 |
| `POST /api/admin/teachers/:userId/review` | `{decision: 'approve'\|'reject', reason?}`，驳回时原因必填 | `{teacherStatus: 'verified'\|'rejected', reviewedAt}` |

管理员列表每项包含 `userId`、`username`、`realName`、`schoolEmail`、`department`、`employeeNo`、`teacherStatus`、`submittedAt`、`reviewDeadline`、`reviewedAt`、`reviewedBy`、`rejectReason`。审核以当前站点管理员身份授权，并保存审核审计记录。已失效或已审核的申请不能重复审核，过期申请需要重新提交。错误响应包含中文 `error`。

用户名及邮箱按原有优先级匹配。教师入口在常规标识未命中时才查找教师档案姓名。姓名忽略大小写和首尾空白，内部连续空白视为一个空格。同名账号须恰有一个密码匹配才会签发会话。未知标识、密码错误和同名同密统一返回「账号或密码不正确」。姓名沿用归一化后的标识限流与来源限流。教师资格及工作台权限由审核状态决定。

## 审核与权限

申请截止从提交后的下一天开始数 7 个工作日，跳过北京时间的周六、周日，节假日暂不单独计算，截止时间仍为提交时对应的时分秒。例如北京时间周五 15:45 提交，截止为下下周二 15:45。

`pending` 在截止前可正常建比赛、发布通知和使用教师工作台。登录、状态查询、审核、申请及教师接口按需将到期申请更新为 `expired`。已通过认证与站点管理员可使用教师功能。未认证、已驳回或过期的账号访问教师接口返回 403，仍可正常使用学生、个人工作区及队伍接口。状态页使用的时间字段为 ISO 8601 或 `null`。重新申请保存学校邮箱登录别名，保留已有账号的找回邮箱。

## 迁移与诊断

SQLite 与 MySQL 启动时增加按账号关联的 `teacher_applications` 表，原用户表和数据继续使用。学校邮箱、教师资料与驳回原因加密保存，学校邮箱使用带密钥的摘要进行登录与查重。上线初始化会一次性将已有比赛的负责人和协管教师标记为 `verified`。以后执行旧班级到比赛的迁移时，符合条件且尚无认证记录的历史教师也会取得该状态。迁移不覆盖既有认证或审核结果。

启动迁移创建可空的 `teacher_applications.real_name_hash` 列及普通索引 `teacher_real_name`，使用现有数据密钥对规范化姓名加上 `teacher-real-name:` 前缀后计算 HMAC。有效的历史密文档案会幂等回填。空档案、无姓名或损坏的档案保留原值。申请与重提同时保存档案和姓名摘要。部署前确认 MySQL 应用用户可完成所需数据写入，通过应用用户或管理员执行增列与建索引。

未知接口异常返回中文提示和参考编号。服务端日志记录时间、方法、脱敏路径、错误类别、允许记录的错误码、诊断摘要和截断的栈位置。日志不记录认证表单、验证码、令牌、邮件连接信息或通知正文。已识别的无效请求、资源缺失、并发冲突及存储损坏使用各自的响应状态。

## 管理员直接授权

站点管理员可对注册账号直接授予或撤销教师权限。授权或撤销写入审核时间、审核人和审计日志。撤销后用户可重新提交学校邮箱认证。端点与返回字段见 [站点管理 API](admin-api.md)。指导教师为队伍关系，具体权限见 [比赛与队伍 API](v2-competition-team-api.md)。
