import { z } from 'zod';
import { readJson } from './api-errors.ts';
import { rateLimit, verifyPassword } from './auth.ts';
import { handleDeletion } from './account-deletion.ts';
import {
  AccountError,
  accountChange,
  accountJson,
  annotationAuthor,
  databaseTime,
  handleOrganizationAdmin,
  identityAudit,
  identityView,
  notFound,
  requireAccountActive,
  rowLock,
  storeIdentity,
} from './account-identity.ts';
import { teamMembers } from './account-teams.ts';
import { decodeStored } from './crypto.ts';
import { query } from './store.ts';

const username = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_]{3,40}$/)
  .transform((value) => value.toLowerCase());
const blockedName =
  /^(?:admin(?:istrator)?|root|system|support|security|official|moderator|teacher|webmaster|zhiqi|客服|官方)[_0-9]*$/i;
const cooldown = 30 * 24 * 3600000;

async function changeUsername(request: Request, userId: string) {
  const input = z
    .object({ username, password: z.string().min(1).max(200) })
    .strict()
    .parse(await readJson(request));
  if (blockedName.test(input.username))
    throw new AccountError('该用户名不可使用', 400, 'INVALID_INPUT');
  await rateLimit('username-change:' + userId, 10, 300000);
  return accountChange(async () => {
    await requireAccountActive(userId);
    const [user] = await query('SELECT username,password FROM users WHERE id=?' + rowLock(), [
      userId,
    ]);
    if (!(await verifyPassword(input.password, String(user.password))))
      throw new AccountError('账号或密码不正确', 401, 'INVALID_CREDENTIALS');
    const [last] = await query('SELECT changed_at FROM username_changes WHERE user_id=?', [userId]);
    const now = await databaseTime();
    const next = last ? Number(last.changed_at) + cooldown : null;
    if (input.username === user.username) return { username: input.username, nextChangeAt: next };
    if (next !== null && now < next)
      throw new AccountError('用户名每 30 天可以修改一次', 409, 'USERNAME_COOLDOWN', {
        nextChangeAt: next,
      });
    const [duplicate] = await query('SELECT id FROM users WHERE LOWER(username)=? AND id<>?', [
      input.username,
      userId,
    ]);
    if (duplicate) throw new AccountError('该用户名已被使用', 409, 'USERNAME_TAKEN');
    await query('UPDATE users SET username=? WHERE id=?', [input.username, userId]);
    if (last)
      await query('UPDATE username_changes SET changed_at=? WHERE user_id=?', [now, userId]);
    else
      await query('INSERT INTO username_changes (user_id,changed_at) VALUES (?,?)', [userId, now]);
    await identityAudit(userId, userId, 'username_changed', {
      before: user.username,
      after: input.username,
    });
    return { username: input.username, nextChangeAt: now + cooldown };
  });
}

async function unreadCount(userId: string) {
  const [row] = await query(
    'SELECT COUNT(*) AS n FROM account_notifications WHERE user_id=? AND read_at IS NULL',
    [userId],
  );
  return Number(row.n);
}

export async function handleAccountApi(request: Request, parts: string[], userId: string) {
  if (parts[0] !== 'account') return null;
  const [, id, action] = parts;
  const method = request.method;
  if (id === 'deletion' && parts.length <= 3) return handleDeletion(request, userId, action);
  await requireAccountActive(userId);
  if (id === 'identity' && parts.length === 2) {
    if (method === 'GET') return accountJson(await identityView(userId));
    if (method === 'PUT') return accountJson(await storeIdentity(userId, await readJson(request)));
  }
  if (id === 'username' && parts.length === 2 && method === 'POST')
    return accountJson(await changeUsername(request, userId));
  if (id === 'notifications' && parts.length === 2 && method === 'GET') {
    const rows = await query(
      'SELECT id,competition_id,team_id,event_type,message,created_at,read_at FROM account_notifications WHERE user_id=? ORDER BY created_at DESC,id LIMIT 200',
      [userId],
    );
    return accountJson({
      notifications: rows.map((row) => ({
        id: String(row.id),
        competitionId: String(row.competition_id),
        teamId: String(row.team_id),
        type: String(row.event_type),
        message: String(row.message),
        createdAt: Number(row.created_at),
        readAt: row.read_at == null ? null : Number(row.read_at),
      })),
      unreadCount: await unreadCount(userId),
    });
  }
  if (id === 'notifications' && action === 'read' && parts.length === 3 && method === 'POST') {
    const { ids } = z
      .object({ ids: z.array(z.uuid()).max(200).optional() })
      .strict()
      .parse(await readJson(request));
    const time = await databaseTime();
    if (!ids)
      await query(
        'UPDATE account_notifications SET read_at=? WHERE user_id=? AND read_at IS NULL',
        [time, userId],
      );
    else if (ids.length)
      await query(
        'UPDATE account_notifications SET read_at=? WHERE user_id=? AND read_at IS NULL AND id IN (' +
          ids.map(() => '?').join(',') +
          ')',
        [time, userId, ...ids],
      );
    return accountJson({ unreadCount: await unreadCount(userId) });
  }
  throw notFound();
}

