import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { analyze } from './ai.ts';
import { readJson } from './api-errors.ts';
import {
  audioSizeError,
  maxTranscriptLength,
  transcribeAudio,
  transcriptionConfiguration,
  VoiceNoteError,
} from './asr.ts';
import { rateLimit } from './auth.ts';
import { extractRules, splitChunks } from './core.ts';
import { seal, unseal } from './crypto.ts';
import { asrUploadLimits, defaultAsrProtocol, type AsrProtocol } from './model-options.ts';
import { currentModel } from './model-runtime.ts';
import { conflictingDates } from './notice-rules.ts';
import { workspaceAccess, workspaceChangeDto, type WorkspaceAccess } from './p1.ts';
import { syncMaterials } from './remind.ts';
import {
  dataDir,
  getChunks,
  getWorkspace,
  insertChunks,
  mutateWorkspace,
  query,
  transaction,
  withOwner,
} from './store.ts';
import type { NoticeDocument, Workspace } from './types.ts';
import { audioFormat } from './voice-formats.ts';

export { VoiceNoteError };

const formOverheadLimit = 2 * 1024 * 1024;
const maxNotes = 10;
const staleAfter = 120_000;
const titleSchema = z.string().trim().min(1).max(100);
const transcriptSchema = z.string().trim().min(1).max(maxTranscriptLength);
const interrupted = '转写已中断，请重试';
const genericFailure = '转写未完成，请稍后重试';
const privateHeaders = { 'Cache-Control': 'private, no-store' };
const formats = '支持 WAV、MP3、M4A、WebM、OGG 或 FLAC 音频';
type Row = Record<string, unknown>;
type Scope = { workspaceId: string; access: WorkspaceAccess };
type Job = {
  scope: Scope;
  noteId: string;
  runId: string;
  config: ReturnType<typeof transcriptionConfiguration>;
};

const jobs = new Map<string, Promise<void>>();
const running = new Set<Promise<void>>();

function missing() {
  return new VoiceNoteError('会议速记不存在或已删除', 404, 'VOICE_NOTE_NOT_FOUND');
}

function applied() {
  return new VoiceNoteError(
    '速记已作为补充来源应用。为保留已有要求和引用，不能单独修改或删除；删除整个事项时会一并清理',
    409,
    'VOICE_NOTE_APPLIED',
  );
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: privateHeaders });
const jobKey = (id: unknown, run: unknown) => String(id) + ':' + String(run);
const audioPath = (name: unknown) => path.join(dataDir, 'uploads', path.basename(String(name)));

function obsolete(row: Row) {
  return (
    (row.status === 'pending' || row.status === 'transcribing') &&
    Date.now() - Number(row.updated_at) >= staleAfter &&
    !jobs.has(jobKey(row.id, row.run_id))
  );
}

function noteView(row: Row) {
  const stale = obsolete(row);
  return {
    id: String(row.id),
    title: unseal(String(row.title)).toString(),
    status: stale ? 'failed' : String(row.status),
    error: stale ? interrupted : row.error ? String(row.error) : null,
    transcript:
      row.status === 'ready' && row.transcript ? unseal(String(row.transcript)).toString() : null,
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    mime: String(row.mime),
    size: Number(row.size),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
    appliedDocumentId: row.applied_document_id ? String(row.applied_document_id) : null,
  };
}

async function findNote(scope: Scope, noteId: string, lock = false) {
  const [row] = await query(
    'SELECT * FROM voice_notes WHERE id=? AND workspace_id=? AND owner_id=?' +
      (lock && process.env.DATABASE_URL ? ' FOR UPDATE' : ''),
    [noteId, scope.workspaceId, scope.access.ownerId],
  );
  return row;
}

async function requiredNote(scope: Scope, noteId: string, lock = false) {
  const row = await findNote(scope, noteId, lock);
  if (!row) throw missing();
  return row;
}

async function runTranscription({ scope, noteId, runId, config }: Job) {
  const row = await transaction(async () => {
    const current = await findNote(scope, noteId, true);
    if (!current || current.status !== 'pending' || current.run_id !== runId) return;
    await query('UPDATE voice_notes SET status=?,updated_at=? WHERE id=? AND run_id=?', [
      'transcribing',
      Date.now(),
      noteId,
      runId,
    ]);
    return current;
  });
  if (!row) return;
  try {
    const bytes = unseal(await readFile(audioPath(row.audio_path), 'utf8'));
    const format = audioFormat(bytes);
    if (!format || format.mime !== row.mime)
      throw new VoiceNoteError('无法读取此录音，请重新上传', 422, 'VOICE_AUDIO_INVALID');
    const transcript = await transcribeAudio(config, bytes, format);
    await query(
      'UPDATE voice_notes SET status=?,transcript=?,error=NULL,run_id=NULL,updated_at=? WHERE id=? AND run_id=?',
      ['ready', seal(transcript), Date.now(), noteId, runId],
    );
  } catch (error) {
    await query(
      'UPDATE voice_notes SET status=?,error=?,run_id=NULL,updated_at=? WHERE id=? AND run_id=?',
      [
        'failed',
        error instanceof VoiceNoteError ? error.message : genericFailure,
        Date.now(),
        noteId,
        runId,
      ],
    );
  }
}

