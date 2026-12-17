import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Field, Workspace } from './types.ts';
import { dataDir, seal, unseal } from './crypto.ts';
import { withOwner } from './store.ts';
import {
  deleteStaleMaterials,
  getMaterial,
  listMaterialScopes,
  listMaterials,
  saveMaterial,
} from './v2-store.ts';
import type {
  MaterialFile,
  MaterialFileView,
  MaterialGapReason,
  MaterialItem,
  MaterialItemView,
  MaterialsPayload,
  MaterialStatus,
} from './v2-types.ts';

export class MaterialUploadError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'MaterialUploadError';
    this.status = status;
  }
}

const statuses: MaterialStatus[] = ['not_started', 'preparing', 'uploaded', 'revisions_needed'];
const formatPatterns: [RegExp, string][] = [
  [/\bpdf\b|PDF|\.pdf/i, 'pdf'],
  [/\bpng\b|\.png/i, 'png'],
  [/\bjpg\b|\bjpeg\b|\.jpe?g/i, 'jpg'],
  [/\bdocx?\b|Word|\.docx?/i, 'docx'],
  [/\bxlsx?\b|Excel|\.xlsx?/i, 'xlsx'],
];

function inferConstraints(field: Field) {
  const text = `${field.label} ${field.value}`;
  const formats = [
    ...new Set(formatPatterns.filter(([pattern]) => pattern.test(text)).map(([, value]) => value)),
  ];
  const copiesMatch = text.match(/(?:不少于|至少|提交|提供|打印)?\s*(\d{1,3})\s*(?:份|套|张)/);
  const patternMatch = text.match(
    /(?:命名为|文件名为|命名格式为)\s*[“「"]?([^\s，。；;”」"]{2,80})/,
  );
  return {
    formats,
    filenamePattern: patternMatch?.[1] || null,
    copies: copiesMatch ? Number(copiesMatch[1]) : null,
    requiresSignature: /签字|签名|盖章|签章/.test(text) ? true : null,
  };
}

function dueDateFor(field: Field, workspace: Workspace): string | null {
  const candidates = workspace.fields.filter(
    (item) =>
      item.type === 'date' &&
      item.source.documentId === field.source.documentId &&
      item.date &&
      /截止|提交|报名|申报|受理|交材料/.test(`${item.label} ${item.value}`),
  );
  const dates = [...new Set(candidates.map((item) => item.date!))];
  return dates.length === 1 ? dates[0] : null;
}

function submissionMethodFor(field: Field) {
  const text = field.value;
  for (const method of [
    '线上提交',
    '系统提交',
    '网站提交',
    '邮件提交',
    '现场提交',
    '邮寄提交',
    '纸质提交',
  ]) {
    if (text.includes(method.slice(0, 2))) return method;
  }
  return null;
}

function fromField(field: Field, workspace: Workspace, existing?: MaterialItem): MaterialItem {
  const text = `${field.label} ${field.value}`;
  const now = new Date().toISOString();
  return {
    id: existing?.id || randomUUID(),
    fieldId: field.id,
    name: field.label.slice(0, 120),
    requirement: field.value,
    source: field.source,
    required: !/可选|选填|非必需|自愿提交/.test(text),
    submissionMethod: submissionMethodFor(field),
    status: existing?.status || 'not_started',
    dueAt: existing?.dueAt || dueDateFor(field, workspace),
    constraints: inferConstraints(field),
    gapReasons: [],
    files: existing?.files || [],
    reminderEvents: existing?.reminderEvents || [],
    updatedAt: now,
  };
}

function compileFilenamePattern(pattern: string) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const withPlaceholders = escaped.replace(/\\\{(?:name|studentId|type)\\\}/g, '.+');
  try {
    return new RegExp(`^${withPlaceholders}$`, 'i');
  } catch {
    return null;
  }
}

