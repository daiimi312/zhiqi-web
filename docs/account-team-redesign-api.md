# 账号与比赛队伍接口（第 49 项）

以下路径以 `/api` 为前缀。Web 使用现有 Cookie，小程序将白名单路径的前缀改为 `/api/mobile` 并使用 Bearer 会话。ID 为字符串。新增的时间字段为 Unix 毫秒，`null` 表示缺失。写操作使用 JSON，成功状态为 200，创建资源为 201。失败返回 `{"error":"可展示的中文提示","code":"稳定代号","details":{}}`，旧接口部分错误仅含 `error`。

## 账号与组织

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| GET `/organizations` | 无，可在注册前读取 | `{schools:[{id,name,departments:[{id,name,classes:[{id,name}]}]}],configured}`，仅启用节点 |
| GET `/account/identity` | 无 | `{role,complete,required,missing,profile,locked}` |
| PUT `/account/identity` | 学生 `{realName,studentNumber,schoolId,departmentId,classId,gender}`，教师 `{schoolId,departmentId}` | 与 GET 相同 |
| POST `/account/username` | `{username,password}` | `{username,nextChangeAt}` |
| POST `/auth/register` | 旧字段加学生身份字段，字段平铺 | 原响应；身份状态从 status 读取 |
| POST `/auth/register-teacher` 或 `/teacher/apply` | 旧字段加平铺 `schoolId,departmentId` | 原响应；已有 `department` 可省略，由字典解析 |
| POST `/auth/login` | `{identifier,password,role?}`，学生入口可传 `student`，教师入口传 `teacher` | 原响应，加 `deletion`（如待注销） |
| GET `/status` | 会话，可在未登录时读取 | 原响应，活跃用户新增顶层 `identity`、`deletion`，待注销仅返回会话身份和注销状态 |

`role` 为 `student|teacher|admin`。`missing` 和 `locked` 为字段名数组。`profile` 包含可读的身份值以及 `schoolName,departmentName,className`。学生姓名清除空白后为 2–12 字，性别为 `男|女`。学号按学校唯一。组织选择保存 ID。补齐后的字段由管理员更正。首次兼容回填的姓名和学号可随补齐请求确认。字典为空用 `configured:false` 提示联系管理员配置。

旧版注册可省略整组新增字段。最新版请求带 `X-Zhiqi-Identity: 1`；新版注册传入任一新增字段时也必须提交该身份完整字段组。带版本标识的请求，以及字典配置后的旧客户端业务请求，都要先补齐，未补齐返回 `403 IDENTITY_REQUIRED`。身份、组织、状态、登录、退出与注销接口可用于补齐过程。学生用户名和邮箱优先匹配，姓名仅查询学生，候选密码只匹配一人时成功。改名需验证当前密码，名字按全站大小写不敏感唯一，保留名和敏感名不可用，间隔 30 天。

| 管理员方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| GET `/admin/organizations` | 无 | `{nodes:[{id,kind,parentId,name,active,references}]}` |
| POST `/admin/organizations` | `{kind,parentId?,name}`，kind 为 `school|department|class` | `{node}` |
| PATCH `/admin/organizations/:id` | `{name?,active?}` | `{node}` |
| DELETE `/admin/organizations/:id` | 无 | `{ok:true}`，存在子节点或用户引用时拒绝 |
| PUT `/admin/users/:userId/identity` | 完整角色身份字段和 `reason`，教师可另传 `realName` | `{identity}` |
| GET `/admin/users` | 原参数 | 每个用户增加 `identity` |