function enqueue(job: Job) {
  const key = jobKey(job.noteId, job.runId);
  const task = Promise.resolve().then(async () => {
    while (running.size >= 2) await Promise.race(running);
    const worker = runTranscription(job).catch(() => {
      // 数据库短暂故障时让后台任务过期，用户可重试。日志不记录转写输入或上游响应。
    });
    running.add(worker);
    try {
      await worker;
    } finally {
      running.delete(worker);
      jobs.delete(key);
    }
  });
  jobs.set(key, task);
}

export async function waitForVoiceTranscriptions() {
  await Promise.all(jobs.values());
}

function ensureManager(access: WorkspaceAccess) {
  if (access.role === 'member')
    throw new VoiceNoteError('只有事项所有者或队长可以管理会议速记', 403, 'VOICE_NOTE_FORBIDDEN');
}

async function recheckManager(scope: Scope, actorId: string) {
  const access = await workspaceAccess(scope.workspaceId, actorId);
  if (access.ownerId !== scope.access.ownerId) throw missing();
  ensureManager(access);
  return access;
}

function writeNote<T>(scope: Scope, actorId: string, write: () => Promise<T>) {
  return withOwner(scope.access.ownerId, () =>
    transaction(async () => {
      await getWorkspace(scope.workspaceId, true);
      await recheckManager(scope, actorId);
      return write();
    }),
  );
}

async function audioForm(request: Request, protocol: AsrProtocol) {
  const formLimit = asrUploadLimits[protocol] + formOverheadLimit;
  if (Number(request.headers.get('content-length')) > formLimit) throw audioSizeError(protocol);
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data') || !request.body)
    throw new VoiceNoteError('请使用录音文件上传表单', 400, 'VOICE_AUDIO_FORM_REQUIRED');
  const reader = request.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > formLimit) throw audioSizeError(protocol);
      parts.push(value);
    }
    return await new Response(new Uint8Array(Buffer.concat(parts)), {
      headers: { 'Content-Type': contentType },
    }).formData();
  } catch (error) {
    if (error instanceof VoiceNoteError) throw error;
    throw new VoiceNoteError('无法读取录音上传表单', 400, 'VOICE_AUDIO_FORM_REQUIRED');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function upload(scope: Scope, actorId: string, request: Request) {
  const config = transcriptionConfiguration();
  await rateLimit('voice-notes:' + actorId, 12, 300_000);
  const form = await audioForm(request, config.protocol);
  const file = form.get('file');
  if (!(file instanceof File) || !file.size)
    throw new VoiceNoteError('请选择有效的录音文件', 400, 'VOICE_AUDIO_REQUIRED');
  if (file.size > asrUploadLimits[config.protocol]) throw audioSizeError(config.protocol);
  const title = titleSchema.parse(form.get('title') ?? '未命名会议');
  const duration = form.get('durationMs');
  const durationMs =
    duration === null ? null : z.coerce.number().int().min(1).max(86_400_000).parse(duration);
  const bytes = Buffer.from(await file.arrayBuffer());
  const format = audioFormat(bytes);
  if (!format) throw new VoiceNoteError(formats, 415, 'VOICE_AUDIO_UNSUPPORTED');

  const noteId = randomUUID();
  const runId = randomUUID();
  const filename = 'voice-' + noteId;
  await writeFile(audioPath(filename), seal(bytes), { mode: 0o600, flag: 'wx' });
  let row;
  try {
    row = await writeNote(scope, actorId, async () => {
      const [count] = await query(
        'SELECT COUNT(*) AS total FROM voice_notes WHERE workspace_id=? AND owner_id=?',
        [scope.workspaceId, scope.access.ownerId],
      );
      if (Number(count.total) >= maxNotes)
        throw new VoiceNoteError('每个事项最多保存 10 条会议速记', 409, 'VOICE_NOTE_LIMIT');
      const now = Date.now();
      await query(
        'INSERT INTO voice_notes (id,owner_id,workspace_id,title,status,duration_ms,mime,size,audio_path,run_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [
          noteId,
          scope.access.ownerId,
          scope.workspaceId,
          seal(title),
          'pending',
          durationMs,
          format.mime,
          bytes.length,
          filename,
          runId,
          now,
          now,
        ],
      );
      await query('INSERT INTO voice_note_authors (note_id,user_id) VALUES (?,?)', [
        noteId,
        actorId,
      ]);
      return requiredNote(scope, noteId);
    });
  } catch (error) {
    await unlink(audioPath(filename)).catch(() => {});
    throw error;
  }
  enqueue({ scope, noteId, runId, config });
  return json({ note: noteView(row) }, 201);
}

