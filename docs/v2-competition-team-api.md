# 比赛与队伍模型 API 契约

本文将 P1 的“班级/班级成员”概念替换为“比赛/队伍/队伍成员”。跨账号、跨比赛、跨队伍和失去成员身份均返回 404。教师可管理本人创建、受邀协管或由本人指导队伍的共享事项同步的比赛。队员无权读取问答原文、个人资格状态、原始附件路径或下载地址。

教师端管理接口及教师审核材料包前会检查 [教师邮箱认证与审核状态](teacher-auth-api.md)。站点管理员、已认证教师和未过期的待审核教师可使用教师功能，再按比赛归属判断资源权限。队员领取、确认和协作仍按当前队伍关系授权。

## 领域模型

- `competitions`: `id`, `owner_id`, `name`, `description`, `created_at`, `updated_at`。
- `teams`: `id`, `name`, `created_by`, `created_at`。
- `team_members`: `id`, `team_id`, `user_id`, `role`（`leader|member`）, `real_name`, `student_number`, `student_number_hash`, `joined_at`。实名与学号加密保存；同队学号唯一。
- `competition_teams`: `id`, `competition_id`, `team_id`, `joined_at`, `status`。唯一约束 `(competition_id,team_id)`。
- `invitations`: `scope_type` 扩展 `competition|team|notice`；邀请码仅存摘要，具备有效期、最大使用次数和已用次数。用户不能通过请求体选择角色。
- `competition_notices` 保存比赛关联和通知元数据，`competition_notice_bodies` 保存加密的原文及解析快照。
- `team_notice_claims` 将每条通知和队伍关联到一个共享事项。首次领取的队长是事项存储的归属账号，当前队长由队伍成员关系决定。
- `team_notice_receipts` 按通知、队伍和成员记录阅读与确认时间。
- `competition_notice_templates` 按比赛保存加密模板。`competition_collaborators` 记录受邀的协作教师。

迁移采用加表并回填关系的方式，不直接删除旧表。每个旧 class 映射为同名 competition；每个旧学生成员单独映射为一个“历史队伍”，该学生作为队长，避免把原本互不相关的个人事项错误合并共享；旧通知及每条个人 claim/workspace 迁移为对应历史队伍的参赛/领取关系。旧教师协作关系映射为 competition collaborator。源 workspace、materials、packs、annotations 原样保留，只补 team/competition 外键映射。旧 `classes/class_members` 只作为迁移来源，不再作为新接口业务授权依据；旧 `/classes/*`、`/teacher/classes/*` 路由只读并标记 deprecated。不得把旧班级 ID 当作新比赛或队伍 ID 直接授权。迁移脚本幂等，以映射表记录每条迁移来源。

## Web 与移动端共用 API

成功响应使用 `{competition}`、`{team}`、`{membership}` 等明确对象；错误响应 `{error}`。无权访问和不存在统一 404；邀请码无效/过期/次数耗尽 409；字段错误 400/422；未认证 401。