## 名册和分队

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| GET `/teacher/roster` | `?classId=` 或 `?studentNumber=`，无参数列出本系班级及学生 | `{classes:[{id,name}],students:[Student]}` |
| POST `/competitions` | `{name,description?,allowMultipleTeams?}`，默认关闭 | 原响应，`competition` 新增 `allowMultipleTeams` |
| PATCH `/competitions/:id` | `{name?,description?,allowMultipleTeams?}`，省略开关保留原值 | 原响应，包含开关 |
| DELETE `/competitions/:id` | 无，仅负责人 | `{deleted:true,archived?:true}`，保留关联教师队伍或已提交记录时归档 |
| POST `/competitions/:id/teams` | `{teamCount,memberLimit,groups?:(Selection\|null)[]}`，groups 有值时按队序且数量等于 teamCount | `{teams:[Team]}` |
| POST `/competitions/:id/teams/preview` | `{selection:Selection,teamId?,memberLimit?}`，创建前可传 memberLimit | `{students:[Student],notFound:[string],conflicts:[{studentNumber,code}]}` |
| POST `/competitions/:id/teams/:teamId/members` | `{selection:Selection}` | `{team:Team}` |
| DELETE `/competitions/:id/teams/:teamId/members/:memberId` | 无 | `{team:Team}` |
| POST `/competitions/:id/teams/:teamId/move-member` | `{memberId,targetTeamId}` | `{team:Team,targetTeam:Team}` |
| DELETE `/competitions/:id/teams/:teamId` | 无 | 教师创建的队返回 `{removed:true,archived}`，旧队返回原响应 |
| POST `/teams/:teamId/apply-leader` | `{confirmed:true}` | `{team:Team}` |
| PUT `/competitions/:id/teams/:teamId/leader` | `{memberId}`，明确传 `null` 清空 | `{team:Team}` |
| POST `/competitions/:id/teams/:teamId/remind-leader` | `{}`，仅暂无队长时可提醒 | `{notified}` |
| POST `/competitions/:id/transfer-owner` | `{userId}`，现任负责人向同校已认证协管教师移交 | `{competitionId,ownerId}` |
| POST `/teams/:teamId/invitations` | `{expiresInHours?,maxUses?}` | `{invitation:{id,code,expiresAt,maxUses}}`，队长或管辖该队的教师 |
| GET `/teams/:teamId/invitations` | 无 | `{invitations:[{id,expiresAt,maxUses,uses,createdAt}]}`，列出仍有效且有余量的邀请码元数据 |
| DELETE `/teams/:teamId/invitations/:invitationId` | 无 | `{revoked:true}`，队长或管辖该队的教师 |
| POST `/teams/join` | `{code,realName?,studentNumber?}`，已补齐用账号身份，旧客户端可继续传原字段 | 原 `201 {membership}` |
| POST `/teams` | `{name,realName?,studentNumber?}`，身份格式同 join | 原响应 |

`Selection` 为 `{classId?,studentNumbers?:string[]}`，可组合，至少提供一个有效选择项。写入重新执行全部校验并原子提交。已认证教师可浏览同校同系名册，跨系仅精确学号。待审教师只能在本人创建的比赛使用精确学号分队，独立名册和班级操作拒绝。跨校始终拒绝。名册与分队操作只返回已补齐且可加入的学生。可公开给本次操作教师的 `Student` 为 `{userId,username,realName,studentNumber,classId,className,gender,displayName}`。重名按班级、性别、学号尾号和用户名依次消歧。旧客户端继续使用现有队伍与比赛接口，应用同校、多队、人数、归档和冷静期限制。没有自定义人数的旧队伍新增成员时按 100 人上限校验。

`Team` 为 `{id,name,competitionId,memberLimit,memberCount,leader,members}`，leader 为成员或 null，成员增加 `id,memberId,role,displayName`。原有 `GET /teams`、`GET /teams/:id` 和教师队伍接口兼容已有字段。队伍返回 `hasLeader,canApplyLeader,memberLimit`，队员视角可显示 `realName（@username）`。教师队名由比赛名和队序生成，不能修改。教师比赛统计保留 `teamCount,memberCount`，增加 `uniqueStudentCount`。队长申请需二次确认，无队长时的管理操作返回 `LEADER_REQUIRED`。移除或调走教师创建队伍的队长时自动清空。提交或审核留档的教师队伍归档后，原队员立即失权。

手动和自动比赛的 `allowMultipleTeams` 默认均为 `false`。已有活跃参赛队和成员继续可见。显式保存 `false` 时若已有一人多队，返回 `409 MULTIPLE_TEAMS_DISABLED`，提示先调队。比赛关闭多队时，新入队、教师拉人、调队和新增或恢复参赛关联均校验该规则。