async function retry(scope: Scope, actorId: string, noteId: string) {
  const config = transcriptionConfiguration();
  await rateLimit('voice-notes:' + actorId, 12, 300_000);
  const runId = randomUUID();
  const row = await writeNote(scope, actorId, async () => {
    const previous = await requiredNote(scope, noteId, true);
    if (previous.applied_document_id) throw applied();
    if (previous.status !== 'failed' && !obsolete(previous))
      throw new VoiceNoteError('只有失败或中断的速记可以重试', 409, 'VOICE_NOTE_NOT_RETRYABLE');
    if (Number(previous.size) > asrUploadLimits[config.protocol])
      throw audioSizeError(config.protocol);
    await query(
      'UPDATE voice_notes SET status=?,error=NULL,transcript=NULL,updated_at=?,run_id=? WHERE id=?',
      ['pending', Date.now(), runId, noteId],
    );
    return requiredNote(scope, noteId);
  });
  enqueue({ scope, noteId, runId, config });
  return json({ note: noteView(row) }, 202);
}

async function edit(scope: Scope, actorId: string, noteId: string, request: Request) {
  const patch = z
    .object({ title: titleSchema.optional(), transcript: transcriptSchema.optional() })
    .strict()
    .refine(({ title, transcript }) => title !== undefined || transcript !== undefined)
    .parse(await readJson(request));
  const row = await writeNote(scope, actorId, async () => {
    const previous = await requiredNote(scope, noteId, true);
    if (previous.applied_document_id) throw applied();
    if (previous.status !== 'ready')
      throw new VoiceNoteError('请在转写成功后编辑速记', 409, 'VOICE_NOTE_NOT_READY');
    await query('UPDATE voice_notes SET title=?,transcript=?,updated_at=? WHERE id=?', [
      patch.title === undefined ? String(previous.title) : seal(patch.title),
      patch.transcript === undefined ? String(previous.transcript) : seal(patch.transcript),
      Date.now(),
      noteId,
    ]);
    return requiredNote(scope, noteId);
  });
  return json({ note: noteView(row) });
}

async function streamAudio(scope: Scope, noteId: string, request: Request) {
  const row = await requiredNote(scope, noteId);
  let bytes: Buffer;
  try {
    bytes = unseal(await readFile(audioPath(row.audio_path), 'utf8'));
  } catch {
    throw new VoiceNoteError('无法读取录音，请联系事项所有者重新上传', 404, 'VOICE_AUDIO_MISSING');
  }
  const headers = new Headers({
    ...privateHeaders,
    'Content-Type': String(row.mime),
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(bytes.length),
  });
  const range = request.headers.get('range');
  if (!range) return new Response(new Uint8Array(bytes), { headers });
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, bytes.length - Number(match?.[2]));
  const end =
    match?.[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
  if (
    !match ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start >= bytes.length ||
    start > end
  ) {
    headers.set('Content-Length', '0');
    headers.set('Content-Range', 'bytes */' + bytes.length);
    return new Response(null, { status: 416, headers });
  }
  headers.set('Content-Length', String(end - start + 1));
  headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
  return new Response(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers });
}

export function meetingDateWarning(workspace: Workspace, documentId: string) {
  return conflictingDates(workspace.fields, workspace.documents).some(
    (field) => field.source.documentId === documentId,
  )
    ? '会议速记日期存在差异，已并列保留，需人工确认。'
    : '';
}