| 方法 | 路径 | 入参/响应摘要 | 权限 |
|---|---|---|---|
| GET/POST | `/api/competitions` | GET 返回教师可管理比赛；学生查询用 `/api/competitions/mine`。POST `{name,description?}` 创建比赛，返回 `201 {competition}` | 教师创建与管理本人比赛 |
| GET | `/api/competitions/mine` | `{competitions:[{id,name,teamId,teamName,myRole,notices:[{id,claimed,workspaceId,confirmedAt}]}]}` | 当前用户所在队伍已加入的比赛 |
| GET/PATCH/DELETE | `/api/competitions/:competitionId` | 读取、更新名称描述、删除 | 本人或受邀协作教师；删除需 owner |
| POST | `/api/competitions/:id/invitations` | `{role:"team"|"teacher",expiresInHours?,maxUses?}` -> `{invitation}` | 比赛教师；角色由已签发码决定 |
| GET | `/api/competitions/:id/teachers` | `{teachers:[{userId,role,joinedAt}]}` | 比赛 owner/协作教师 |
| DELETE | `/api/competitions/:id/teachers/:userId` | 移除协作教师 | 比赛 owner；跨比赛 404 |
| GET | `/api/competitions/:id/teams` | `{teams:[{id,name,leader,memberCount,status,joinedAt}]}` | 比赛教师；仅 roster 白名单 |
| POST | `/api/teams` | `{name,realName,studentNumber}` -> `201 {team,membership}` | 创建者自动为 leader；实名学号必填、加密保存 |
| GET | `/api/teams` | `{teams:[{id,name,myRole,memberCount,competitions:[{id,name,status,joinedAt}]}]}` | 当前用户所属队伍 |
| GET/PATCH/DELETE | `/api/teams/:teamId` | 查看队伍与成员 / 改名 / 解散 | 成员可读；leader 管理；队长不可直接退出/移除 |
| POST | `/api/teams/:id/invitations` | `{expiresInHours?,maxUses?}` -> `{invitation}` | leader；队员入队码 |
| POST | `/api/teams/join` | `{code,realName,studentNumber}` -> `201 {membership}` | 未加入该队的学生；角色由邀请码决定 |
| POST | `/api/teams/:id/transfer-leader` | `{memberId}` | 当前 leader 转让给本队成员 |
| POST | `/api/competitions/join` | `{code,teamId?}`；队伍码需 teamId，教师协作码不得传 teamId -> `201 {competition,team?,role,joinedAt}` | 邀请记录决定加入类型；队伍码仅队长可用 |
| DELETE | `/api/teams/:id/leave` | 无 | 队员离队；leader 需先转让或解散 |
| DELETE | `/api/teams/:id/members/:memberId` | 移除队员；本人退出可用 `/api/teams/:id/leave` | leader 或本人；立即撤销事项访问 |
| GET | `/api/competitions/:id/notices` | 可选 `teamId`。每条通知返回 `teams:[{teamId,claimed,workspaceId,claimedAt,confirmedAt,canClaim}]`。只有一个队伍时，同一组字段也平铺在通知上 | 参赛队员 |
| DELETE | `/api/competitions/:id/teams/:teamId` | 退出比赛或移除参赛队伍 | 队长或比赛教师 |
| GET | `/api/notices/:noticeId?teamId=` | `{notice,fields,documents,tasks,readAt,confirmedAt}`，读取时记录阅读回执 | 当前参赛队员 |
| POST | `/api/notices/:noticeId/claim` | `{teamId}` -> `{workspaceId,teamId,membershipRole,created}`，首次 201，重复 200 | 当前参赛队长 |
| POST | `/api/notices/:noticeId/confirm` | `{teamId}` 或 `{workspaceId}` -> `{readAt,confirmedAt,workspaceId}` | 队员确认已领取通知，重复确认保留首次回执时间 |
| GET | `/api/teacher/context` | `{user:{id,username,isAdmin},capabilities:{canCreateCompetition,canPublish},competitions:[{id,name,description,role,teamCount,noticeCount,pendingReviewCount,createdAt}]}` | 登录用户；角色由关系推导 |
| POST | `/api/teacher/notices` | `{competitionId,workspaceId,title?,dueAt?,requirePack?,createTaskTemplate?,createTemplate?,templateId?}` -> `201 {notice}` | 比赛教师发布本人已解析的源稿 |
| GET/PATCH/DELETE | `/api/teacher/notices/:noticeId` | 读取、更新、删除通知 | 本人/协作教师；跨比赛 404 |
| GET | `/api/teacher/notices` | `?competitionId=` -> `{notices}` | 本人/受邀协作比赛 |
| GET/POST | `/api/teacher/templates` | `?competitionId=` 列表，POST `{competitionId,name,workspaceId}` 保存 | 比赛教师，源稿须归本人 |
| PATCH/DELETE | `/api/teacher/templates/:templateId` | 更新或删除模板 | 所属比赛教师；跨比赛 404 |
| POST | `/api/teacher/notices/from-template` | `{competitionId,templateId,workspaceId?,title?,dueAt?,requirePack?,createTaskTemplate?,createTemplate?}` | 可发布原模板快照，也可用本人已解析的源稿替换原文 |
| GET | `/api/teacher/competitions/:id/dashboard` | 可选 `?noticeId=`；返回 `{competition,notices:[{id,title,dueAt,requirePack,createdAt,stats}],selectedNoticeId,summary:{teamCount,memberCount,readCount,readRate,confirmedCount,confirmedRate,gapTeamCount,gapRate,packSubmissions:{submitted,reviewed,pending}},materialsMatrix:[{materialKey,label,required,uploadedTeams,gapTeams,revisionsNeededTeams}]}` | 本人/协作教师；read/confirm 按成员回执；gapRate=有缺口的队伍/已领取队伍 |
| GET | `/api/teacher/competitions/:id/teams` | `?noticeId=&materialId=&status=&cursor=&limit=` -> `{teams:[{teamId,teamName,leaderName,leaderStudentNumber,claimStatus,members:[{memberId,realName,studentNumber,role,readAt,confirmedAt}],materials:[{materialId,label,status,gapReasons,updatedAt}],latestSubmission:{workspaceId,packId,version,status,submittedAt,reviewedAt,annotationCount} 或 null}],nextCursor}` | 本比赛教师；白名单字段，不含个人条件/问答/通知原文/原始附件/下载 URL |
| GET | `/api/teacher/competitions/:id/review-queue` | `?status=pending|reviewed|all&cursor=&limit=` -> `{submissions:[{workspaceId,packId,packTitle,version,teamId,teamName,leaderName,noticeId,noticeTitle,submittedAt,status,annotationCount,latestAnnotationAt}],nextCursor}` | 仅 submitted/reviewed；不返回草稿正文 |
| GET | `/api/workspaces/:id/packs/:packId` | 教师读取已提交快照版本 `sections[]` 与 `annotations[]`；未提交草稿 404 | 教师仅限本人/协作比赛内已提交包 |
| GET/POST | `/api/workspaces/:id/packs/:packId/annotations` | 读取/发表绑定提交版本的批注 | 教师仅可访问已提交包；不改原文件 |

