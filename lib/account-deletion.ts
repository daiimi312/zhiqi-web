import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { contactHash, decodeStored, digest, seal, unseal } from './crypto.ts';
import { dataDir, query, decodeWorkspace, refreshWorkspaceRostersForTeam } from './store.ts';
import { splitChunks } from './core.ts';
import { browserSessionToken, rateLimit, verifyPassword } from './auth.ts';
import { sendVerificationEmail } from './mail.ts';
import { isSiteAdministrator } from './installation.ts';
import {
  AccountError,
  accountChange,
  accountJson,
  databaseTime,
  databaseTimeExpression,
  forbidden,
  rowLock,
  notFound,
} from './account-identity.ts';
import { readJson } from './api-errors.ts';
import { removedTeacher, removedStudent } from './account-schema.ts';
import { drainAvatarFile, removeAccountAvatar } from './avatar-store.ts';
import { detachAdvisedCompetitions } from './advised-competitions.ts';
import { archiveCompetition } from './account-teams.ts';
import type { MaterialItem } from './v2-types.ts';

const hour = 3600000;
const coolingPeriod = 72 * hour;
const expiryError = () => new AccountError('已到注销期限，无法撤销', 409, 'DELETION_EXPIRED');

export async function deletionView(userId: string) {
  const [row] = await query(
    'SELECT requested_at,delete_at FROM account_deletions WHERE user_id=?',
    [userId],
  );
  return row
    ? {
        status: 'pending' as const,
        requestedAt: Number(row.requested_at),
        deleteAt: Number(row.delete_at),
        remainingMs: Math.max(0, Number(row.delete_at) - (await databaseTime())),
      }
    : null;
}

async function deletionAdvice(userId: string) {
  const leaders = await query(
    `SELECT t.id FROM team_members m JOIN teams t ON t.id=m.team_id
    WHERE m.user_id=? AND m.role='leader' AND t.dissolved_at IS NULL`,
    [userId],
  );
  const [unresolved] = await query(
    `SELECT v.pack_id FROM pack_versions v
    LEFT JOIN team_workspaces tw ON tw.workspace_id=v.workspace_id
    LEFT JOIN teams t ON t.id=tw.team_id
    WHERE v.actor_id=? AND v.state='submitted' AND t.id IS NOT NULL AND t.dissolved_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM pack_versions newer WHERE newer.pack_id=v.pack_id AND newer.version>v.version
      AND newer.state IN ('submitted','reviewed'))
    AND NOT EXISTS(SELECT 1 FROM team_members m WHERE m.team_id=t.id AND m.role='leader' AND m.user_id<>?) LIMIT 1`,
    [userId, userId],
  );
  const checks = [
    [
      'competitions',
      'SELECT c.id FROM competitions c WHERE c.owner_id=? AND NOT EXISTS(SELECT 1 FROM competition_account_rules r WHERE r.competition_id=c.id AND r.archived_at IS NOT NULL)',
    ],
    ['advisedTeams', 'SELECT team_id FROM team_teachers WHERE teacher_user_id=?'],
    ['notices', 'SELECT id FROM teacher_notices WHERE teacher_id=?'],
    [
      'templates',
      'SELECT id FROM competition_notice_templates WHERE created_by=? UNION SELECT id FROM notice_templates WHERE teacher_id=?',
    ],
  ] as const;
  const teacherWarnings = [];
  for (const [kind, sql] of checks) {
    const rows = await query(sql, kind === 'templates' ? [userId, userId] : [userId]);
    if (rows.length) teacherWarnings.push({ kind, count: rows.length });
  }
  return {
    blockers: [
      ...(leaders.length
        ? [{ code: 'ACTIVE_TEAM_LEADER', teamIds: leaders.map((row) => String(row.id)) }]
        : []),
      ...(unresolved ? [{ code: 'PACK_SUBMISSION_PENDING' }] : []),
    ],
    teacherWarnings,
  };
}

async function queueMail(contact: string, text: string, now: number) {
  if (contact)
    await query(
      'INSERT INTO account_deletion_mail (id,body,next_attempt,expires_at) VALUES (?,?,?,?)',
      [randomUUID(), seal(JSON.stringify({ contact, text })), now, now + 7 * 24 * hour],
    );
}