function gapReasons(item: MaterialItem, now: Date): MaterialGapReason[] {
  const reasons: MaterialGapReason[] = [];
  const active = item.status !== 'uploaded';
  if (item.required && active) reasons.push('required_not_ready');
  if (
    active &&
    item.dueAt &&
    Date.parse(`${item.dueAt.slice(0, 10)}T23:59:59+08:00`) < now.getTime()
  )
    reasons.push('overdue');
  if (item.files.length && item.constraints.formats.length) {
    const allowed = new Set(
      item.constraints.formats.map((format) => format.toLowerCase().replace(/^\./, '')),
    );
    if (item.files.some((file) => !allowed.has(file.format.toLowerCase())))
      reasons.push('format_mismatch');
  }
  if (item.files.length && item.constraints.filenamePattern) {
    const pattern = compileFilenamePattern(item.constraints.filenamePattern);
    if (pattern && item.files.some((file) => !pattern.test(file.name)))
      reasons.push('filename_mismatch');
  }
  if (item.constraints.copies && item.files.length && item.files.length < item.constraints.copies)
    reasons.push('copies_insufficient');
  // Signature presence cannot be reliably determined from file metadata; keep it a human check.
  return reasons;
}

function refreshReminders(item: MaterialItem, now: Date) {
  if (!item.dueAt || item.status === 'uploaded') return;
  const due = Date.parse(`${item.dueAt.slice(0, 10)}T23:59:59+08:00`);
  if (!Number.isFinite(due) || now.getTime() >= due) return;
  const t3 = due - 3 * 24 * 60 * 60 * 1000;
  const t1 = due - 24 * 60 * 60 * 1000;
  const stage: 't3' | 't1' | null = now.getTime() >= t1 ? 't1' : now.getTime() >= t3 ? 't3' : null;
  if (stage && !item.reminderEvents.some((reminder) => reminder.stage === stage))
    item.reminderEvents.push({
      stage,
      createdAt: now.toISOString(),
      readAt: null,
    });
}

function materialView(item: MaterialItem, workspaceId: string, now: Date): MaterialItemView {
  const { files, reminderEvents, ...rest } = item;
  const visibleFiles: MaterialFileView[] = files.map(({ storageName: _storageName, ...file }) => ({
    ...file,
    downloadUrl: `/api/workspaces/${encodeURIComponent(workspaceId)}/materials/${encodeURIComponent(item.id)}/files/${encodeURIComponent(file.id)}`,
  }));
  return {
    ...rest,
    files: visibleFiles,
    reminders: {
      unread: reminderEvents.some((reminder) => !reminder.readAt),
      stagesSent: [...new Set(reminderEvents.map((reminder) => reminder.stage))],
      nextAt: nextReminderAt(item, now),
    },
  };
}

function nextReminderAt(item: MaterialItem, now: Date) {
  if (!item.dueAt || item.status === 'uploaded') return null;
  const due = Date.parse(`${item.dueAt.slice(0, 10)}T23:59:59+08:00`);
  const candidates = [due - 3 * 86400000, due - 86400000].filter((time) => time > now.getTime());
  return candidates.length ? new Date(Math.min(...candidates)).toISOString() : null;
}

function payload(workspaceId: string, items: MaterialItem[], now: Date): MaterialsPayload {
  const views = items.map((item) => {
    const updated = { ...item, gapReasons: gapReasons(item, now) };
    return materialView(updated, workspaceId, now);
  });
  return {
    items: views,
    summary: {
      total: views.length,
      uploaded: views.filter((item) => item.status === 'uploaded').length,
      gapCount: views.filter((item) => item.gapReasons.length > 0).length,
      unreadReminderCount: items.reduce(
        (sum, item) => sum + item.reminderEvents.filter((reminder) => !reminder.readAt).length,
        0,
      ),
    },
  };
}