## 移动端

`/api/mobile` 通过 Bearer 会话鉴权，逐路径和方法 allowlist；新移动端学生接口开放 competitions/mine、teams、competition notices、join/claim/confirm；教师移动端只开放 context、dashboard、队伍分页、review-queue 与已提交包读取/批注。教师发布、邀请管理和模板写操作仅 Web。旧 `/classes/*` 兼容路由迁移期间只读保留，不进入新客户端依赖；保留现有 10 页 API 的行为与原最小兼容测试。

## 安全与状态边界

- 事项文档正文对队员只读；队员可认领/完成自己的待办、上传附件及更新材料状态。队伍队长负责材料包导出和提交。
- 成员响应剔除 `messages`、`eligibility`、个人条件及所有本地文件路径；队伍/教师看板绝不返回原始附件、下载 URL 或问答内容。
- 教师看板严格限定本人或明确协作的比赛。下钻不返回与比赛协作无关的个人数据。
- 通知材料包草稿在队伍主动提交审核前对教师不可见；教师批注绑定提交版本，不修改队伍原文。
- 成员退出、被移除或队伍退出比赛后，相关工作区权限即时失效；所有旧成员访问返回 404。
- 新队员加入队伍时同步授予该队已领取事项的协作权限；移除成员/解散队伍时同步撤销，队长不得退出或被移除，须先转让队长或解散。
- 比赛邀请码只由该比赛教师签发；队伍邀请码只由队长签发。服务端根据邀请码记录推导 scope/role，拒绝客户端提交的 role/owner/teacherId。
- Web 教师用 `POST /api/workspaces` 创建本人源稿，再用 `POST /api/workspaces/:id/documents` 导入文件、链接或正文。前端展示解析后的原文及要求，确认后调用发布接口。
- 队长转让后，新队长在已领取事项中显示为 `leader`，可导出、下载和提交材料包。历史事项的存储归属与原账号的私有问答及资格记录保留，当前队长不会因转让取得原账号的私有记录。

## 历史数据切换

切换前备份目标数据库和现有数据密钥，在旧业务停止写入的维护窗口内运行 `node --env-file-if-exists=.env.local --experimental-strip-types scripts/migrate-competitions.mjs`。脚本使用应用现有的数据库配置，输出迁移的比赛、队伍、通知和领取数。每个历史分组在一个事务内迁移，已迁移的分组可安全跳过。脚本成功后旧班级写接口返回 404，查询仍可用于核对历史数据。

每个历史学生的队伍相互独立。旧通知级协作关系仅用于历史查询，迁移后的整场比赛权限只来自原分组的教师成员关系或新比赛邀请。保留原工作区、提交版本和批注的 ID，历史原文与材料文件无需复制。

队伍列表的 `status=submitted` 匹配所选通知中拥有正式提交记录的队伍，包含待审和已批注，可与 `noticeId`、`materialId`、`cursor`、`limit` 一起使用。`latestSubmission.status` 为 `submitted` 或 `reviewed`。其他允许的状态为 `all`、`claimed`、`unclaimed`、`gap`、`not_started`、`preparing`、`uploaded`、`revisions_needed`、`pending`、`reviewed`。

看板的 `summary` 和材料矩阵针对所选通知，默认选择最新一条。阅读率和确认率按当前参赛成员计算，缺口率按已领取且工作区存在的队伍计算。审核队列采用每个包最近一次正式提交的版本，统计包含待审核和已批注两种状态。

## 队伍共享事项与时间线

`team_workspaces` 记录事项关联的队伍、操作者和关联时间，每个事项只关联一个队伍。比赛通知绑定实际领取的队伍。队长原有事项在首次同步时归入其最早创建且仍由其带领的队伍（创建时间相同时按队伍 ID 排序）。`POST /api/workspaces` 接受可选的 `teamId`，供带领多支队伍的人为新事项选择所属队伍。省略时沿用默认队伍，无队长身份的账号创建个人事项。已有事项的归属在新建其他队伍、队员变化或转让队长时保持稳定。存量匹配和队伍名册回填可重复执行。