type Mail = typeof sendVerificationEmail;
export async function handleDeletion(
  request: Request,
  userId: string,
  action?: string,
  send: Mail = sendVerificationEmail,
) {
  if (await isSiteAdministrator(userId)) throw forbidden();
  if (!action && request.method === 'GET')
    return accountJson({ deletion: await deletionView(userId), ...(await deletionAdvice(userId)) });
  if (request.method !== 'POST') throw notFound();
  if (action === 'code') {
    const { action: purpose } = z
      .object({ action: z.enum(['apply', 'cancel']) })
      .strict()
      .parse(await readJson(request));
    await rateLimit('deletion-code:' + userId, 1, 60000);
    const code = String(randomInt(100000, 1000000));
    const challenge = await accountChange(async () => {
      const deletion = await deletionView(userId);
      if (purpose === 'cancel' && (!deletion || !deletion.remainingMs)) throw expiryError();
      if (purpose === 'apply' && deletion)
        throw new AccountError('已申请注销', 409, 'ACCOUNT_DELETION_PENDING');
      const [user] = await query('SELECT contact,contact_verified FROM users WHERE id=?', [userId]);
      if (!user?.contact_verified) throw new AccountError('请先验证账号邮箱', 403, 'FORBIDDEN');
      const contact = unseal(String(user.contact)).toString();
      const id = randomUUID();
      await query('DELETE FROM challenges WHERE expires<=?', [await databaseTime()]);
      await query(
        'INSERT INTO challenges (id,contact_hash,purpose,code_hash,expires) VALUES (?,?,?,?,?)',
        [
          id,
          contactHash('deletion:' + userId + ':' + contact),
          'delete-' + purpose,
          contactHash(id + ':' + code),
          (await databaseTime()) + 600000,
        ],
      );
      return { id, contact };
    });
    try {
      await send(challenge.contact, `知期注销账号验证码为 ${code}，10 分钟内有效。`);
    } catch {
      await query('DELETE FROM challenges WHERE id=?', [challenge.id]);
      throw new AccountError('邮箱验证码发送失败，请稍后重试', 503, 'EMAIL_UNAVAILABLE');
    }
    return accountJson({ challengeId: challenge.id, message: '验证码已发送至账号邮箱' });
  }
  if (action !== 'apply' && action !== 'cancel') throw notFound();
  const input = z
    .object({
      password: z.string().min(1).max(200),
      challengeId: z.uuid(),
      code: z.string().regex(/^\d{6}$/),
      confirmed: z.boolean().optional(),
      confirmedAgain: z.boolean().optional(),
      acknowledgeRetainedDocuments: z.boolean().optional(),
    })
    .strict()
    .parse(await readJson(request));
  if (
    !input.confirmed ||
    !input.confirmedAgain ||
    (action === 'apply' && !input.acknowledgeRetainedDocuments)
  )
    throw new AccountError('请完成二次确认并确认原始文档保留说明', 400, 'CONFIRMATION_REQUIRED');
  await rateLimit('deletion-verify:' + userId, 10, 600000);
  await rateLimit('deletion-challenge:' + input.challengeId, 5, 600000);
  const deletion = await accountChange(async () => {
    const [user] = await query(
      'SELECT contact,password,contact_verified FROM users WHERE id=?' + rowLock(),
      [userId],
    );
    if (!user || !(await verifyPassword(input.password, String(user.password))))
      throw new AccountError('账号或密码不正确', 401, 'INVALID_CREDENTIALS');
    if (await isSiteAdministrator(userId)) throw forbidden();
    if (!user.contact_verified) throw forbidden();
    const contact = unseal(String(user.contact)).toString();
    const now = await databaseTime();
    const current = await deletionView(userId);
    if (action === 'cancel' && (!current || now >= current.deleteAt)) throw expiryError();
    if (action === 'apply' && current)
      throw new AccountError('已申请注销', 409, 'ACCOUNT_DELETION_PENDING');
    const [challenge] = await query(
      'SELECT purpose,contact_hash,code_hash,expires FROM challenges WHERE id=?' + rowLock(),
      [input.challengeId],
    );
    const expected = Buffer.from(contactHash(input.challengeId + ':' + input.code));
    const stored = Buffer.from(String(challenge?.code_hash ?? ''));
    if (
      !challenge ||
      challenge.purpose !== 'delete-' + action ||
      challenge.contact_hash !== contactHash('deletion:' + userId + ':' + contact) ||
      Number(challenge.expires) <= now ||
      stored.length !== expected.length ||
      !timingSafeEqual(stored, expected)
    )
      throw new AccountError('验证码不正确或已过期', 400, 'INVALID_CODE');
    if (action === 'apply') {
      const { blockers } = await deletionAdvice(userId);
      if (blockers.length)
        throw new AccountError(
          '请先转让队长、退出或解散队伍，并处理待审提交',
          409,
          'DELETION_BLOCKED',
          { blockers },
        );
      await query('INSERT INTO account_deletions (user_id,requested_at,delete_at) VALUES (?,?,?)', [
        userId,
        now,
        now + coolingPeriod,
      ]);
      const token = browserSessionToken(request);
      await query('DELETE FROM sessions WHERE user_id=? AND token<>?', [
        userId,
        token ? digest(token) : '',
      ]);
      await query('DELETE FROM admin_sessions WHERE user_id=?', [userId]);
      await queueMail(contact, '你已申请注销知期账号。72 小时内可以登录撤销申请。', now);
    } else {
      await query(
        'DELETE FROM account_deletions WHERE user_id=? AND delete_at>' + databaseTimeExpression(),
        [userId],
      );
      if (await deletionView(userId)) throw expiryError();
      await queueMail(contact, '你已撤销知期账号注销申请。', now);
    }
    await query('DELETE FROM challenges WHERE id=?', [input.challengeId]);
    return deletionView(userId);
  });
  void flushDeletionMail(send).catch(() => undefined);
  return accountJson({ deletion });
}

