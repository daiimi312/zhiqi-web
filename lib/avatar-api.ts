import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  accountChange,
  AccountError,
  accountErrorResponse,
  accountJson,
  databaseTime,
  identityAudit,
  notFound,
  requireAccountActive,
  requireCompleteIdentity,
  rowLock,
} from './account-identity.ts';
import { readJson, RequestBodyError } from './api-errors.ts';
import { AuthError, rateLimit } from './auth.ts';
import { avatarImage } from './avatar-image.ts';
import { moderateAvatar } from './avatar-moderation.ts';
import {
  activeAvatarAccount,
  avatarAccounts,
  avatarCleanupQueued,
  avatarId,
  avatarUrl,
  clearAvatarCleanup,
  drainAvatarFile,
  queueAvatarCleanup,
  readAvatarFile,
  writeAvatarFile,
} from './avatar-store.ts';
import { decodeStored, digest, seal } from './crypto.ts';
import { isSiteAdministrator } from './installation.ts';
import { query } from './store.ts';

type Row = Record<string, unknown>;
type AvatarStatus = 'pending' | 'approved' | 'rejected';
type Review = { decision: 'approve' | 'reject'; reason?: string };
type ReviewActor = { id: string; name: string; source: 'vision' | 'admin' };
const minute = 60_000;
const invalid = () => new AccountError('头像请求格式无效', 400, 'INVALID_INPUT');
export const avatarUnauthorized = () => new AccountError('请登录', 401, 'UNAUTHORIZED');
const avatarForbidden = () => new AccountError('无权执行头像操作', 403, 'AVATAR_FORBIDDEN');
const reviewReason = (row: Row) =>
  row.review_reason ? decodeStored<string>(row.review_reason) : null;

function selfAvatar(row?: Row) {
  if (!row) return { status: 'none', url: null, note: null };
  return {
    status: row.status as AvatarStatus,
    url: row.status === 'approved' && row.storage_name ? avatarUrl(row.id) : null,
    note: reviewReason(row),
    submittedAt: Number(row.submitted_at),
  };
}

async function ownAvatarRow(userId: string) {
  const [row] = await query(
    `SELECT a.* ${avatarAccounts} WHERE a.user_id=? AND ${activeAvatarAccount}`,
    [userId],
  );
  return row;
}

export async function ownAvatar(userId: string) {
  return selfAvatar(await ownAvatarRow(userId));
}

async function avatarResponse(fn: () => Promise<Response>) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AccountError) return accountErrorResponse(error);
    if (error instanceof z.ZodError || error instanceof RequestBodyError)
      return accountErrorResponse(invalid());
    throw error;
  }
}

async function limit(key: string, windows: [number, number][]) {
  const retryAfter = await accountChange(async () => {
    for (const [max, duration] of windows) {
      const bucket = `avatar:${key}:${duration}`;
      try {
        await rateLimit(bucket, max, duration);
      } catch (error) {
        if (!(error instanceof AuthError) || error.status !== 429) throw error;
        const [row] = await query('SELECT expires FROM rate_limits WHERE id=?', [digest(bucket)]);
        return Math.max(1, Math.ceil((Number(row.expires) - Date.now()) / 1000));
      }
    }
    return null;
  });
  return retryAfter === null
    ? null
    : Response.json(
        { error: '头像操作过于频繁，请稍后重试', code: 'AVATAR_RATE_LIMITED' },
        {
          status: 429,
          headers: { 'Cache-Control': 'no-store', 'Retry-After': String(retryAfter) },
        },
      );
}

async function canUpload(request: Request, userId: string, lock = false) {
  if (lock) await query('SELECT id FROM users WHERE id=?' + rowLock(), [userId]);
  await requireAccountActive(userId);
  const [teacher] = await query(
    'SELECT teacher_status FROM teacher_applications WHERE user_id=?' + (lock ? rowLock() : ''),
    [userId],
  );
  if ((teacher && teacher.teacher_status !== 'verified') || (await isSiteAdministrator(userId)))
    throw avatarForbidden();
  await requireCompleteIdentity(request, userId);
}