`GET /api/workspaces`、`GET /api/workspaces/:id` 和创建响应返回共享标识 `teamId`、`teamName`、`sharedWithTeam`，列表和详情包含当前调用人的 `membershipRole`。加入、退出、移除、转让和解散时同步事项成员名册。通知事项还要求队伍保持有效参赛状态。退出、被移除或失去有效参赛资格后，原共享访问返回 404。解散时，普通事项退回原创建者的个人事项，保留内容且不会自动改绑其另一支队伍。比赛通知领取的副本继续失效。当前队长负责编辑任务、修改日期、确认、指派、管理材料包导出及提交，也可删除队伍事项。原队长留队时权限与其他队员一致。队员可读取通知正文和有原文件的通知附件、认领和更新自己的待办、协作材料。有效成员可以从 `GET /api/workspaces/:id/calendar` 导出已确认的带日期任务，支持重复传 `task` 选择导出项。生成材料清单的 `POST /api/workspaces/:id/materials` 由原个人事项负责人或现任队长调用，材料截止日期接受 ISO 日期或 ISO UTC 时刻。队伍共享事项通过队伍管理维护成员，旧的事项邀请保留给个人事项。

`canUsePrivateWorkspace` 为真时，调用者可使用个人资格、私人问答与原创建者导入等功能。该权限给予个人事项的创建者，或队伍事项的原创建者且其仍为当前队长。团队通知副本只有识别正文时，`documents[].hasOriginalFile` 为假；有原件时，有效成员可经文件端点按真实类型读取，创建、导入、重新整理、资格核对、问答（含流式结果）、采用草稿等完整事项响应使用同一 DTO，不提供磁盘路径。队伍事项的成员端点返回 `{members,teamId,teamName,teachers}`，个人事项仍为 `{members}`。

队长或事项负责人修改引用日期字段的待办后，待办日期和确认状态同步到对应要求及引用同一字段的其他待办。修改日期要求或批量确认时同步反向应用，可用 `GET /api/workspaces/:id/fields` 和 `/tasks` 查询。团队成员从同一份事项读取新状态。

## 指导教师

- `GET /api/teams/:id` 的 `team.teachers` 为 `[{userId,username,realName,addedAt}]`。
- 队长使用 `POST /api/teams/:id/teachers`，提交 `{teacherUuid}`，返回 `201 {teachers}`。已认证教师和站点管理员可被添加。重复添加保持原关系。
- `DELETE /api/teams/:id/teachers/me` 由指导教师本人调用，或由队长调用 `DELETE /api/teams/:id/teachers/:teacherUserId`。成功返回 `200 {removed:true}`。
- `GET /api/teacher/context` 返回 `advisedTeams:[{id,name,memberCount,leaderName,addedAt,competitions:[{id,name}]}]`。指导关系对普通比赛的管理权限仍独立于队伍指导。正式通知认领关联到现有比赛，并继续使用正式参赛关系。
- 教师加载工作台上下文、比赛列表或教师队伍列表时，系统读取其活跃指导队伍的 `team_workspaces` 标题。去除首尾空白，并将内部连续空白合并。个人事项、通知认领事项、解散退回的个人事项以及空白或无法解密的标题跳过。同一队伍的同名事项只对应一条入赛关系。
- 同标题且指导教师名单完全相同的队伍可共用自动比赛。不同名单或不同标题使用独立比赛。新增或恢复的自动关联校验学校和多队开关，多队默认关闭。冲突时保持已有参赛关系，源事项仍可由指导教师访问。正式同名比赛须已经接纳该队，且名单中的教师已拥有正式比赛管理权限，才复用现有关系。两种情况下都保留原事项归属、权限和正文。
- `advised_competitions` 在 SQLite 和 MySQL 中按标题及指导范围的带密钥摘要保存唯一同步绑定，在队伍事务及唯一索引内更新活跃参赛关系。比赛摘要中的 `automatic: true` 表示来自共享事项。自动比赛的队伍及管理权限随指导名单变化，正式比赛关系保持独立。自动比赛可发布通知、看板和审核。入赛码及协管教师码用于普通比赛。同步比赛删除后保留绑定的删除标记，避免同一范围和标题被自动重建。

## 网页通知导入

传智杯 `/matchTrack/detail/?id=…` 公共页与 `/matchProcess/?id=…` 参赛流程页仅查询固定的匿名赛道接口。公开正文可读时保存清理后的快照和原链接。参赛流程页的匿名接口缺少有效正文时，返回 HTTP 422 与 `BOXUEGU_LOGIN_REQUIRED`，提示上传或粘贴原文。可参考 [传智杯公开赛事通知](https://www.boxuegu.com/matchNotice/)。