const insertIgnore = () => (process.env.DATABASE_URL ? 'INSERT IGNORE' : 'INSERT OR IGNORE');

async function queueFile(folder: 'uploads' | 'imports', value: unknown) {
  if (
    typeof value !== 'string' ||
    !value ||
    value !== path.basename(value) ||
    value === '.' ||
    value === '..'
  )
    return;
  await query(insertIgnore() + ' INTO account_cleanup_files (folder,storage_name) VALUES (?,?)', [
    folder,
    value,
  ]);
}

async function removeWorkspaceFiles(
  table: string,
  column: string,
  condition: string,
  params: string[],
  folder: 'uploads' | 'imports',
) {
  for (const row of await query(
    'SELECT ' + column + ' AS storage_name FROM ' + table + ' WHERE ' + condition,
    params,
  ))
    await queueFile(folder, row.storage_name);
  await query('DELETE FROM ' + table + ' WHERE ' + condition, params);
}

async function deletePersonalWorkspace(id: string, workspace: ReturnType<typeof decodeWorkspace>) {
  for (const document of workspace.documents) await queueFile('uploads', document.path);
  for (const row of await query('SELECT body FROM materials WHERE workspace_id=?', [id]))
    for (const file of decodeStored<MaterialItem>(row.body).files)
      await queueFile('uploads', file.storageName);
  await removeWorkspaceFiles('pack_exports', 'storage_name', 'workspace_id=?', [id], 'uploads');
  await removeWorkspaceFiles('import_jobs', 'id', 'workspace_id=?', [id], 'imports');
  await query(
    'DELETE FROM voice_note_authors WHERE note_id IN (SELECT id FROM voice_notes WHERE workspace_id=?)',
    [id],
  );
  await removeWorkspaceFiles('voice_notes', 'audio_path', 'workspace_id=?', [id], 'uploads');
  for (const table of [
    'materials',
    'verification_reports',
    'workspace_members',
    'notice_claims',
    'team_notice_claims',
    'pack_annotations',
    'pack_versions',
    'packs',
    'dissolved_team_personal_workspaces',
    'user_chunks',
    'user_workspaces',
  ])
    await query(
      'DELETE FROM ' +
        table +
        ' WHERE ' +
        (table === 'user_workspaces' ? 'id' : 'workspace_id') +
        '=?',
      [id],
    );
}

