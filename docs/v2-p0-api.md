# Web v2 P0 API contract

Status: local implementation in progress. The v2 resources are separate from the existing `Workspace` response and require an authenticated request. Every operation first checks the current account's workspace ownership; a workspace belonging to another account is returned as not found.

## Verification

### `GET /api/workspaces/:workspaceId/verification`

Returns the latest report for each document:

```json
{ "reports": [
  {
    "id": "uuid",
    "documentId": "document-id",
    "sourceType": "web",
    "verdict": "unverified",
    "checkedAt": "2026-12-15T08:00:00.000Z",
    "evidence": [
      { "code": "no_allowlisted_official_source", "label": "未匹配到已配置的官方域名与主办单位", "severity": "warning", "detail": "当前部署没有可匹配此来源域名及主办单位的记录。", "sourceUrl": "https://example.edu.cn/notice" }
    ],
    "limitations": ["未匹配白名单时不会标为官方。"]
  }
] }
```

### `POST /api/workspaces/:workspaceId/verification`

Body is strict and accepts only `{ "documentId": "..." }`. The server looks up that document inside the authorized workspace and derives its URL from the saved record; the client cannot submit arbitrary text or a URL. Success returns `201 { "report": VerificationReport }`.

`verdict` is `official | unverified | risk | incomplete`. An image without a public URL is `unverified` with `screenshot_only`; an unsafe or failed public fetch is `incomplete`, never `official`. `official` requires both an exact or subdomain match in the deployment's official-source mapping and an organization name from that mapping appearing in the fetched body. Risk signals include personal-payment language, an expired extracted deadline, or a mapped-domain/organizer mismatch. Missing organizer/contact details are warnings, not proof of fraud.

Configure trusted mappings as `ZHIQI_OFFICIAL_SOURCE_DOMAINS=domain=Organization|Alias;domain2=Organization`. No default trusted domains are assumed. This rule check is a screening aid, not an authoritative endorsement or a general typo-squatting detector.

## Materials

### `GET /api/workspaces/:workspaceId/materials`

Idempotently creates checklist records from the workspace's existing `material` fields and returns:

```json
{
  "items": [{
    "id": "uuid",
    "fieldId": "field-id",
    "name": "报名表",
    "requirement": "提交 PDF 报名表",
    "source": { "documentId": "document-id", "name": "通知.pdf", "page": 1, "quote": "提交 PDF 报名表" },
    "required": true,
    "submissionMethod": null,
    "status": "not_started",
    "dueAt": null,
    "constraints": { "formats": ["pdf"], "filenamePattern": null, "copies": null, "requiresSignature": null },
    "gapReasons": ["required_not_ready"],
    "files": [],
    "reminders": { "unread": false, "stagesSent": [], "nextAt": null },
    "updatedAt": "2026-12-15T08:00:00.000Z"
  }],
  "summary": { "total": 1, "uploaded": 0, "gapCount": 1, "unreadReminderCount": 0 }
}
```

`status` is `not_started | preparing | uploaded | revisions_needed`. Fields are derived conservatively from existing requirements; due dates are attached only when one explicit submission-deadline date is available for the same source document. `PATCH` may set a status and/or a `dueAt` (`YYYY-MM-DD`, ISO datetime, or `null`); updates remain user-controlled and are not inferred from attachment presence.

`gapReasons` is a subset of `required_not_ready | format_mismatch | filename_mismatch | overdue | signature_missing | copies_insufficient`. No file means no format or filename mismatch is reported. Signature presence cannot be inferred from MIME metadata and remains a human check. Copy count is compared with uploaded file count when a copy count is explicit.

### `POST /api/workspaces/:workspaceId/materials`

Body is `{}`. Creates any missing checklist records from current material fields and returns the same shape as GET with status 201.

### `PATCH /api/workspaces/:workspaceId/materials/:materialId`

Strict JSON body accepts `status` and/or `dueAt`; at least one is required. Returns `{ "item": MaterialItem, "summary": MaterialsSummary }`.

### Attachments

- `POST /api/workspaces/:workspaceId/materials/:materialId/files`: `multipart/form-data` field `file`; one file per request, at most 20 MiB. Supported detected formats are PDF, PNG, JPEG, UTF-8 TXT and MD. Returns `201 { "file": MaterialFile, "item": MaterialItem, "summary": MaterialsSummary }`.
- `GET /api/workspaces/:workspaceId/materials/:materialId/files/:fileId`: authenticated inline download/preview, `private, no-store`, `X-Content-Type-Options: nosniff`.
- `DELETE /api/workspaces/:workspaceId/materials/:materialId/files/:fileId`: returns `{ "ok": true, "item": MaterialItem, "summary": MaterialsSummary }`.
- `POST /api/workspaces/:workspaceId/materials/:materialId/reminders/read`: strict empty JSON body `{}`; marks that item's displayed reminders as read.

Attachment metadata is included in the encrypted material record; file bytes are encrypted before writing under the app's private upload directory. The API never returns the internal storage basename. The first version permits up to 10 attachments per material. DOCX and ZIP are not accepted as material attachments yet; the UI should tell users to upload PDF or a supported image/text file.

## Reminders and errors

The application creates at most one `t3` and one `t1` in-app reminder per material and stores read state. The repository includes `deploy/zhiqi-reminders.service` and `deploy/zhiqi-reminders.timer`; these units are not installed or enabled by the application. They must be installed and enabled on the target host as a separate deployment step before promising reminders while the app is unused. Until then, reminder windows are evaluated when the materials resource is read. No WeChat subscription message is sent.

Errors retain the app's `{ "error": "..." }` envelope. Invalid bodies/files return 400, unauthenticated requests 401, inaccessible or missing resources 404, uploads over 20 MiB 413, and unexpected service failures 503. Responses are not cached.