async function upload(request: Request, userId: string) {
  await canUpload(request, userId);
  const { data, info } = await avatarImage(request);
  const id = randomUUID();
  const name = randomUUID() + '.webp';
  // Persist the cleanup intent before writing. Commit the avatar and claim the file together.
  await queueAvatarCleanup(name);
  let previous: unknown;
  try {
    await accountChange(async () => {
      await canUpload(request, userId, true);
      if (!(await avatarCleanupQueued(name)))
        throw new AccountError('头像保存暂不可用，请稍后重试', 503, 'AVATAR_BUSY');
      const [old] = await query('SELECT id,storage_name FROM account_avatars WHERE user_id=?', [
        userId,
      ]);
      previous = old?.storage_name;
      await writeAvatarFile(name, data);
      await queueAvatarCleanup(previous);
      if (old) await query('DELETE FROM account_avatars WHERE id=?', [String(old.id)]);
      const now = await databaseTime();
      await query(
        `INSERT INTO account_avatars (id,user_id,storage_name,mime,byte_size,width,height,status,submitted_at)
        VALUES (?,?,?,?,?,?,?,'pending',?)`,
        [id, userId, name, 'image/webp', data.length, info.width, info.height, now],
      );
      await identityAudit(userId, userId, 'avatar_submitted', { id, replaces: old?.id ?? null });
      await clearAvatarCleanup(name);
    });
  } finally {
    await drainAvatarFile(name).catch(() => {});
    if (typeof previous === 'string') await drainAvatarFile(previous).catch(() => {});
  }
  const result = await moderateAvatar(data);
  if (result)
    await applyReview(id, result, { id: 'avatar-vision', name: '视觉模型', source: 'vision' });
  const current = await ownAvatarRow(userId);
  return accountJson({ avatar: selfAvatar(current), uploadIsCurrent: current?.id === id }, 201);
}

async function picture(request: Request, where: string, id: string, published = false) {
  const find = async () =>
    (
      await query(
        `SELECT a.id,a.storage_name,a.mime,a.byte_size ${avatarAccounts}
        WHERE ${where} AND ${activeAvatarAccount} AND a.storage_name IS NOT NULL`,
        [id],
      )
    )[0];
  const row = await find();
  if (!row) throw notFound();
  const bytes = await readAvatarFile(String(row.storage_name), Number(row.byte_size));
  // A replacement, rejection or account deletion can commit while a file descriptor is open.
  if ((await find())?.id !== row.id) throw notFound();
  const headers = new Headers({
    'Cache-Control': published ? 'public, no-cache, must-revalidate' : 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': String(row.mime),
  });
  if (published) {
    const etag = `"${row.id}"`;
    headers.set('ETag', etag);
    const matches = request.headers
      .get('if-none-match')
      ?.split(',')
      .some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag);
    if (matches) return new Response(null, { status: 304, headers });
  }
  return new Response(bytes, { headers });
}

export function servePublicAvatar(request: Request, parts: string[]) {
  return avatarResponse(async () => {
    const id = parts[1];
    if (parts.length !== 2 || request.method !== 'GET' || !avatarId.test(id)) throw notFound();
    return picture(request, "a.id=? AND a.status='approved'", id, true);
  });
}

export function handleOwnAvatar(request: Request, parts: string[], userId: string) {
  return avatarResponse(async () => {
    // Bind later browser requests to the account whose dialog started them.
    const expectedOwner = request.headers.get('x-zhiqi-avatar-owner');
    if (expectedOwner !== null && expectedOwner !== userId) throw avatarForbidden();
    await requireAccountActive(userId);
    if (parts.length === 2 && request.method === 'GET')
      return accountJson({ avatar: await ownAvatar(userId) });
    if (parts.length === 2 && request.method === 'POST') return upload(request, userId);
    if (parts.length === 3 && parts[2] === 'preview' && request.method === 'GET')
      return picture(request, "a.user_id=? AND a.status='pending'", userId);
    throw notFound();
  });
}

const statusSchema = z.enum(['pending', 'approved', 'rejected']);
const cursorPattern = /^(\d{1,15})\.([a-f0-9-]{36})$/;
const itemSelect = `SELECT a.*,u.username,t.profile AS teacher_profile,i.body AS identity_body
  ${avatarAccounts} LEFT JOIN account_identities i ON i.user_id=u.id`;

function reviewItem(row: Row) {
  const profile = row.teacher_profile ?? row.identity_body;
  const name = profile ? decodeStored<{ realName?: string }>(profile).realName : null;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    username: String(row.username),
    realName: name ?? '',
    status: row.status as AvatarStatus,
    submittedAt: Number(row.submitted_at),
    reviewedAt: row.reviewed_at == null ? null : Number(row.reviewed_at),
    reviewerName:
      row.reviewer_id === 'deepseek-avatar-review' ? '历史系统审核' : (row.reviewer_name ?? null),
    reviewReason: reviewReason(row),
    previewUrl: row.storage_name ? `/api/admin/avatars/${row.id}/content` : null,
  };
}