/** Idempotently creates checklist rows only from explicit material fields in this workspace. */
export async function syncMaterials(workspace: Workspace) {
  const stored = await listMaterials(workspace.id);
  const byField = new Map(stored.map((item) => [item.fieldId, item]));
  const current = workspace.fields.filter((field) => field.type === 'material');
  const staleFiles = await deleteStaleMaterials(
    workspace.id,
    current.map((field) => field.id),
  );
  await Promise.all(
    staleFiles.map((name) =>
      unlink(path.join(dataDir, 'uploads', path.basename(name))).catch(() => undefined),
    ),
  );
  const active: MaterialItem[] = [];
  for (const field of current) {
    const existing = byField.get(field.id);
    const derived = fromField(field, workspace, existing);
    if (!existing) {
      active.push(await saveMaterial(workspace.id, derived));
      continue;
    }
    const changed = [
      'name',
      'requirement',
      'source',
      'required',
      'submissionMethod',
      'constraints',
    ].some(
      (key) =>
        JSON.stringify((existing as unknown as Record<string, unknown>)[key]) !==
        JSON.stringify((derived as unknown as Record<string, unknown>)[key]),
    );
    if (changed) {
      const updated = {
        ...existing,
        name: derived.name,
        requirement: derived.requirement,
        source: derived.source,
        required: derived.required,
        submissionMethod: derived.submissionMethod,
        constraints: derived.constraints,
        updatedAt: new Date().toISOString(),
      };
      active.push(await saveMaterial(workspace.id, updated));
    } else active.push(existing);
  }
  return active;
}

export async function getMaterialsPayload(workspace: Workspace, now = new Date()) {
  const items = await syncMaterials(workspace);
  for (const item of items) {
    const before = JSON.stringify(item.reminderEvents);
    refreshReminders(item, now);
    if (before !== JSON.stringify(item.reminderEvents)) {
      item.updatedAt = now.toISOString();
      await saveMaterial(workspace.id, item);
    }
  }
  return payload(workspace.id, items, now);
}

async function readCurrentMaterials(workspace: Workspace) {
  const stored = new Map((await listMaterials(workspace.id)).map((item) => [item.fieldId, item]));
  return workspace.fields
    .filter((field) => field.type === 'material')
    .map((field) => {
      const existing = stored.get(field.id);
      const item = fromField(field, workspace, existing);
      return {
        ...item,
        id: existing?.id ?? field.id,
        updatedAt: existing?.updatedAt ?? workspace.updatedAt,
      };
    });
}

export async function readMaterialStatuses(workspace: Workspace, now = new Date()) {
  return (await readCurrentMaterials(workspace)).map((item) => {
    return {
      fieldId: item.fieldId,
      name: item.name,
      required: item.required,
      status: item.status,
      gapReasons: gapReasons(item, now),
      updatedAt: item.updatedAt,
    };
  });
}

export async function readMaterialsPayload(workspace: Workspace, now = new Date()) {
  return payload(workspace.id, await readCurrentMaterials(workspace), now);
}

/** Scheduled sweep writes due in-app reminders once per stage without exposing record contents. */
export async function sweepMaterialReminders(now = new Date()) {
  const scopes = await listMaterialScopes();
  let scanned = 0;
  let created = 0;
  for (const scope of scopes) {
    await withOwner(scope.ownerId, async () => {
      const items = await listMaterials(scope.workspaceId);
      for (const item of items) {
        scanned += 1;
        const before = item.reminderEvents.length;
        refreshReminders(item, now);
        if (item.reminderEvents.length > before) {
          item.updatedAt = now.toISOString();
          await saveMaterial(scope.workspaceId, item);
          created += item.reminderEvents.length - before;
        }
      }
    });
  }
  return { scanned, created };
}

export async function updateMaterialStatus(
  workspace: Workspace,
  materialId: string,
  status?: MaterialStatus,
  dueAt?: string | null,
) {
  const item = await getMaterial(workspace.id, materialId);
  if (!item) throw new Error('材料不存在');
  if (status !== undefined) {
    if (!statuses.includes(status)) throw new Error('材料状态无效');
    item.status = status;
  }
  if (dueAt !== undefined) item.dueAt = dueAt;
  item.updatedAt = new Date().toISOString();
  await saveMaterial(workspace.id, item);
  return item;
}