async function archivedCompetitionDetails(id: string, partial = false) {
  const teams = await query(
    `SELECT t.id,t.name,ct.status FROM competition_teams ct JOIN teams t ON t.id=ct.team_id
    WHERE ct.competition_id=? ${partial ? "AND ct.status='archived'" : ''} ORDER BY t.created_at,t.id`,
    [id],
  );
  const notices = await query(
    'SELECT notice_id,title,created_at,due_at,require_pack FROM competition_notices WHERE competition_id=?',
    [id],
  );
  const submissions = [];
  for (const team of teams) {
    const versions = await query(
      `SELECT v.pack_id,v.workspace_id,v.version,v.state,v.body,v.created_at
      FROM team_workspaces w JOIN pack_versions v ON v.workspace_id=w.workspace_id
      WHERE w.team_id=? AND v.state IN ('submitted','reviewed') ORDER BY v.pack_id,v.version`,
      [String(team.id)],
    );
    for (const version of versions) {
      const body = decodeStored<{
        title: string;
        sections: { id: string; title: string; content: string }[];
      }>(version.body);
      const annotations = await query(
        'SELECT id,author_id,author_role,body,created_at FROM pack_annotations WHERE pack_id=? AND version=? ORDER BY created_at',
        [String(version.pack_id), Number(version.version)],
      );
      submissions.push({
        teamId: String(team.id),
        packId: String(version.pack_id),
        workspaceId: String(version.workspace_id),
        version: Number(version.version),
        status: String(version.state),
        title: body.title,
        sections: body.sections?.map(({ id, title, content }) => ({ id, title, content })) ?? [],
        annotations: await Promise.all(
          annotations.map(async (annotation) => ({
            id: String(annotation.id),
            ...decodeStored<{ sectionId: string | null; body: string }>(annotation.body),
            authorName: await annotationAuthor(String(annotation.author_id)),
            authorRole: String(annotation.author_role),
            createdAt: Number(annotation.created_at),
          })),
        ),
        createdAt: Number(version.created_at),
      });
    }
  }
  return {
    teams: await Promise.all(
      teams.map(async (team) => ({
        id: String(team.id),
        name: String(team.name),
        status: String(team.status),
        members: await teamMembers(String(team.id)),
      })),
    ),
    notices: notices.map((row) => ({
      id: String(row.notice_id),
      title: String(row.title),
      createdAt: Number(row.created_at),
      dueAt: row.due_at == null ? null : Number(row.due_at),
      requirePack: Boolean(row.require_pack),
    })),
    submissions,
  };
}

export async function handleAccountAdmin(request: Request, parts: string[], actorId: string) {
  const [, resource, id, action] = parts;
  if (resource === 'organizations' && parts.length <= 3)
    return handleOrganizationAdmin(request, id);
  if (
    resource === 'users' &&
    action === 'identity' &&
    parts.length === 4 &&
    request.method === 'PUT'
  ) {
    const input = z
      .object({ reason: z.string().trim().min(1).max(1000) })
      .passthrough()
      .parse(await readJson(request));
    const { reason, ...fields } = input;
    return accountJson({
      identity: await storeIdentity(z.uuid().parse(id), fields, actorId, reason),
    });
  }
  if (resource === 'account-deletions' && parts.length === 2 && request.method === 'GET') {
    const rows =
      await query(`SELECT u.id,u.username,d.requested_at,d.delete_at FROM account_deletions d
      JOIN users u ON u.id=d.user_id ORDER BY d.delete_at,d.user_id`);
    const now = await databaseTime();
    return accountJson({
      deletions: rows.map((row) => ({
        userId: String(row.id),
        username: String(row.username),
        status: Number(row.delete_at) <= now ? 'due' : 'pending',
        requestedAt: Number(row.requested_at),
        deleteAt: Number(row.delete_at),
      })),
    });
  }
  if (resource === 'archived-competitions' && parts.length <= 3 && request.method === 'GET') {
    const rows =
      await query(`SELECT c.id,c.name,c.description,c.owner_id,r.archived_at FROM competitions c
      LEFT JOIN competition_account_rules r ON r.competition_id=c.id
      WHERE r.archived_at IS NOT NULL OR EXISTS(SELECT 1 FROM competition_teams ct
        WHERE ct.competition_id=c.id AND ct.status='archived') ORDER BY c.name,c.id`);
    const competitions = await Promise.all(
      rows.map(async (row) => ({
        id: String(row.id),
        name: String(row.name),
        description: String(row.description ?? ''),
        ownerName: await annotationAuthor(String(row.owner_id)),
        archivedAt: row.archived_at == null ? null : Number(row.archived_at),
      })),
    );
    if (!id) return accountJson({ competitions });
    const competition = competitions.find((row) => row.id === id);
    if (!competition) throw notFound();
    return accountJson({
      competition,
      ...(await archivedCompetitionDetails(id, competition.archivedAt == null)),
    });
  }
  return null;
}