async function queue(request: Request) {
  const search = new URL(request.url).searchParams;
  const status = statusSchema.parse(search.get('status') ?? 'pending');
  const size = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(search.get('limit') ?? 25);
  const cursor = search.get('cursor');
  const position = cursor && cursorPattern.exec(cursor);
  if (cursor !== null && (!position || !avatarId.test(position[2]))) throw invalid();
  const rows = await query(
    `${itemSelect} WHERE a.status=? AND ${activeAvatarAccount} ${
      position ? 'AND (a.submitted_at<? OR (a.submitted_at=? AND a.id<?))' : ''
    } ORDER BY a.submitted_at DESC,a.id DESC LIMIT ?`,
    position
      ? [status, Number(position[1]), Number(position[1]), position[2], size + 1]
      : [status, size + 1],
  );
  const items = rows.slice(0, size).map(reviewItem);
  const last = items.at(-1);
  return accountJson({
    items,
    nextCursor: rows.length > size && last ? `${last.submittedAt}.${last.id}` : null,
  });
}

async function applyReview(id: string, { decision, reason }: Review, actor: ReviewActor) {
  let discard: unknown;
  const result = await accountChange(async () => {
    // Upload, account deletion and both review paths hold the same transaction lock.
    // Lock the joined account rows too, since teacher certification can change independently.
    const [row] = await query(`${itemSelect} WHERE a.id=? AND ${activeAvatarAccount}` + rowLock(), [
      id,
    ]);
    if (!row || row.status !== 'pending') {
      if (actor.source === 'vision') return;
      if (!row) throw notFound();
      throw new AccountError('头像已经审核，请刷新列表', 409, 'AVATAR_REVIEW_CONFLICT');
    }
    const status = decision === 'approve' ? 'approved' : 'rejected';
    const now = await databaseTime();
    const review_reason = reason ? seal(JSON.stringify(reason)) : null;
    const storage_name = decision === 'approve' ? row.storage_name : null;
    if (decision === 'approve') {
      try {
        if (typeof storage_name !== 'string') throw notFound();
        await readAvatarFile(storage_name, Number(row.byte_size));
      } catch (error) {
        if (actor.source === 'vision' && error instanceof AccountError && error.status === 404)
          return;
        throw error;
      }
    } else {
      discard = row.storage_name;
      await queueAvatarCleanup(discard);
    }
    await query(
      `UPDATE account_avatars SET status=?,reviewed_at=?,reviewer_id=?,reviewer_name=?,review_reason=?,
       storage_name=? WHERE id=? AND status='pending'`,
      [status, now, actor.id, actor.name, review_reason, storage_name as string | null, id],
    );
    await identityAudit(actor.id, String(row.user_id), 'avatar_' + status, {
      id,
      source: actor.source,
      reviewerName: actor.name,
      reason: reason || null,
    });
    return {
      ...row,
      status,
      reviewed_at: now,
      reviewer_id: actor.id,
      reviewer_name: actor.name,
      review_reason,
      storage_name,
    };
  });
  if (typeof discard === 'string') await drainAvatarFile(discard).catch(() => {});
  return result;
}

async function decide(request: Request, id: string, admin: { id: string; username: string }) {
  const input = z
    .object({
      decision: z.enum(['approve', 'reject']),
      reason: z.string().trim().max(1000).optional(),
    })
    .strict()
    .parse(await readJson(request));
  if (input.decision === 'reject' && !input.reason) throw invalid();
  const row = await applyReview(id, input, { id: admin.id, name: admin.username, source: 'admin' });
  if (!row) throw notFound();
  return accountJson({ item: reviewItem(row) });
}

export function handleAvatarReview(
  request: Request,
  parts: string[],
  admin: { id: string; username: string },
) {
  return avatarResponse(async () => {
    if (parts[1] !== 'avatars') throw notFound();
    const throttled = await limit('review:' + admin.id, [[120, minute]]);
    if (throttled) return throttled;
    if (parts.length === 2 && request.method === 'GET') return queue(request);
    const [, , id, action] = parts;
    if (parts.length === 4 && avatarId.test(id)) {
      if (action === 'content' && request.method === 'GET') return picture(request, 'a.id=?', id);
      if (action === 'review' && request.method === 'POST') return decide(request, id, admin);
    }
    throw notFound();
  });
}