async function apply(scope: Scope, actorId: string, noteId: string, request: Request) {
  const input = z
    .object({ transcript: transcriptSchema.optional() })
    .strict()
    .parse(await readJson(request));
  const old = await requiredNote(scope, noteId);
  if (old.applied_document_id) {
    if (input.transcript !== undefined && input.transcript !== noteView(old).transcript)
      throw applied();
    const access = await recheckManager(scope, actorId);
    const warning = access.workspace.documents.find(
      (item) => item.id === old.applied_document_id,
    )?.analysisWarning;
    return json({
      note: noteView(old),
      workspace: workspaceChangeDto(access, access.workspace),
      ...(warning ? { warning } : {}),
    });
  }
  if (old.status !== 'ready' || !old.transcript)
    throw new VoiceNoteError('请先完成转写并确认速记文字', 409, 'VOICE_NOTE_NOT_READY');
  const transcript = input.transcript ?? noteView(old).transcript!;
  const document: NoticeDocument = {
    id: 'voice-note-' + noteId,
    name: '会议速记 · ' + noteView(old).title,
    path: '',
    mime: 'text/plain',
    mode: 'text',
    sourceKind: 'meeting-note',
    createdAt: new Date().toISOString(),
    pages: transcript.split(/\n{2,}/).flatMap((paragraph) => paragraph.match(/.{1,4500}/gsu) ?? []),
  };
  const analysis = await analyze(document).catch(() => ({
    fields: extractRules(document),
    chunks: splitChunks(document),
    mode: 'rules' as const,
    warning: '会议速记整理未完成',
  }));
  let warning = analysis.warning ? '会议速记已保存，智能整理未完成，可稍后重新整理。' : undefined;
  let updatedNote = old;
  let access = scope.access;
  const workspace = await withOwner(scope.access.ownerId, async () => {
    const result = await mutateWorkspace(scope.workspaceId, async (current) => {
      access = await recheckManager(scope, actorId);
      const row = await requiredNote(scope, noteId, true);
      if (row.applied_document_id) {
        if (input.transcript !== undefined && input.transcript !== noteView(row).transcript)
          throw applied();
        updatedNote = row;
        warning = current.documents.find((item) => item.id === document.id)?.analysisWarning;
        return;
      }
      if (row.title !== old.title || row.transcript !== old.transcript || row.status !== 'ready')
        throw new VoiceNoteError('速记已被修改，请刷新后再应用', 409, 'VOICE_NOTE_CHANGED');
      const fields = analysis.fields
        .filter((field) => document.pages[field.source.page - 1]?.includes(field.source.quote))
        .map((field) => ({ ...field, confirmed: false }));
      current.documents.push(document);
      current.fields.push(...fields);
      warning =
        [warning, meetingDateWarning(current, document.id)].filter(Boolean).join('') || undefined;
      document.analysisWarning = warning;
      current.analysisWarning =
        current.documents
          .map((item) => item.analysisWarning)
          .filter(Boolean)
          .join('') || undefined;
      current.extractionMode = analysis.mode;
      await insertChunks(current.id, [...(await getChunks(current.id)), ...analysis.chunks]);
      await query(
        'UPDATE voice_notes SET applied_document_id=?,transcript=?,updated_at=? WHERE id=?',
        [document.id, seal(transcript), Date.now(), noteId],
      );
      updatedNote = await requiredNote(scope, noteId);
    });
    try {
      await syncMaterials(result);
    } catch {
      warning = [warning, '速记已补进事项，材料清单暂未同步，打开材料清单时会重新尝试。']
        .filter(Boolean)
        .join('');
    }
    return result;
  });
  return json({
    note: noteView(updatedNote),
    workspace: workspaceChangeDto(access, workspace),
    ...(warning ? { warning } : {}),
  });
}

async function remove(scope: Scope, actorId: string, noteId: string) {
  const filename = await writeNote(scope, actorId, async () => {
    const row = await requiredNote(scope, noteId, true);
    if (row.applied_document_id) throw applied();
    await query('DELETE FROM voice_note_authors WHERE note_id=?', [noteId]);
    await query('DELETE FROM voice_notes WHERE id=? AND workspace_id=? AND owner_id=?', [
      noteId,
      scope.workspaceId,
      scope.access.ownerId,
    ]);
    return row.audio_path;
  });
  await unlink(audioPath(filename)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return json({ ok: true });
}

export async function handleVoiceNotes(
  request: Request,
  workspaceId: string,
  parts: string[],
  actorId: string,
) {
  const access = await workspaceAccess(workspaceId, actorId);
  const scope = { workspaceId, access };
  const [noteId, operation] = parts;
  const method = request.method;
  if (!parts.length && method === 'GET') {
    const rows = await query(
      'SELECT * FROM voice_notes WHERE workspace_id=? AND owner_id=? ORDER BY created_at DESC,id',
      [workspaceId, access.ownerId],
    );
    const protocol = currentModel().asrProtocol ?? defaultAsrProtocol;
    return json({ notes: rows.map(noteView), uploadLimitBytes: asrUploadLimits[protocol] });
  }
  if (parts.length === 2 && operation === 'audio' && method === 'GET')
    return streamAudio(scope, noteId, request);
  ensureManager(access);
  if (!parts.length && method === 'POST') return upload(scope, actorId, request);
  if (parts.length === 1 && method === 'PATCH') return edit(scope, actorId, noteId, request);
  if (parts.length === 1 && method === 'DELETE') return remove(scope, actorId, noteId);
  if (parts.length === 2 && operation === 'retry' && method === 'POST')
    return retry(scope, actorId, noteId);
  if (parts.length === 2 && operation === 'apply' && method === 'POST')
    return apply(scope, actorId, noteId, request);
  throw new VoiceNoteError('接口不存在', 404, 'VOICE_NOTE_ROUTE_NOT_FOUND');
}
