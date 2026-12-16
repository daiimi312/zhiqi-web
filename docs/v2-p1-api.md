# Web v2 P1 API contract

Status: local implementation contract. All routes require a valid session and return `Cache-Control: no-store` for JSON responses. Resource authority derives from stored membership. The status endpoint also reports certification, and teacher operations require [teacher certification](teacher-auth-api.md). Client-supplied `ownerId`, `teacherId` and `memberId` do not confer authority. A missing or out-of-scope resource returns 404.

## Membership and workspace access

- `GET /api/workspaces` returns the caller's own workspaces and workspaces they joined, with `membershipRole: owner | leader | member`. Member views omit private chat messages and eligibility results. Task DTOs normalize `assigneeMemberId` to a string or `null`.
- `GET /api/workspaces/:id` is available to the owner and current members. Removal or self-exit immediately revokes access.
- `GET /api/workspaces/:id/members` returns `{ "members": [{ "memberId", "userId", "role", "displayName", "joinedAt" }] }`. Display names and roster identity fields are encrypted at rest.
- `POST /api/workspaces/:id/members/invitations` accepts `{ "expiresInHours"?: 1..720, "maxUses"?: 1..100 }` and returns `201 { "invitation": { "code", "expiresAt", "maxUses" } }`. Only the owner can issue a code. Codes are random, scope-bound and stored as hashes.
- `POST /api/workspaces/:id/members` accepts `{ "inviteCode", "displayName" }`, returns `201 { "member": { "memberId", "userId", "role": "member", "displayName", "joinedAt" } }`.
- `DELETE /api/workspaces/:id/members/:memberId` removes a member (204); a member may remove itself. Owner membership cannot be removed. Assigned tasks are unassigned when a member leaves.
- Only the owner can import/reanalyze source documents, edit/confirm fields, delete the workspace, manage members, export a pack or submit it for review. Members can view the shared workspace and sources, upload/update material items, and claim/update their own tasks.
- Tasks add `assigneeMemberId: string | null`. `POST /api/workspaces/:id/tasks/:taskId/claim` accepts `{}` and claims an unassigned task (or returns the caller's existing claim). `PATCH /api/workspaces/:id/tasks/:taskId` accepts `status` and/or `assigneeMemberId` in addition to the existing owner task fields. Assignee IDs must belong to this workspace. Members can only change status on their own claimed task; only the owner can assign or reassign.

## Classes, teachers, notices and templates

- `GET /api/teacher/context` -> `{ "user": { "id" }, "capabilities": { "canCreateClass", "canPublish" }, "classes": [{ "id", "name", "role": "teacher", "memberCount", "createdAt" }] }`.
- `POST /api/teacher/classes` `{ "name" }` -> `201 { "class": { "id", "name", "role", "memberCount", "createdAt" } }`.
- Any authenticated account may create its own class; that creates teacher-scoped access only for that class and notices it owns or is invited to collaborate on. It does not grant a platform-wide teacher role or access to another account's classes.
- `POST /api/teacher/classes/:classId/invitations` `{ "role": "student" | "teacher", "expiresInHours"?, "maxUses"? }` -> `201 { "invitation": { "code", "expiresAt", "maxUses" } }`. Student join requires `{ "code", "realName", "studentNumber" }`; teacher join needs `{ "code" }` plus optional display fields. A student cannot choose its resulting role. Real name and student number are encrypted in the roster; a keyed hash enforces per-class student-number uniqueness.
- `GET /api/classes/mine` -> `{ "classes": [{ "id", "name", "role": "student", "realName", "studentNumber", "joinedAt" }] }`.
- `POST /api/teacher/templates` `{ "classId", "workspaceId", "name" }` -> `201 { "template": { "id", "classId", "name", "createdAt" } }`; `GET /api/teacher/templates?classId=` -> `{ "templates": [...] }`. Creating a notice with `createTemplate: true` also saves that published notice as a template.
- `POST /api/teacher/notices` `{ "classId", "workspaceId", "dueAt": string | null, "requirePack": boolean, "createTemplate": boolean }` -> `201 { "notice": { "id", "classId", "workspaceId", "title", "dueAt", "requirePack", "createdAt" } }`. Source text and extracted fields are snapshotted; original file paths are removed.
- `GET /api/teacher/notices?classId=` -> `{ "notices": [...] }`, limited to notices published by or explicitly shared with the caller.
- `POST /api/teacher/notices/:noticeId/invitations` issues a notice-scoped teacher collaboration code. A teacher already assigned to the notice's class accepts it with `POST /api/notices/:noticeId/collaborators/join` `{ "code" }`.
- `GET /api/classes/:classId/notices` -> `{ "notices": [{ "id", "title", "dueAt", "requirePack", "createdAt", "claimed" }] }`, only for current student members.
- `GET /api/notices/:noticeId` returns `{ "notice", "fields", "documents", "tasks" }` to a student in the target class and records `readAt`. `POST /api/notices/:noticeId/claim` `{}` creates an isolated student workspace copy and returns `201 { "workspace", "created": true }`; repeated claims return the existing workspace with 200. The copy contains no teacher source file path or teacher chat/profile data.
- `POST /api/notices/:noticeId/confirm` `{}` requires a claimed notice and returns `{ "confirmedAt" }`.

## Teacher dashboard and student drilldown

- `GET /api/teacher/notices/:noticeId/dashboard` -> `{ "notice": { "id", "title", "dueAt" }, "metrics": { "studentCount", "readCount", "readRate", "confirmedCount", "confirmedRate", "studentsWithGap", "gapRate" }, "materials": [{ "materialId", "name", "required", "studentCount", "uploadedCount", "gapCount", "overdueCount" }] }`.
- `GET /api/teacher/notices/:noticeId/dashboard/students?materialId=&cursor=&limit=` -> `{ "students": [{ "memberId", "userId", "realName", "studentNumber", "readAt", "confirmedAt", "materials": [{ "name", "status", "gapReasons", "updatedAt" }], "packSubmissions": [{ "id", "status", "version", "submittedAt", "workspaceId" }] }], "nextCursor" }`.
- The roster denominator is all students in the notice's class. A student who has not opened or claimed the notice has null receipt timestamps. The DTO is an explicit allowlist: it never includes profile/eligibility, chat/messages, source text, raw attachments, or attachment URLs. Teachers can access only their own or explicitly shared notices in their class.
- If a student deletes a claimed workspace, dashboard aggregates and drilldown retain the class roster/receipt row but skip that stale claim's material and pack details.

## Member materials

- `GET /api/workspaces/:id/materials` is available to the workspace owner and current members. A member can upload an attachment with `POST /api/workspaces/:id/materials/:materialId/files` and update the material status with `PATCH /api/workspaces/:id/materials/:materialId`; attachment metadata is returned without internal storage paths.
- `POST /api/workspaces/:id/materials` remains owner-only because it synchronizes/generates the checklist. A member cannot alter the source fields that define that checklist.

## Material packs, exports and annotations

- `GET /api/workspaces/:id/packs` -> `{ "packs": [{ "id", "title", "status": "draft" | "submitted" | "reviewed", "version", "createdAt", "updatedAt", "submittedAt" }] }`.
- `POST /api/workspaces/:id/packs` accepts `{}` and returns `201 { "pack": { "id", "title", "status": "draft", "version": 1, "sections": [{ "id", "title", "content", "sourceRefs": [{ "documentId", "name", "page", "quote" }] }], "createdAt", "updatedAt", "submittedAt": null } }`. Content is derived only from the material checklist. Citations must match a page and quote in this workspace.
- `GET /api/workspaces/:id/packs/:packId` returns `{ "pack" }`. Workspace members can access their pack; a teacher can see only a version actively submitted for review. An unsubmitted draft returns 404 to a teacher.
- `PATCH /api/workspaces/:id/packs/:packId` accepts `{ "title"?, "sections"? }`. A changed draft creates a new revision; previous submitted versions and annotations remain immutable.
- `POST /api/workspaces/:id/packs/:packId/export` requires `{ "confirmed": true }`, is owner-only, and returns `201 { "export": { "version", "createdAt", "downloadUrl" } }`. The ZIP contains the AI-draft label, material checklist, summary, source references, and a user-completion statement; it does not include original uploaded attachments. Export increments and records a version.
- `GET /api/workspaces/:id/packs/:packId/exports/:version` is authenticated for workspace members and returns an encrypted-at-rest ZIP download with `nosniff`.
- `POST /api/workspaces/:id/packs/:packId/submit` requires `{ "version": number, "confirmed": true }`; owner-only and the version must be the latest exported revision. Submission creates a new immutable version and returns `{ "pack": { "id", "status": "submitted", "version", "submittedAt" } }`.
- `GET /api/workspaces/:id/packs/:packId/annotations` -> `{ "annotations": [{ "id", "version", "sectionId", "authorId", "authorRole", "body", "createdAt" }] }`. `POST` accepts `{ "sectionId": string | null, "body": string }` and returns `201 { "annotation" }`. A teacher can read and comment only after submission; comments bind to the submitted version and never modify pack or source files. Student replies are separate annotation records.
- A non-null annotation `sectionId` must identify a section in the current pack revision. Teachers can still read historical submitted versions and their comments after a student starts a new draft, but can comment only while the current pack is submitted for review.

## P0 follow-up and error responses

Materials GET does not refresh `updatedAt` or write unchanged records; synchronization removes deleted material fields and their encrypted attachments. Attachment and pack downloads send `X-Content-Type-Options: nosniff`. The reminder systemd unit files are present in the repository but remain a separate install/enable step on a host. Unsupported DOCX/ZIP material uploads should be identified clearly in the UI.

Invalid input returns 400, authentication failure 401, inaccessible/missing resources 404, upload size limit 413, and unexpected service/network errors 503. Important writes (publish, invitation/member changes, pack edits/export/submission/annotations) are time- and actor-recorded in `audit_events`.
# 领域模型迁移说明（比赛/队伍）

本页后续的旧分组接口用于兼容历史客户端。新前端统一使用比赛、队伍、队伍成员和参赛关系。迁移脚本完成后，旧接口进入只读模式，旧分组 ID 不可用于新接口授权。迁移命令和字段见 [比赛与队伍 API](v2-competition-team-api.md)。