async function retainedWorkspace(
  id: string,
  ownerId: string,
  workspace: ReturnType<typeof decodeWorkspace>,
  removedMembers: Set<string>,
  privateDocuments: Set<string>,
  keepSharedDocuments: boolean,
) {
  // Ordinary shared documents survive. Items sourced from the departing account's voice notes and
  // personal Q&A or qualification results are outside the retained team record.
  const remainingVoiceDocuments = new Set(
    (
      await query(
        'SELECT applied_document_id FROM voice_notes WHERE workspace_id=? AND applied_document_id IS NOT NULL',
        [id],
      )
    ).map((note) => String(note.applied_document_id)),
  );
  const removedDocuments = new Set(
    workspace.documents
      .filter(
        (document) =>
          !keepSharedDocuments ||
          privateDocuments.has(document.id) ||
          (ownerId === id &&
            document.sourceKind === 'meeting-note' &&
            !remainingVoiceDocuments.has(document.id)),
      )
      .map((document) => document.id),
  );
  for (const document of workspace.documents.filter((item) => removedDocuments.has(item.id)))
    await queueFile('uploads', document.path);
  workspace.documents = workspace.documents.filter((item) => !removedDocuments.has(item.id));
  const removedFields = new Set(
    workspace.fields
      .filter((field) => removedDocuments.has(field.source.documentId))
      .map((field) => field.id),
  );
  workspace.fields = workspace.fields.filter((field) => !removedFields.has(field.id));
  workspace.tasks = workspace.tasks
    .filter(
      (task) =>
        !removedDocuments.has(task.source?.documentId ?? '') &&
        !removedFields.has(task.fieldId ?? ''),
    )
    .map((task) =>
      removedMembers.has(task.assigneeMemberId ?? '') ? { ...task, assigneeMemberId: null } : task,
    );
  if (ownerId === id) {
    workspace.messages = [];
    delete workspace.eligibility;
  }
  await query('UPDATE user_workspaces SET owner_id=?,body=? WHERE id=?', [
    ownerId,
    seal(JSON.stringify(workspace)),
    id,
  ]);
  await query('UPDATE user_chunks SET body=? WHERE workspace_id=?', [
    seal(JSON.stringify(workspace.documents.flatMap(splitChunks))),
    id,
  ]);
  for (const table of [
    'packs',
    'pack_versions',
    'pack_exports',
    'pack_annotations',
    'materials',
    'workspace_members',
  ])
    await query('UPDATE ' + table + ' SET owner_id=? WHERE workspace_id=? AND owner_id<>?', [
      ownerId,
      id,
      ownerId,
    ]);
  for (const fieldId of removedFields) {
    const materials = await query(
      'SELECT body FROM materials WHERE workspace_id=? AND field_id=?',
      [id, fieldId],
    );
    for (const item of materials)
      for (const file of decodeStored<MaterialItem>(item.body).files)
        await queueFile('uploads', file.storageName);
    await query('DELETE FROM materials WHERE workspace_id=? AND field_id=?', [id, fieldId]);
  }
}