共享事项生成的比赛带 `automatic:true`，按同标题和相同指导教师名单同步。同名队伍有成员冲突时，保留源事项和已生效的参赛关系。待同步队伍仍可通过指导队伍入口访问，其关联会在后续同步时重试。该比赛的管理教师可显式开启多队。已认证指导教师也可对本人直接指导并已参赛的学生自建队伍使用带 `teamId` 的预览、添加、移除和调队接口，调队的目标队伍适用相同授权。教师创建队伍的成员由原比赛管理。调整学生自建队伍的队长成员前，需由其先转让队长。自动比赛的建立及参赛关联由共享事项同步。

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| GET `/account/notifications` | 无 | `{notifications:[{id,type,competitionId,teamId,message,createdAt,readAt}],unreadCount}` |
| POST `/account/notifications/read` | `{ids?:string[]}`，省略标记当前全部 | `{unreadCount}` |

type 为 `team_added|team_removed|team_moved|leader_assigned|leader_changed`。前端在首页、我的队伍、比赛通知可汇总同一接口的未读。

## 注销与归档

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| GET `/account/deletion` | 无 | `{deletion,blockers,teacherWarnings}` |
| POST `/account/deletion/code` | `{action:"apply"|"cancel"}`，使用当前已验证邮箱 | `{challengeId,message}` |
| POST `/account/deletion/apply` | `{password,challengeId,code,confirmed:true,confirmedAgain:true,acknowledgeRetainedDocuments:true}` | `{deletion}` |
| POST `/account/deletion/cancel` | 同 apply，省略 acknowledgeRetainedDocuments | `{deletion:null}` |
| GET `/admin/account-deletions` | 无 | `{deletions:[{userId,username,status,requestedAt,deleteAt}]}` |
| GET `/admin/archived-competitions` | 无 | `{competitions}` |
| GET `/admin/archived-competitions/:id` | 无 | `{competition,teams,notices,submissions}` |

`deletion` 为 null 或 `{status:"pending",requestedAt,deleteAt,remainingMs}`。申请后撤销其他会话。冷静期仅允许登录、退出、状态、隐私说明、公开组织字典及注销接口，普通会话不可参与业务。活跃队长和正在提交的材料包阻止申请。教师移交建议列在 teacherWarnings，项目含 `{kind,count}`，kind 为 `competitions|advisedTeams|notices|templates`。应明确告知原始共享文档正文中的姓名无法自动抹除，提交版本和合法审核记录会匿名保留。到期使用数据库时间判断，后台重试未完成的清理，成功后标识释放并尝试发送完成邮件。归档比赛和保留批注分别返回 `ownerName` 与 `authorName`，使用已注销身份标签显示。

## 错误与小程序白名单

| HTTP | code | 情形 |
| --- | --- | --- |
| 400 | `INVALID_INPUT, INVALID_ORGANIZATION, CONFIRMATION_REQUIRED, INVALID_CODE` | 缺少字段、组织失效、缺确认、验证码错误 |
| 401 | `INVALID_CREDENTIALS` | 登录或验证密码失败 |
| 403 | `FORBIDDEN, IDENTITY_REQUIRED, ACCOUNT_DELETION_PENDING, CROSS_SCHOOL, LEADER_REQUIRED` | 权限及状态限制 |
| 404 | `NOT_FOUND` | 不存在或调用者不可见 |
| 409 | `IDENTITY_LOCKED, STUDENT_NUMBER_TAKEN, ORGANIZATION_IN_USE, USERNAME_TAKEN, USERNAME_COOLDOWN, TEAM_NAME_TAKEN, TEAM_FULL, ALREADY_MEMBER, STUDENT_NOT_FOUND, MULTIPLE_TEAMS_DISABLED, LEADER_EXISTS, LEADER_TRANSFER_REQUIRED, DELETION_BLOCKED, DELETION_EXPIRED` | 与已保存状态冲突 |
| 429 | 原限流提示 | 尝试次数超限 |
| 503 | `EMAIL_UNAVAILABLE` | 邮箱渠道不可用 |

移动端新增 GET organizations，GET/PUT account/identity，POST account/username，GET account/notifications，POST account/notifications/read，GET account/deletion 及 POST account/deletion/{code,apply,cancel}，GET teacher/roster，POST competitions（包括负责人移交及 teams 创建、预览、添加、调队、提醒），PATCH competitions/:id，PUT competitions/:id/teams/:teamId/leader，DELETE competitions/:id/teams/:teamId/members/:memberId，POST teams/:id/apply-leader，以及队伍邀请码的 GET 列表和 DELETE 吊销。小程序 PATCH 继续使用 POST 加 `X-Zhiqi-Method: PATCH`。原邀请、入队、离队和比赛入口继续开放。管理端各接口仅 Web，要求独立管理员会话。