function detectFile(file: File, bytes: Buffer) {
  const safeName = path.basename(file.name.replace(/\\/g, '/')).slice(0, 180);
  if (bytes.subarray(0, 5).toString() === '%PDF-')
    return { name: safeName, mime: 'application/pdf', format: 'pdf' };
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
    return { name: safeName, mime: 'image/png', format: 'png' };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return { name: safeName, mime: 'image/jpeg', format: 'jpg' };
  if (/\.(txt|md)$/i.test(safeName) && !bytes.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      const format = path.extname(safeName).slice(1).toLowerCase();
      return { name: safeName, mime: 'text/plain', format };
    } catch {
      throw new MaterialUploadError('文本文件必须使用 UTF-8 编码');
    }
  }
  throw new MaterialUploadError('只支持 PDF、PNG、JPEG、TXT 或 MD 文件');
}

export async function uploadMaterialFile(workspace: Workspace, materialId: string, form: FormData) {
  const item = await getMaterial(workspace.id, materialId);
  if (!item) throw new Error('材料不存在');
  const file = form.get('file');
  if (!(file instanceof File)) throw new MaterialUploadError('请提供 file 文件');
  if (file.size <= 0) throw new MaterialUploadError('文件不能为空');
  if (file.size > 20 * 1024 * 1024)
    throw new MaterialUploadError('文件超过 20 MB，请压缩后重试', 413);
  if (item.files.length >= 10) throw new MaterialUploadError('每项材料最多保存 10 个附件');
  const bytes = Buffer.from(await file.arrayBuffer());
  const detected = detectFile(file, bytes);
  const id = randomUUID();
  const storageName = `${workspace.id}-${materialId}-${id}`;
  const fullPath = path.join(dataDir, 'uploads', storageName);
  await writeFile(fullPath, seal(bytes), { flag: 'wx', mode: 0o600 });
  const entry: MaterialFile = {
    id,
    ...detected,
    size: bytes.length,
    uploadedAt: new Date().toISOString(),
    storageName,
  };
  try {
    item.files.push(entry);
    item.updatedAt = new Date().toISOString();
    await saveMaterial(workspace.id, item);
  } catch (error) {
    await unlink(fullPath).catch(() => undefined);
    throw error;
  }
  return item;
}

export async function removeMaterialFile(workspaceId: string, materialId: string, fileId: string) {
  const item = await getMaterial(workspaceId, materialId);
  if (!item) throw new Error('材料不存在');
  const fileIndex = item.files.findIndex((file) => file.id === fileId);
  if (fileIndex < 0) throw new Error('附件不存在');
  const [file] = item.files.splice(fileIndex, 1);
  item.updatedAt = new Date().toISOString();
  await saveMaterial(workspaceId, item);
  await unlink(path.join(dataDir, 'uploads', path.basename(file.storageName))).catch(
    () => undefined,
  );
  return item;
}

export async function readMaterialFile(workspaceId: string, materialId: string, fileId: string) {
  const item = await getMaterial(workspaceId, materialId);
  if (!item) throw new Error('材料不存在');
  const file = item.files.find((entry) => entry.id === fileId);
  if (!file) throw new Error('附件不存在');
  const bytes = unseal(
    await readFile(path.join(dataDir, 'uploads', path.basename(file.storageName)), 'utf8'),
  );
  return { file, bytes };
}

export async function markMaterialRemindersRead(workspaceId: string, materialId: string) {
  const item = await getMaterial(workspaceId, materialId);
  if (!item) throw new Error('材料不存在');
  const readAt = new Date().toISOString();
  for (const reminder of item.reminderEvents) reminder.readAt ||= readAt;
  item.updatedAt = readAt;
  await saveMaterial(workspaceId, item);
  return item;
}

export function materialSummary(workspaceId: string, items: MaterialItem[], now = new Date()) {
  return payload(workspaceId, items, now);
}