async function cleanupAccount(userId: string) {
  return accountChange(async () => {
    const now = await databaseTime();
    const [row] = await query(
      `SELECT u.id,u.contact,u.contact_hash,a.teacher_status,a.school_email_hash,d.delete_at
      FROM account_deletions d JOIN users u ON u.id=d.user_id
      LEFT JOIN teacher_applications a ON a.user_id=u.id WHERE u.id=?`,
      [userId],
    );
    if (!row || Number(row.delete_at) > now) return false;
    if (await isSiteAdministrator(userId)) return false;
    const replacement = row.teacher_status ? removedTeacher : removedStudent;
    const owned = await query('SELECT id,body FROM user_workspaces WHERE owner_id=?' + rowLock(), [
      userId,
    ]);
    const privateVoice = await query(
      `SELECT n.id,n.audio_path,n.workspace_id,n.applied_document_id FROM voice_notes n
      LEFT JOIN voice_note_authors a ON a.note_id=n.id WHERE COALESCE(a.user_id,n.owner_id)=?`,
      [userId],
    );
    const memberships = await query(
      'SELECT id,workspace_id FROM workspace_members WHERE user_id=?',
      [userId],
    );
    const teamMemberships = await query('SELECT team_id FROM team_members WHERE user_id=?', [
      userId,
    ]);
    const advisorTeams = await query('SELECT team_id FROM team_teachers WHERE teacher_user_id=?', [
      userId,
    ]);
    const affected = new Set([
      ...owned.map((item) => String(item.id)),
      ...privateVoice.map((item) => String(item.workspace_id)),
      ...memberships.map((item) => String(item.workspace_id)),
    ]);
    await removeWorkspaceFiles('import_jobs', 'id', 'owner_id=?', [userId], 'imports');
    for (const note of privateVoice) {
      await queueFile('uploads', note.audio_path);
      await query('DELETE FROM voice_note_authors WHERE note_id=?', [String(note.id)]);
      await query('DELETE FROM voice_notes WHERE id=?', [String(note.id)]);
    }
    for (const id of affected) {
      const [item] = await query(
        'SELECT body,owner_id FROM user_workspaces WHERE id=?' + rowLock(),
        [id],
      );
      if (!item) continue;
      const [shared] = await query(
        `SELECT workspace_id FROM team_workspaces WHERE workspace_id=?
        UNION SELECT workspace_id FROM team_notice_claims WHERE workspace_id=?`,
        [id, id],
      );
      const [submitted] = await query(
        "SELECT workspace_id FROM pack_versions WHERE workspace_id=? AND state IN ('submitted','reviewed') LIMIT 1",
        [id],
      );
      const mine = item.owner_id === userId;
      const workspace = decodeWorkspace(item.body);
      if (mine && !shared && !submitted) {
        await deletePersonalWorkspace(id, workspace);
      } else {
        const removed = new Set(
          memberships
            .filter((member) => member.workspace_id === id)
            .map((member) => String(member.id)),
        );
        const documents = new Set(
          privateVoice
            .filter((note) => note.workspace_id === id && note.applied_document_id)
            .map((note) => String(note.applied_document_id)),
        );
        await retainedWorkspace(
          id,
          mine ? id : String(item.owner_id),
          workspace,
          removed,
          documents,
          !mine || Boolean(shared),
        );
        if (mine)
          await query('UPDATE voice_notes SET owner_id=? WHERE workspace_id=? AND owner_id=?', [
            id,
            id,
            userId,
          ]);
      }
    }
    const competitions = await query(
      `SELECT c.id FROM competitions c WHERE c.owner_id=? OR EXISTS(
        SELECT 1 FROM advised_competitions ac WHERE ac.competition_id=c.id AND ac.owner_id=?
        AND NOT EXISTS(SELECT 1 FROM competition_teams ct JOIN team_teachers tt ON tt.team_id=ct.team_id
          WHERE ct.competition_id=c.id AND ct.status='active' AND tt.teacher_user_id<>?))`,
      [userId, userId, userId],
    );
    for (const competition of competitions) await archiveCompetition(String(competition.id), now);
    for (const [table, column] of [
      ['competitions', 'owner_id'],
      ['teams', 'created_by'],
      ['competition_collaborators', 'invited_by'],
      ['advised_competitions', 'owner_id'],
      ['team_teachers', 'added_by'],
      ['teacher_notices', 'teacher_id'],
      ['competition_notice_authors', 'user_id'],
      ['classes', 'teacher_id'],
      ['team_workspaces', 'linked_by'],
      ['team_notice_claims', 'claimed_by'],
      ['pack_versions', 'actor_id'],
      ['pack_annotations', 'author_id'],
      ['pack_exports', 'created_by'],
      ['teacher_applications', 'reviewed_by'],
      ['notice_collaborators', 'invited_by'],
    ])
      await query('UPDATE ' + table + ' SET ' + column + '=? WHERE ' + column + '=?', [
        replacement,
        userId,
      ]);

    for (const [table, column] of [
      ['sessions', 'user_id'],
      ['admin_sessions', 'user_id'],
      ['user_profiles', 'owner_id'],
      ['verification_reports', 'owner_id'],
      ['notice_receipts', 'user_id'],
      ['team_notice_receipts', 'user_id'],
      ['notice_claims', 'user_id'],
      ['class_members', 'user_id'],
      ['team_members', 'user_id'],
      ['team_teachers', 'teacher_user_id'],
      ['competition_collaborators', 'user_id'],
      ['notice_collaborators', 'user_id'],
      ['workspace_members', 'user_id'],
      ['invitations', 'created_by'],
      ['notice_templates', 'teacher_id'],
      ['competition_notice_templates', 'created_by'],
      ['legacy_class_migrations', 'student_user_id'],
      ['account_notifications', 'user_id'],
      ['account_identities', 'user_id'],
      ['username_changes', 'user_id'],
      ['account_identity_audits', 'user_id'],
      ['audit_events', 'actor_id'],
      ['teacher_applications', 'user_id'],
    ])
      await query('DELETE FROM ' + table + ' WHERE ' + column + '=?', [userId]);
    for (const team of teamMemberships) await refreshWorkspaceRostersForTeam(String(team.team_id));
    for (const team of advisorTeams) await detachAdvisedCompetitions(String(team.team_id));
    const contact = unseal(String(row.contact)).toString();
    await query('DELETE FROM challenges WHERE contact_hash IN (?,?)', [
      String(row.contact_hash),
      contactHash('deletion:' + userId + ':' + contact),
    ]);
    await query('DELETE FROM account_email_locks WHERE contact_hash IN (?,?)', [
      String(row.contact_hash),
      String(row.school_email_hash ?? ''),
    ]);
    await queueMail(contact, '你的知期账号已完成注销。', now);
    await query('DELETE FROM account_deletions WHERE user_id=?', [userId]);
    await removeAccountAvatar(userId);
    await query('DELETE FROM users WHERE id=?', [userId]);
    return true;
  });
}

export async function flushDeletionMail(send: Mail = sendVerificationEmail) {
  const now = await databaseTime();
  await query('DELETE FROM account_deletion_mail WHERE expires_at<=?', [now]);
  const pending = await query(
    'SELECT id FROM account_deletion_mail WHERE next_attempt<=? ORDER BY next_attempt,id LIMIT 20',
    [now],
  );
  for (const { id } of pending) {
    const mail = await accountChange(async () => {
      const [row] = await query(
        'SELECT body FROM account_deletion_mail WHERE id=? AND next_attempt<=?',
        [String(id), now],
      );
      if (row)
        await query('UPDATE account_deletion_mail SET next_attempt=? WHERE id=?', [
          now + 60000,
          String(id),
        ]);
      return row && decodeStored<{ contact: string; text: string }>(row.body);
    });
    if (!mail) continue;
    try {
      await send(mail.contact, mail.text);
      await query('DELETE FROM account_deletion_mail WHERE id=?', [String(id)]);
    } catch {
      // The persisted lease schedules another attempt. Never log the address or message.
    }
  }
}

export async function sweepAccountDeletions(send: Mail = sendVerificationEmail) {
  const due = await query(
    'SELECT user_id FROM account_deletions WHERE delete_at<=? ORDER BY delete_at LIMIT 50',
    [await databaseTime()],
  );
  let removed = 0;
  for (const row of due) {
    try {
      if (await cleanupAccount(String(row.user_id))) removed++;
    } catch {
      console.error('[account-deletion] database cleanup deferred');
    }
  }
  const files = await query('SELECT folder,storage_name FROM account_cleanup_files LIMIT 200');
  for (const item of files) {
    const folder = String(item.folder);
    const name = String(item.storage_name);
    if (folder === 'avatars') {
      await drainAvatarFile(name).catch(() => {
        console.error('[account-deletion] avatar file cleanup deferred');
      });
      continue;
    }
    if (
      !['uploads', 'imports'].includes(folder) ||
      name !== path.basename(name) ||
      name === '.' ||
      name === '..'
    )
      continue;
    try {
      await unlink(path.join(dataDir, folder, name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await query('DELETE FROM account_cleanup_files WHERE folder=? AND storage_name=?', [
        folder,
        name,
      ]);
    } catch {
      console.error('[account-deletion] file cleanup deferred');
    }
  }
  await flushDeletionMail(send);
  return removed;
}

let scheduled: ReturnType<typeof setInterval> | undefined;
let lastRun = 0;
let running: Promise<unknown> | undefined;

export function runScheduledDeletionSweep() {
  if (running) return running;
  lastRun = Date.now();
  running = sweepAccountDeletions()
    .catch(() => {
      console.error('[account-deletion] sweep deferred');
    })
    .finally(() => {
      running = undefined;
    });
  return running;
}

export function startDeletionSweeper() {
  if (scheduled) return;
  void runScheduledDeletionSweep();
  scheduled = setInterval(() => {
    void runScheduledDeletionSweep();
  }, 60000);
  scheduled.unref();
}

export function lazyDeletionSweep() {
  if (Date.now() - lastRun >= 60000) void runScheduledDeletionSweep();
}
