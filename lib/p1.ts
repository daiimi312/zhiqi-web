import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Field, Task, Workspace } from './types.ts';
import { dataDir, digest, contactHash, seal, unseal, decodeStored } from './crypto.ts';
import { competitionManagerParams, managesCompetition } from './advised-competitions.ts';
import {
  canUseWorkspaceOwnerOperations,
  currentOwnerId,
  decodeWorkspace,
  getWorkspace,
  insertChunks,
  linkUnassignedWorkspaces,
  query,
  refreshTeamWorkspaceMembers,
  saveWorkspace,
  transaction,
  withOwner,
  mutateWorkspace,
  teamWorkspaceScope,
} from './store.ts';
import { calendar, draftTasks, splitChunks } from './core.ts';
import {
  confirmLinkedTasks,
  fieldPatchSchema,
  normalizeTimelineDate,
  taskPatchSchema,
  updateLinkedTask,
  updateTimelineFromField,
} from './task-timeline.ts';
import { listMaterials, getMaterial, saveMaterial } from './v2-store.ts';
import { getMaterialsPayload, syncMaterials } from './remind.ts';
import {
  markMaterialRemindersRead,
  readMaterialFile,
  removeMaterialFile,
  updateMaterialStatus,
  uploadMaterialFile,
  MaterialUploadError,
} from './remind.ts';
import type { MaterialItem } from './v2-types.ts';
import { requireTeacher, teacherStatusFor } from './teacher-auth.ts';
import { readJson } from './api-errors.ts';
import { teamTeachers } from './team-teachers.ts';
import {
  accountChange,
  AccountError,
  annotationAuthor,
  visibleMember,
} from './account-identity.ts';
import { checkSchools, leaderRequired, teamRule } from './account-teams.ts';
import { approvedAvatarIdFor, avatarUrl } from './avatar-store.ts';

export class P1Error extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'P1Error';
    this.status = status;
  }
}

const decode = decodeStored;
const iso = (time: unknown) => new Date(Number(time)).toISOString();
const timestamp = () => Date.now();
const roleSchema = z.enum(['teacher', 'student']);
const classNameSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();
const invitationSchema = z
  .object({
    role: roleSchema.optional(),
    expiresInHours: z.number().int().min(1).max(720).optional(),
    maxUses: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export type WorkspaceAccess = {
  workspace: Workspace;
  ownerId: string;
  role: 'owner' | 'leader' | 'member';
  memberId: string;
};

type WorkspaceView = Omit<Workspace, 'messages'> & {
  messages?: Workspace['messages'];
  membershipRole: WorkspaceAccess['role'];
};

function workspaceDto(workspace: Workspace, role: 'owner'): Workspace & { membershipRole: 'owner' };
function workspaceDto(
  workspace: Workspace,
  role: WorkspaceAccess['role'],
  canUsePrivateWorkspace?: boolean,
): WorkspaceView;
function workspaceDto(
  workspace: Workspace,
  role: WorkspaceAccess['role'],
  canUsePrivateWorkspace = role === 'owner',
): WorkspaceView {
  const { messages, eligibility, ...shared } = workspace;
  return {
    ...shared,
    membershipRole: role,
    sharedWithTeam: workspace.sharedWithTeam ?? false,
    canUsePrivateWorkspace,
    ...(canUsePrivateWorkspace ? { messages, eligibility } : {}),
    documents: workspace.documents.map((document) => ({
      ...document,
      path: '',
      hasOriginalFile: Boolean(document.path),
    })),
    tasks: workspace.tasks.map((task) => ({
      ...task,
      assigneeMemberId: task.assigneeMemberId || null,
    })),
  };
}

export function workspaceChangeDto(access: WorkspaceAccess, workspace: Workspace) {
  const { teamId, teamName, sharedWithTeam, noticeId, canUsePrivateWorkspace } = access.workspace;
  return workspaceDto(
    { ...workspace, teamId, teamName, sharedWithTeam, noticeId },
    access.role,
    canUsePrivateWorkspace,
  );
}

async function rawWorkspaceOwner(workspaceId: string) {
  const [row] = await query('SELECT owner_id FROM user_workspaces WHERE id=?', [workspaceId]);
  return row ? String(row.owner_id) : null;
}

export async function workspaceAccess(
  workspaceId: string,
  userId = currentOwnerId(),
): Promise<WorkspaceAccess> {
  const ownerId = await rawWorkspaceOwner(workspaceId);
  if (!ownerId) throw new P1Error('事项不存在或已删除', 404);
  let scope = await teamWorkspaceScope(workspaceId, userId);
  if (!scope) {
    const [sameTeam] = await query(
      "SELECT a.user_id FROM team_members a INNER JOIN team_members leader_member ON leader_member.team_id=a.team_id INNER JOIN teams t ON t.id=a.team_id WHERE a.user_id=? AND leader_member.user_id=? AND leader_member.role='leader' AND t.dissolved_at IS NULL LIMIT 1",
      [userId, ownerId],
    );
    if (sameTeam) {
      await linkUnassignedWorkspaces(ownerId);
      scope = await teamWorkspaceScope(workspaceId, userId);
    }
  }
  if (scope) {
    if (Number(scope.active) !== 1 || !scope.role) throw new P1Error('事项不存在或已删除', 404);
    await refreshTeamWorkspaceMembers(workspaceId, String(scope.team_id), ownerId, true);
    const [membership] = await query(
      'SELECT id FROM workspace_members WHERE workspace_id=? AND user_id=?',
      [workspaceId, userId],
    );
    if (!membership) throw new P1Error('事项不存在或已删除', 404);
    const workspace = await withOwner(ownerId, () => getWorkspace(workspaceId));
    const role = scope.role === 'leader' ? 'leader' : 'member';
    Object.assign(workspace, teamWorkspaceView(scope), {
      canUsePrivateWorkspace: ownerId === userId && role === 'leader',
    });
    return { workspace, ownerId, role, memberId: String(membership.id) };
  }
  if (ownerId === userId) {
    const memberId = await ensureOwnerMember(workspaceId, ownerId);
    return {
      workspace: await withOwner(ownerId, () => getWorkspace(workspaceId)),
      ownerId,
      role: 'owner',
      memberId,
    };
  }
  const [membership] = await query(
    'SELECT id,role FROM workspace_members WHERE workspace_id=? AND owner_id=? AND user_id=?',
    [workspaceId, ownerId, userId],
  );
  if (!membership) throw new P1Error('事项不存在或已删除', 404);
  return {
    workspace: await withOwner(ownerId, () => getWorkspace(workspaceId)),
    ownerId,
    role: String(membership.role) === 'leader' ? 'leader' : 'member',
    memberId: String(membership.id),
  };
}

function teamWorkspaceView(scope: Awaited<ReturnType<typeof teamWorkspaceScope>>) {
  const active = Boolean(Number(scope.active));
  return {
    sharedWithTeam: active,
    ...(active ? { teamId: String(scope.team_id), teamName: String(scope.team_name) } : {}),
    ...(scope.notice_id ? { noticeId: String(scope.notice_id) } : {}),
  };
}

export async function ownedWorkspaceDto(workspace: Workspace, userId: string) {
  const scope = await teamWorkspaceScope(workspace.id, userId);
  if (!canUseWorkspaceOwnerOperations(scope, userId)) throw new P1Error('事项不存在或已删除', 404);
  if (scope) return workspaceDto({ ...workspace, ...teamWorkspaceView(scope) }, 'leader', true);
  return workspaceDto(workspace, 'owner');
}

export async function synchronizeVisibleTeamWorkspaces(userId: string) {
  const leaders = await query(
    "SELECT DISTINCT leader_member.user_id FROM team_members actor INNER JOIN teams t ON t.id=actor.team_id AND t.dissolved_at IS NULL INNER JOIN team_members leader_member ON leader_member.team_id=t.id AND leader_member.role='leader' WHERE actor.user_id=?",
    [userId],
  );
  for (const leader of leaders) await linkUnassignedWorkspaces(String(leader.user_id));
}

async function ensureOwnerMember(workspaceId: string, ownerId: string) {
  const [row] = await query('SELECT id FROM workspace_members WHERE workspace_id=? AND user_id=?', [
    workspaceId,
    ownerId,
  ]);
  if (row) return String(row.id);
  const id = randomUUID();
  const [user] = await query('SELECT username FROM users WHERE id=?', [ownerId]);
  const name = String(user?.username || '事项创建者');
  try {
    await query(
      'INSERT INTO workspace_members (id,workspace_id,owner_id,user_id,role,display_name,joined_at) VALUES (?,?,?,?,?,?,?)',
      [id, workspaceId, ownerId, ownerId, 'owner', seal(name), timestamp()],
    );
  } catch {
    const [created] = await query(
      'SELECT id FROM workspace_members WHERE workspace_id=? AND user_id=?',
      [workspaceId, ownerId],
    );
    if (!created) throw new P1Error('成员数据暂不可用', 503);
    return String(created.id);
  }
  return id;
}

export async function listAccessibleWorkspaces(userId = currentOwnerId()) {
  await synchronizeVisibleTeamWorkspaces(userId);
  const rows = await query(
    `SELECT id,owner_id,body,'owner' AS membership_role FROM user_workspaces WHERE owner_id=?
     UNION SELECT w.id,w.owner_id,w.body,m.role FROM user_workspaces w INNER JOIN workspace_members m ON m.workspace_id=w.id AND m.owner_id=w.owner_id WHERE m.user_id=?
     UNION SELECT w.id,w.owner_id,w.body,m.role FROM team_members m INNER JOIN team_workspaces tw ON tw.team_id=m.team_id
       INNER JOIN user_workspaces w ON w.id=tw.workspace_id WHERE m.user_id=?
     UNION SELECT w.id,w.owner_id,w.body,m.role FROM team_members m INNER JOIN team_notice_claims c ON c.team_id=m.team_id
       INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE m.user_id=?`,
    [userId, userId, userId, userId],
  );
  const visible = await Promise.all(
    [...new Map(rows.map((row) => [String(row.id), row])).values()].map(async (row) => {
      const workspace = decodeWorkspace(row.body);
      const scope = await teamWorkspaceScope(String(row.id), userId);
      if (scope) {
        if (Number(scope.active) !== 1 || !scope.role) return null;
        const role = scope.role === 'leader' ? 'leader' : 'member';
        return workspaceDto(
          Object.assign(workspace, teamWorkspaceView(scope)),
          role,
          row.owner_id === userId && role === 'leader',
        );
      }
      const membershipRole = String(row.membership_role) as 'owner' | 'leader' | 'member';
      return { ...workspaceDto(workspace, membershipRole), membershipRole };
    }),
  );
  return visible
    .filter((workspace) => workspace !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function createInvitation(
  scopeType: 'class' | 'workspace' | 'notice',
  scopeId: string,
  role: string,
  userId: string,
  options: z.infer<typeof invitationSchema>,
) {
  const code = randomBytes(24).toString('base64url');
  const expiresAt = timestamp() + (options.expiresInHours ?? 72) * 3600000;
  const maxUses = options.maxUses ?? 1;
  await query(
    'INSERT INTO invitations (id,scope_type,scope_id,role,code_hash,created_by,expires_at,max_uses,uses,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [
      randomUUID(),
      scopeType,
      scopeId,
      role,
      digest(code),
      userId,
      expiresAt,
      maxUses,
      0,
      timestamp(),
    ],
  );
  await auditEvent(userId, scopeType, scopeId, 'invitation.created');
  return { code, expiresAt: new Date(expiresAt).toISOString(), maxUses };
}

export async function getTeacherContext(userId = currentOwnerId()) {
  const rows = await query(
    `SELECT c.id,c.name,c.created_at,COUNT(CASE WHEN m.role='student' THEN 1 END) AS member_count FROM classes c LEFT JOIN class_members m ON m.class_id=c.id WHERE c.teacher_id=? GROUP BY c.id,c.name,c.created_at ORDER BY c.created_at DESC`,
    [userId],
  );
  const delegated = await query(
    `SELECT c.id,c.name,c.created_at,COUNT(CASE WHEN m2.role='student' THEN 1 END) AS member_count FROM class_members mine INNER JOIN classes c ON c.id=mine.class_id LEFT JOIN class_members m2 ON m2.class_id=c.id WHERE mine.user_id=? AND mine.role='teacher' AND c.teacher_id<>? GROUP BY c.id,c.name,c.created_at ORDER BY c.created_at DESC`,
    [userId, userId],
  );
  const classes = [...rows, ...delegated].map((row) => ({
    id: String(row.id),
    name: String(row.name),
    role: 'teacher' as const,
    memberCount: Number(row.member_count),
    createdAt: iso(row.created_at),
  }));
  return {
    user: { id: userId },
    capabilities: { canCreateClass: true, canPublish: classes.length > 0 },
    classes,
  };
}

export async function createClass(body: unknown, userId = currentOwnerId()) {
  const { name } = classNameSchema.parse(body);
  const id = randomUUID();
  const now = timestamp();
  await transaction(async () => {
    await query('INSERT INTO classes (id,teacher_id,name,created_at) VALUES (?,?,?,?)', [
      id,
      userId,
      name,
      now,
    ]);
    await query(
      'INSERT INTO class_members (id,class_id,user_id,role,real_name,student_number,student_number_hash,joined_at) VALUES (?,?,?,?,?,?,?,?)',
      [randomUUID(), id, userId, 'teacher', seal(name.slice(0, 80)), null, null, now],
    );
  });
  await auditEvent(userId, 'class', id, 'class.created');
  return {
    id,
    name,
    role: 'teacher',
    memberCount: 0,
    createdAt: new Date(now).toISOString(),
  };
}

export async function createClassInvitation(
  classId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const options = invitationSchema.parse(body);
  const [row] = await query('SELECT teacher_id FROM classes WHERE id=?', [classId]);
  const [membership] = await query(
    "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='teacher'",
    [classId, userId],
  );
  if (!row || (!membership && String(row.teacher_id) !== userId))
    throw new P1Error('班级不存在或无权访问', 404);
  return createInvitation('class', classId, options.role ?? 'student', userId, options);
}

export async function createNoticeInvitation(
  noticeId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const options = invitationSchema.omit({ role: true }).parse(body);
  const [notice] = await query('SELECT teacher_id FROM teacher_notices WHERE id=?', [noticeId]);
  if (!notice || String(notice.teacher_id) !== userId)
    throw new P1Error('通知不存在或无权邀请协作教师', 404);
  return createInvitation('notice', noticeId, 'teacher', userId, options);
}

export async function joinNoticeCollaboration(
  noticeId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const input = z
    .object({ code: z.string().min(24).max(128) })
    .strict()
    .parse(body);
  return transaction(async () => {
    const suffix = process.env.DATABASE_URL ? ' FOR UPDATE' : '';
    const [invite] = await query(
      `SELECT * FROM invitations WHERE code_hash=? AND scope_type=? AND scope_id=?${suffix}`,
      [digest(input.code), 'notice', noticeId],
    );
    if (
      !invite ||
      Number(invite.expires_at) <= timestamp() ||
      Number(invite.uses) >= Number(invite.max_uses)
    )
      throw new P1Error('邀请码无效、过期或已用完', 409);
    const { snapshot } = await loadNotice(noticeId);
    const [teacher] = await query(
      "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='teacher'",
      [snapshot.classId, userId],
    );
    if (!teacher) throw new P1Error('仅该班级教师可以接受协作邀请', 404);
    const [existing] = await query(
      'SELECT notice_id FROM notice_collaborators WHERE notice_id=? AND user_id=?',
      [noticeId, userId],
    );
    if (!existing)
      await query(
        'INSERT INTO notice_collaborators (notice_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
        [noticeId, userId, String(invite.created_by), timestamp()],
      );
    await query('UPDATE invitations SET uses=uses+1 WHERE id=?', [String(invite.id)]);
    await auditEvent(userId, 'notice', noticeId, 'notice.collaborator.joined');
    return { noticeId, role: 'teacher' as const };
  });
}

export async function joinClass(body: unknown, userId = currentOwnerId()) {
  const input = z
    .object({
      code: z.string().min(24).max(128),
      realName: z.string().trim().min(1).max(120).optional(),
      studentNumber: z.string().trim().min(1).max(80).optional(),
    })
    .strict()
    .parse(body);
  return accountChange(async () => {
    const [pending] = await query('SELECT user_id FROM account_deletions WHERE user_id=?', [
      userId,
    ]);
    if (pending) throw new AccountError('账号处于注销冷静期', 403, 'ACCOUNT_DELETION_PENDING');
    const [invite] = await query(
      `SELECT * FROM invitations WHERE code_hash=? AND scope_type=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [digest(input.code), 'class'],
    );
    if (
      !invite ||
      Number(invite.expires_at) <= timestamp() ||
      Number(invite.uses) >= Number(invite.max_uses)
    )
      throw new P1Error('邀请码无效、过期或已用完', 409);
    const classId = String(invite.scope_id);
    const [existing] = await query('SELECT id FROM class_members WHERE class_id=? AND user_id=?', [
      classId,
      userId,
    ]);
    if (existing) throw new P1Error('你已经加入该班级', 409);
    const classRows = await query('SELECT name,teacher_id FROM classes WHERE id=?', [classId]);
    if (!classRows[0]) throw new P1Error('班级不存在', 404);
    await checkSchools(String(classRows[0].teacher_id), userId);
    const id = randomUUID();
    const now = timestamp();
    const role = String(invite.role);
    if (role === 'student' && (!input.realName || !input.studentNumber))
      throw new P1Error('学生加入班级需要真实姓名和学号');
    const studentNumberHash = role === 'student' ? contactHash(input.studentNumber!) : null;
    if (studentNumberHash) {
      const [duplicate] = await query(
        'SELECT id FROM class_members WHERE class_id=? AND student_number_hash=?',
        [classId, studentNumberHash],
      );
      if (duplicate) throw new P1Error('该学号已加入此班级', 409);
    }
    await query(
      'INSERT INTO class_members (id,class_id,user_id,role,real_name,student_number,student_number_hash,joined_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        id,
        classId,
        userId,
        role,
        seal(
          input.realName ||
            String(
              (await query('SELECT username FROM users WHERE id=?', [userId]))[0]?.username ||
                '教师',
            ),
        ),
        role === 'student' ? seal(input.studentNumber!) : null,
        studentNumberHash,
        now,
      ],
    );
    await query('UPDATE invitations SET uses=uses+1 WHERE id=?', [String(invite.id)]);
    await auditEvent(userId, 'class', classId, 'class.member.joined');
    return {
      id,
      classId,
      className: String(classRows[0].name),
      role,
      realName: input.realName || null,
      studentNumber: role === 'student' ? input.studentNumber : null,
      joinedAt: new Date(now).toISOString(),
    };
  });
}

type PublishedNotice = {
  id: string;
  classId: string;
  workspaceId: string;
  title: string;
  dueAt: string | null;
  requirePack: boolean;
  createdAt: string;
  fields: Field[];
  documents: Workspace['documents'];
  tasks: Task[];
};

function publishedSnapshot(
  workspace: Workspace,
  notice: Omit<PublishedNotice, 'fields' | 'documents' | 'tasks'>,
): PublishedNotice {
  if (workspace.documents.some((document) => document.sourceKind === 'meeting-note'))
    throw new P1Error('请使用只含官方通知的事项发布，会议速记仅用于补充事项要求', 422);
  return {
    ...notice,
    fields: workspace.fields.map((field) => ({
      ...field,
      source: { ...field.source },
    })),
    documents: workspace.documents.map(({ path: _path, ...doc }) => ({
      ...doc,
      path: '',
    })),
    tasks: workspace.tasks.map((task) => ({
      ...task,
      confirmed: false,
      status: 'todo',
    })),
  };
}

export async function publishNotice(body: unknown, userId = currentOwnerId()) {
  const input = z
    .object({
      classId: z.string().uuid(),
      workspaceId: z.string().uuid(),
      dueAt: z.string().datetime().nullable(),
      requirePack: z.boolean(),
      createTemplate: z.boolean(),
    })
    .strict()
    .parse(body);
  const [classRow] = await query('SELECT id FROM classes WHERE id=? AND teacher_id=?', [
    input.classId,
    userId,
  ]);
  const [classTeacher] = await query(
    "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='teacher'",
    [input.classId, userId],
  );
  if (!classRow && !classTeacher) throw new P1Error('班级不存在或无权发布', 404);
  const workspace = await getWorkspace(input.workspaceId);
  const noticeId = randomUUID();
  const createdAt = new Date().toISOString();
  const snapshot = publishedSnapshot(workspace, {
    id: noticeId,
    classId: input.classId,
    workspaceId: workspace.id,
    title: workspace.title,
    dueAt: input.dueAt,
    requirePack: input.requirePack,
    createdAt,
  });
  await query(
    'INSERT INTO teacher_notices (id,class_id,teacher_id,workspace_id,body,created_at) VALUES (?,?,?,?,?,?)',
    [
      noticeId,
      input.classId,
      userId,
      workspace.id,
      seal(JSON.stringify(snapshot)),
      Date.parse(createdAt),
    ],
  );
  await auditEvent(userId, 'notice', noticeId, 'notice.published');
  if (input.createTemplate) {
    await query(
      'INSERT INTO notice_templates (id,class_id,teacher_id,name,body,created_at) VALUES (?,?,?,?,?,?)',
      [
        randomUUID(),
        input.classId,
        userId,
        workspace.title.slice(0, 160),
        seal(JSON.stringify(snapshot)),
        Date.parse(createdAt),
      ],
    );
  }
  return {
    id: noticeId,
    classId: input.classId,
    workspaceId: workspace.id,
    title: workspace.title,
    dueAt: input.dueAt,
    requirePack: input.requirePack,
    createdAt,
  };
}

export async function createNoticeTemplate(body: unknown, userId = currentOwnerId()) {
  const input = z
    .object({
      classId: z.string().uuid(),
      workspaceId: z.string().uuid(),
      name: z.string().trim().min(1).max(160),
    })
    .strict()
    .parse(body);
  const [classRow] = await query('SELECT id FROM classes WHERE id=? AND teacher_id=?', [
    input.classId,
    userId,
  ]);
  const [teacher] = await query(
    "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='teacher'",
    [input.classId, userId],
  );
  if (!classRow && !teacher) throw new P1Error('班级不存在或无权创建模板', 404);
  const workspace = await getWorkspace(input.workspaceId);
  const now = timestamp();
  const snapshot = publishedSnapshot(workspace, {
    id: randomUUID(),
    classId: input.classId,
    workspaceId: workspace.id,
    title: workspace.title,
    dueAt: null,
    requirePack: false,
    createdAt: new Date(now).toISOString(),
  });
  const id = randomUUID();
  await query(
    'INSERT INTO notice_templates (id,class_id,teacher_id,name,body,created_at) VALUES (?,?,?,?,?,?)',
    [id, input.classId, userId, input.name, seal(JSON.stringify(snapshot)), now],
  );
  await auditEvent(userId, 'template', id, 'template.created');
  return {
    id,
    classId: input.classId,
    name: input.name,
    createdAt: new Date(now).toISOString(),
  };
}

export async function listNoticeTemplates(classId?: string, userId = currentOwnerId()) {
  const rows = classId
    ? await query(
        'SELECT id,class_id,name,created_at FROM notice_templates WHERE class_id=? AND teacher_id=? ORDER BY created_at DESC',
        [classId, userId],
      )
    : await query(
        'SELECT id,class_id,name,created_at FROM notice_templates WHERE teacher_id=? ORDER BY created_at DESC',
        [userId],
      );
  return rows.map((row) => ({
    id: String(row.id),
    classId: String(row.class_id),
    name: String(row.name),
    createdAt: iso(row.created_at),
  }));
}

function noticePublic(snapshot: PublishedNotice) {
  return {
    id: snapshot.id,
    classId: snapshot.classId,
    workspaceId: snapshot.workspaceId,
    title: snapshot.title,
    dueAt: snapshot.dueAt,
    requirePack: snapshot.requirePack,
    createdAt: snapshot.createdAt,
  };
}

async function loadNotice(
  noticeId: string,
): Promise<{ snapshot: PublishedNotice; teacherId: string }> {
  const [row] = await query('SELECT body,teacher_id FROM teacher_notices WHERE id=?', [noticeId]);
  if (!row) throw new P1Error('通知不存在', 404);
  return {
    snapshot: decode<PublishedNotice>(row.body),
    teacherId: String(row.teacher_id),
  };
}

async function teacherCanSeeNotice(noticeId: string, userId: string) {
  const [row] = await query('SELECT class_id,teacher_id FROM teacher_notices WHERE id=?', [
    noticeId,
  ]);
  if (!row) return false;
  if (String(row.teacher_id) === userId) return true;
  const [collab] = await query(
    'SELECT notice_id FROM notice_collaborators WHERE notice_id=? AND user_id=?',
    [noticeId, userId],
  );
  return Boolean(collab);
}

export async function listTeacherNotices(classId?: string, userId = currentOwnerId()) {
  const rows = classId
    ? await query(
        'SELECT n.body FROM teacher_notices n WHERE n.class_id=? AND (n.teacher_id=? OR EXISTS (SELECT 1 FROM notice_collaborators c WHERE c.notice_id=n.id AND c.user_id=?)) ORDER BY n.created_at DESC',
        [classId, userId, userId],
      )
    : await query(
        'SELECT n.body FROM teacher_notices n WHERE n.teacher_id=? OR EXISTS (SELECT 1 FROM notice_collaborators c WHERE c.notice_id=n.id AND c.user_id=?) ORDER BY n.created_at DESC',
        [userId, userId],
      );
  return rows.map((row) => noticePublic(decode<PublishedNotice>(row.body)));
}

export async function listClassNotices(classId: string, userId = currentOwnerId()) {
  const [member] = await query(
    "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='student'",
    [classId, userId],
  );
  if (!member) throw new P1Error('班级不存在或未加入', 404);
  const rows = await query(
    'SELECT n.body,cl.workspace_id FROM teacher_notices n LEFT JOIN notice_claims cl ON cl.notice_id=n.id AND cl.user_id=? WHERE n.class_id=? ORDER BY n.created_at DESC',
    [userId, classId],
  );
  return rows.map((row) => {
    const notice = decode<PublishedNotice>(row.body);
    return {
      id: notice.id,
      title: notice.title,
      dueAt: notice.dueAt,
      requirePack: notice.requirePack,
      createdAt: notice.createdAt,
      claimed: Boolean(row.workspace_id),
    };
  });
}

export async function listMyStudentClasses(userId = currentOwnerId()) {
  const rows = await query(
    "SELECT c.id,c.name,m.role,m.real_name,m.student_number,m.joined_at FROM class_members m INNER JOIN classes c ON c.id=m.class_id WHERE m.user_id=? AND m.role='student' ORDER BY m.joined_at DESC",
    [userId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    role: 'student' as const,
    realName: unseal(String(row.real_name)).toString(),
    studentNumber: row.student_number ? unseal(String(row.student_number)).toString() : '',
    joinedAt: iso(row.joined_at),
  }));
}

export async function getStudentNotice(noticeId: string, userId = currentOwnerId()) {
  const { snapshot } = await loadNotice(noticeId);
  const [member] = await query(
    "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='student'",
    [snapshot.classId, userId],
  );
  if (!member) throw new P1Error('通知不存在或未加入班级', 404);
  await markNoticeRead(noticeId, userId);
  return {
    notice: noticePublic(snapshot),
    fields: snapshot.fields,
    documents: snapshot.documents.map(({ path: _path, ...document }) => document),
    tasks: snapshot.tasks,
  };
}

export async function claimNotice(noticeId: string, userId = currentOwnerId()) {
  const { snapshot } = await loadNotice(noticeId);
  const [membership] = await query(
    "SELECT id,real_name FROM class_members WHERE class_id=? AND user_id=? AND role='student'",
    [snapshot.classId, userId],
  );
  if (!membership) throw new P1Error('通知不存在或未加入班级', 404);
  const [claimed] = await query(
    'SELECT workspace_id FROM notice_claims WHERE notice_id=? AND user_id=?',
    [noticeId, userId],
  );
  if (claimed) {
    const workspace = await withOwner(userId, () => getWorkspace(String(claimed.workspace_id)));
    return { workspace: workspaceDto(workspace, 'owner'), created: false };
  }
  const workspace = {
    id: randomUUID(),
    title: snapshot.title,
    category: '校园事项',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    documents: snapshot.documents.map((doc) => ({ ...doc, path: '' })),
    fields: snapshot.fields.map((field) => ({
      ...field,
      source: { ...field.source },
    })),
    tasks: snapshot.tasks.map((task) => ({
      ...task,
      status: 'todo' as const,
      confirmed: false,
      assigneeMemberId: null,
    })),
    messages: [],
    extractionMode: 'rules' as const,
    noticeId,
  } as Workspace & { noticeId: string };
  await withOwner(userId, async () => {
    await transaction(async () => {
      await saveWorkspace(workspace, null);
      await insertChunks(workspace.id, workspace.documents.flatMap(splitChunks));
      await query(
        'INSERT INTO notice_claims (notice_id,user_id,workspace_id,claimed_at) VALUES (?,?,?,?)',
        [noticeId, userId, workspace.id, timestamp()],
      );
    });
  });
  await withOwner(userId, async () => ensureOwnerMember(workspace.id, userId));
  await markNoticeRead(noticeId, userId);
  return { workspace: workspaceDto(workspace, 'owner'), created: true };
}

export async function confirmStudentNotice(noticeId: string, userId = currentOwnerId()) {
  const { snapshot } = await loadNotice(noticeId);
  const [member] = await query(
    "SELECT id FROM class_members WHERE class_id=? AND user_id=? AND role='student'",
    [snapshot.classId, userId],
  );
  const [claim] = await query(
    'SELECT workspace_id FROM notice_claims WHERE notice_id=? AND user_id=?',
    [noticeId, userId],
  );
  if (!member || !claim) throw new P1Error('通知不存在或尚未领取', 404);
  const now = timestamp();
  await transaction(async () => {
    const [receipt] = await query(
      'SELECT read_at,confirmed_at FROM notice_receipts WHERE notice_id=? AND user_id=?',
      [noticeId, userId],
    );
    if (receipt)
      await query(
        'UPDATE notice_receipts SET read_at=COALESCE(read_at,?),confirmed_at=COALESCE(confirmed_at,?) WHERE notice_id=? AND user_id=?',
        [now, now, noticeId, userId],
      );
    else
      await query(
        'INSERT INTO notice_receipts (notice_id,user_id,read_at,confirmed_at) VALUES (?,?,?,?)',
        [noticeId, userId, now, now],
      );
  });
  return { confirmedAt: new Date(now).toISOString() };
}

async function markNoticeRead(noticeId: string, userId: string) {
  const now = timestamp();
  await transaction(async () => {
    const [receipt] = await query(
      'SELECT read_at FROM notice_receipts WHERE notice_id=? AND user_id=?',
      [noticeId, userId],
    );
    if (receipt)
      await query(
        'UPDATE notice_receipts SET read_at=COALESCE(read_at,?) WHERE notice_id=? AND user_id=?',
        [now, noticeId, userId],
      );
    else
      await query(
        'INSERT INTO notice_receipts (notice_id,user_id,read_at,confirmed_at) VALUES (?,?,?,NULL)',
        [noticeId, userId, now],
      );
  });
}

export async function teacherDashboard(noticeId: string, userId = currentOwnerId()) {
  if (!(await teacherCanSeeNotice(noticeId, userId)))
    throw new P1Error('通知不存在或无权访问', 404);
  const { snapshot } = await loadNotice(noticeId);
  const roster = await query(
    "SELECT id,user_id,real_name,student_number FROM class_members WHERE class_id=? AND role='student' ORDER BY joined_at",
    [snapshot.classId],
  );
  const claims = await query('SELECT user_id,workspace_id FROM notice_claims WHERE notice_id=?', [
    noticeId,
  ]);
  const claimByUser = new Map(claims.map((row) => [String(row.user_id), String(row.workspace_id)]));
  const receipts = await query(
    'SELECT user_id,read_at,confirmed_at FROM notice_receipts WHERE notice_id=?',
    [noticeId],
  );
  const receiptByUser = new Map(receipts.map((row) => [String(row.user_id), row]));
  const materials = new Map<
    string,
    {
      studentCount: number;
      uploadedCount: number;
      gapCount: number;
      overdueCount: number;
    }
  >();
  let studentsWithGap = 0;
  for (const field of snapshot.fields.filter((item) => item.type === 'material')) {
    materials.set(field.id, {
      studentCount: 0,
      uploadedCount: 0,
      gapCount: 0,
      overdueCount: 0,
    });
  }
  for (const row of roster) {
    const workspaceId = claimByUser.get(String(row.user_id));
    if (!workspaceId) continue;
    const userIdForStudent = String(row.user_id);
    let payload: Awaited<ReturnType<typeof getMaterialsPayload>>;
    try {
      payload = await withOwner(userIdForStudent, async () => {
        const workspace = await getWorkspace(workspaceId);
        return getMaterialsPayload(workspace);
      });
    } catch (error) {
      if (error instanceof Error && error.message === '事项不存在或已删除') continue;
      throw error;
    }
    let personHasGap = false;
    for (const item of payload.items) {
      const aggregate = materials.get(item.fieldId);
      if (!aggregate) continue;
      aggregate.studentCount += 1;
      if (item.status === 'uploaded') aggregate.uploadedCount += 1;
      if (item.gapReasons.length) {
        aggregate.gapCount += 1;
        personHasGap = true;
      }
      if (item.gapReasons.includes('overdue')) aggregate.overdueCount += 1;
    }
    if (personHasGap) studentsWithGap += 1;
  }
  const n = roster.length;
  const readCount = roster.filter((row) => receiptByUser.get(String(row.user_id))?.read_at).length;
  const confirmedCount = roster.filter(
    (row) => receiptByUser.get(String(row.user_id))?.confirmed_at,
  ).length;
  return {
    notice: { id: snapshot.id, title: snapshot.title, dueAt: snapshot.dueAt },
    metrics: {
      studentCount: n,
      readCount,
      readRate: n ? readCount / n : 0,
      confirmedCount,
      confirmedRate: n ? confirmedCount / n : 0,
      studentsWithGap,
      gapRate: n ? studentsWithGap / n : 0,
    },
    materials: snapshot.fields
      .filter((field) => field.type === 'material')
      .map((field) => ({
        materialId: field.id,
        name: field.label,
        required: !/可选|选填|非必需|自愿提交/.test(`${field.label} ${field.value}`),
        ...(materials.get(field.id) || {
          studentCount: 0,
          uploadedCount: 0,
          gapCount: 0,
          overdueCount: 0,
        }),
      })),
  };
}

export async function teacherDashboardStudents(
  noticeId: string,
  search: URLSearchParams,
  userId = currentOwnerId(),
) {
  if (!(await teacherCanSeeNotice(noticeId, userId)))
    throw new P1Error('通知不存在或无权访问', 404);
  if ((await teacherStatusFor(userId)).teacherStatus === 'pending')
    throw new AccountError('待认证教师不能查看班级名册', 403, 'FORBIDDEN');
  const { snapshot } = await loadNotice(noticeId);
  const materialId = search.get('materialId');
  const limit = Math.max(1, Math.min(100, Number(search.get('limit') || 50)));
  const cursor = search.get('cursor');
  const roster = await query(
    `SELECT m.id,m.user_id,m.real_name,m.student_number,m.joined_at,
      ${approvedAvatarIdFor('m.user_id', true)} AS avatar_id FROM class_members m
      LEFT JOIN account_identities teacher_identity ON teacher_identity.user_id=?
      LEFT JOIN account_identities student_identity ON student_identity.user_id=m.user_id
      LEFT JOIN account_deletions d ON d.user_id=m.user_id
      WHERE m.class_id=? AND m.role='student' AND d.user_id IS NULL
      AND (teacher_identity.school_hash IS NULL OR
        (teacher_identity.school_hash=student_identity.school_hash AND teacher_identity.department_hash=student_identity.department_hash))
      ORDER BY m.joined_at,m.id`,
    [userId, userId, snapshot.classId],
  );
  const claims = await query('SELECT user_id,workspace_id FROM notice_claims WHERE notice_id=?', [
    noticeId,
  ]);
  const claimByUser = new Map(claims.map((row) => [String(row.user_id), String(row.workspace_id)]));
  const receipts = await query(
    'SELECT user_id,read_at,confirmed_at FROM notice_receipts WHERE notice_id=?',
    [noticeId],
  );
  const receiptByUser = new Map(receipts.map((row) => [String(row.user_id), row]));
  let after = cursor ? roster.findIndex((row) => String(row.id) === cursor) + 1 : 0;
  if (after < 0) after = 0;
  const page = roster.slice(after, after + limit + 1);
  const hasMore = page.length > limit;
  const students = [];
  for (const row of page.slice(0, limit)) {
    const workspaceId = claimByUser.get(String(row.user_id));
    const state = receiptByUser.get(String(row.user_id));
    let materials: {
      name: string;
      status: string;
      gapReasons: string[];
      updatedAt: string;
    }[] = [];
    let submitted: Awaited<ReturnType<typeof listSubmittedPackSummary>> = [];
    if (workspaceId) {
      try {
        materials = await withOwner(String(row.user_id), async () => {
          const workspace = await getWorkspace(workspaceId);
          const payload = await getMaterialsPayload(workspace);
          return payload.items
            .filter((item) => !materialId || item.fieldId === materialId)
            .map((item) => ({
              name: item.name,
              status: item.status,
              gapReasons: item.gapReasons,
              updatedAt: item.updatedAt,
            }));
        });
        submitted = await withOwner(String(row.user_id), () =>
          listSubmittedPackSummary(workspaceId),
        );
      } catch (error) {
        if (!(error instanceof Error && error.message === '事项不存在或已删除')) throw error;
      }
    }
    students.push({
      memberId: String(row.id),
      userId: String(row.user_id),
      realName: unseal(String(row.real_name)).toString(),
      avatarUrl: avatarUrl(row.avatar_id),
      studentNumber: row.student_number ? unseal(String(row.student_number)).toString() : '',
      readAt: state?.read_at ? iso(state.read_at) : null,
      confirmedAt: state?.confirmed_at ? iso(state.confirmed_at) : null,
      materials,
      packSubmissions: submitted.map((pack) => ({ ...pack, workspaceId })),
    });
  }
  return { students, nextCursor: hasMore ? String(page[limit - 1].id) : null };
}

async function listSubmittedPackSummary(workspaceId: string) {
  const rows = await query(
    "SELECT id,status,submitted_version,submitted_at FROM packs WHERE workspace_id=? AND status IN ('submitted','reviewed')",
    [workspaceId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    status: String(row.status),
    version: Number(row.submitted_version),
    submittedAt: row.submitted_at ? iso(row.submitted_at) : null,
  }));
}

export async function listWorkspaceMembers(workspaceId: string, userId = currentOwnerId()) {
  const access = await workspaceAccess(workspaceId, userId);
  const rows = await query(
    `SELECT m.id,m.user_id,m.role,m.display_name,m.joined_at,u.username,
    ${approvedAvatarIdFor('u.id', true)} AS avatar_id FROM workspace_members m
    LEFT JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.owner_id=?
    ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'leader' THEN 1 ELSE 2 END,m.joined_at`,
    [userId, workspaceId, access.ownerId],
  );
  return Promise.all(
    rows.map(async (row) => ({
      memberId: String(row.id),
      userId: String(row.user_id),
      role: String(row.role),
      displayName:
        access.workspace.sharedWithTeam && row.username
          ? `${(await visibleMember({ ...row, real_name: row.display_name })).realName}（@${row.username}）`
          : row.role === 'owner' && row.username
            ? String(row.username)
            : unseal(String(row.display_name)).toString(),
      username: String(row.username ?? ''),
      avatarUrl: avatarUrl(row.avatar_id),
      joinedAt: iso(row.joined_at),
    })),
  );
}

async function requireTeamManager(access: WorkspaceAccess, message: string) {
  if (access.role !== 'member') return;
  const teamId = access.workspace.teamId;
  if (teamId && (await teamRule(teamId))) {
    const [leader] = await query("SELECT id FROM team_members WHERE team_id=? AND role='leader'", [
      teamId,
    ]);
    if (!leader) throw leaderRequired();
  }
  throw new P1Error(message, 404);
}

export async function inviteWorkspaceMember(
  workspaceId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const access = await workspaceAccess(workspaceId, userId);
  if (await teamWorkspaceScope(workspaceId, userId))
    throw new P1Error('请在队伍管理中邀请成员', 404);
  if (access.role !== 'owner') throw new P1Error('只有事项负责人可以邀请成员', 404);
  const options = invitationSchema.omit({ role: true }).parse(body);
  return createInvitation('workspace', workspaceId, 'member', userId, options);
}

export async function joinWorkspace(workspaceId: string, body: unknown, userId = currentOwnerId()) {
  const input = z
    .object({
      inviteCode: z.string().min(24).max(128),
      displayName: z.string().trim().min(1).max(120),
    })
    .strict()
    .parse(body);
  const owner = await rawWorkspaceOwner(workspaceId);
  if (!owner) throw new P1Error('事项不存在或已删除', 404);
  await linkUnassignedWorkspaces(owner);
  if (await teamWorkspaceScope(workspaceId, userId)) throw new P1Error('请使用队伍邀请码', 404);
  return transaction(async () => {
    const [invite] = await query(
      `SELECT * FROM invitations WHERE code_hash=? AND scope_type=? AND scope_id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [digest(input.inviteCode), 'workspace', workspaceId],
    );
    if (
      !invite ||
      Number(invite.expires_at) <= timestamp() ||
      Number(invite.uses) >= Number(invite.max_uses)
    )
      throw new P1Error('邀请码无效、过期或已用完', 409);
    const [existing] = await query(
      'SELECT id FROM workspace_members WHERE workspace_id=? AND user_id=?',
      [workspaceId, userId],
    );
    if (existing) throw new P1Error('你已经加入该事项', 409);
    const memberId = randomUUID();
    const now = timestamp();
    await query(
      'INSERT INTO workspace_members (id,workspace_id,owner_id,user_id,role,display_name,joined_at) VALUES (?,?,?,?,?,?,?)',
      [memberId, workspaceId, owner, userId, 'member', seal(input.displayName), now],
    );
    await query('UPDATE invitations SET uses=uses+1 WHERE id=? AND uses<max_uses', [
      String(invite.id),
    ]);
    await auditEvent(userId, 'workspace', workspaceId, 'member.joined');
    return {
      memberId,
      userId,
      role: 'member',
      displayName: input.displayName,
      joinedAt: new Date(now).toISOString(),
    };
  });
}

export async function removeWorkspaceMember(
  workspaceId: string,
  memberId: string,
  userId = currentOwnerId(),
) {
  const access = await workspaceAccess(workspaceId, userId);
  if (await teamWorkspaceScope(workspaceId, userId))
    throw new P1Error('请在队伍管理中调整成员', 404);
  const [member] = await query(
    'SELECT id,user_id,role FROM workspace_members WHERE id=? AND workspace_id=? AND owner_id=?',
    [memberId, workspaceId, access.ownerId],
  );
  if (!member || String(member.role) === 'owner') throw new P1Error('成员不存在或不可移除', 404);
  if (access.role !== 'owner' && String(member.user_id) !== userId)
    throw new P1Error('成员不存在或无权移除', 404);
  await withOwner(access.ownerId, () =>
    mutateWorkspace(workspaceId, (workspace) => {
      for (const task of workspace.tasks)
        if (task.assigneeMemberId === memberId) task.assigneeMemberId = null;
    }),
  );
  await query('DELETE FROM workspace_members WHERE id=? AND workspace_id=? AND owner_id=?', [
    memberId,
    workspaceId,
    access.ownerId,
  ]);
  await auditEvent(userId, 'workspace', workspaceId, 'member.removed');
}

export async function claimWorkspaceTask(
  workspaceId: string,
  taskId: string,
  userId = currentOwnerId(),
) {
  const access = await workspaceAccess(workspaceId, userId);
  const next = await withOwner(access.ownerId, () =>
    mutateWorkspace(workspaceId, async (workspace) => {
      const task = workspace.tasks.find((item) => item.id === taskId);
      if (!task) throw new P1Error('任务不存在', 404);
      if (task.assigneeMemberId && task.assigneeMemberId !== access.memberId) {
        const [assignee] = await query(
          'SELECT id FROM workspace_members WHERE id=? AND workspace_id=?',
          [task.assigneeMemberId, workspaceId],
        );
        if (assignee) throw new P1Error('任务已由其他成员认领', 409);
      }
      task.assigneeMemberId = access.memberId;
    }),
  );
  return next;
}

export async function updateMemberTask(
  workspaceId: string,
  taskId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const input = taskPatchSchema.refine((value) => Object.keys(value).length > 0).parse(body);
  const access = await workspaceAccess(workspaceId, userId);
  if (
    access.role === 'member' &&
    (input.title !== undefined || input.date !== undefined || input.confirmed !== undefined)
  )
    throw new P1Error('只有事项负责人或队长可以修改任务日期和核对状态', 404);
  return withOwner(access.ownerId, async () => {
    return mutateWorkspace(workspaceId, async (workspace) => {
      const task = workspace.tasks.find((item) => item.id === taskId);
      if (!task) throw new P1Error('任务不存在', 404);
      if (input.assigneeMemberId !== undefined) {
        if (access.role !== 'owner' && access.role !== 'leader')
          throw new P1Error('只有负责人可以指派任务', 404);
        if (input.assigneeMemberId) {
          const [valid] = await query(
            'SELECT id FROM workspace_members WHERE id=? AND workspace_id=? AND owner_id=?',
            [input.assigneeMemberId, workspaceId, access.ownerId],
          );
          if (!valid) throw new P1Error('任务负责人必须是当前事项成员');
        }
        task.assigneeMemberId = input.assigneeMemberId;
      }
      if (input.status !== undefined) {
        if (access.role === 'member' && task.assigneeMemberId !== access.memberId)
          throw new P1Error('只能更新自己认领的任务', 404);
      }
      if (access.role === 'member') {
        if (input.status !== undefined) task.status = input.status;
      } else {
        updateLinkedTask(workspace, task, input);
      }
    });
  });
}

type PackSection = {
  id: string;
  title: string;
  content: string;
  sourceRefs: Field['source'][];
};
type PackBody = {
  id: string;
  title: string;
  label: 'AI 草稿';
  status: 'draft' | 'submitted' | 'reviewed';
  version: number;
  sections: PackSection[];
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
};

function packFromRow(row: Record<string, unknown>): PackBody {
  return decode<PackBody>(row.body);
}

async function getPackRow(workspaceId: string, packId: string, ownerId: string) {
  const [row] = await query('SELECT * FROM packs WHERE id=? AND workspace_id=? AND owner_id=?', [
    packId,
    workspaceId,
    ownerId,
  ]);
  if (!row) throw new P1Error('材料包不存在', 404);
  return row;
}

async function teacherCanReviewWorkspace(workspaceId: string, teacherId: string) {
  const scope = await teamWorkspaceScope(workspaceId, teacherId);
  if (scope) {
    if (!Number(scope.active) || !scope.notice_id || !scope.competition_id) return false;
    const [allowed] = await query(
      `SELECT id FROM competitions c WHERE id=? AND ${managesCompetition('c')}`,
      [String(scope.competition_id), ...competitionManagerParams(teacherId)],
    );
    return Boolean(allowed);
  }
  const rows = await query(
    'SELECT n.id FROM teacher_notices n INNER JOIN notice_claims c ON c.notice_id=n.id WHERE c.workspace_id=?',
    [workspaceId],
  );
  for (const row of rows) if (await teacherCanSeeNotice(String(row.id), teacherId)) return true;
  return false;
}

async function getTeacherPackScope(workspaceId: string, userId: string) {
  const owner = await rawWorkspaceOwner(workspaceId);
  if (!owner || !(await teacherCanReviewWorkspace(workspaceId, userId)))
    throw new P1Error('材料包不存在', 404);
  await requireTeacher(userId);
  return { ownerId: owner, workspaceId };
}

export async function listPacks(workspaceId: string, userId = currentOwnerId()) {
  let ownerId: string;
  try {
    ownerId = (await workspaceAccess(workspaceId, userId)).ownerId;
  } catch {
    const scope = await getTeacherPackScope(workspaceId, userId);
    ownerId = scope.ownerId;
    const rows = await query(
      "SELECT p.id,p.created_at,p.updated_at,v.body,v.version,v.state,v.created_at AS submitted_at FROM packs p INNER JOIN pack_versions v ON v.pack_id=p.id AND v.workspace_id=p.workspace_id AND v.owner_id=p.owner_id WHERE p.workspace_id=? AND p.owner_id=? AND v.state IN ('submitted','reviewed') ORDER BY v.created_at DESC",
      [workspaceId, ownerId],
    );
    const seen = new Set<string>();
    return rows.flatMap((row) => {
      const packId = String(row.id);
      if (seen.has(packId)) return [];
      seen.add(packId);
      const pack = packFromRow(row);
      return [
        {
          id: packId,
          title: pack.title,
          status: String(row.state),
          version: Number(row.version),
          createdAt: iso(row.created_at),
          updatedAt: iso(row.submitted_at),
          submittedAt: iso(row.submitted_at),
        },
      ];
    });
  }
  const rows = await query(
    'SELECT id,body,created_at,updated_at FROM packs WHERE workspace_id=? AND owner_id=? ORDER BY updated_at DESC',
    [workspaceId, ownerId],
  );
  return rows.map((row) => {
    const pack = packFromRow(row);
    return {
      id: pack.id,
      title: pack.title,
      status: pack.status,
      version: pack.version,
      createdAt: pack.createdAt,
      updatedAt: pack.updatedAt,
      submittedAt: pack.submittedAt,
    };
  });
}

export async function createPack(workspaceId: string, body: unknown, userId = currentOwnerId()) {
  z.object({}).strict().parse(body);
  const access = await workspaceAccess(workspaceId, userId);
  const items = await withOwner(access.ownerId, async () => {
    await getMaterialsPayload(access.workspace);
    return listMaterials(workspaceId);
  });
  const sections: PackSection[] = items.map((item: MaterialItem) => ({
    id: randomUUID(),
    title: item.name,
    content: `${item.requirement}${item.required ? '\n必交材料' : '\n可选材料'}${item.constraints.formats.length ? `\n格式要求：${item.constraints.formats.join('、')}` : ''}${item.constraints.filenamePattern ? `\n命名要求：${item.constraints.filenamePattern}` : ''}`,
    sourceRefs: item.source ? [{ ...item.source }] : [],
  }));
  const now = new Date().toISOString();
  const pack: PackBody = {
    id: randomUUID(),
    title: `${access.workspace.title}材料包`,
    label: 'AI 草稿',
    status: 'draft',
    version: 1,
    sections,
    createdAt: now,
    updatedAt: now,
    submittedAt: null,
  };
  const encrypted = seal(JSON.stringify(pack));
  await transaction(async () => {
    await query(
      'INSERT INTO packs (id,workspace_id,owner_id,status,version,body,submitted_version,submitted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [
        pack.id,
        workspaceId,
        access.ownerId,
        pack.status,
        pack.version,
        encrypted,
        null,
        null,
        Date.parse(now),
        Date.parse(now),
      ],
    );
    await query(
      'INSERT INTO pack_versions (pack_id,workspace_id,owner_id,version,state,body,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        pack.id,
        workspaceId,
        access.ownerId,
        pack.version,
        'draft',
        encrypted,
        userId,
        Date.parse(now),
      ],
    );
    await auditEvent(userId, 'pack', pack.id, 'pack.created');
  });
  return pack;
}

export async function getPack(workspaceId: string, packId: string, userId = currentOwnerId()) {
  let access: WorkspaceAccess | null = null;
  try {
    access = await workspaceAccess(workspaceId, userId);
  } catch {}
  const ownerId = access?.ownerId || (await getTeacherPackScope(workspaceId, userId)).ownerId;
  const row = await getPackRow(workspaceId, packId, ownerId);
  const pack = packFromRow(row);
  if (!access) {
    const [version] = await query(
      "SELECT body,state FROM pack_versions WHERE pack_id=? AND workspace_id=? AND owner_id=? AND state IN ('submitted','reviewed') ORDER BY version DESC LIMIT 1",
      [packId, workspaceId, ownerId],
    );
    if (!version) throw new P1Error('材料包不存在', 404);
    const submitted = decode<PackBody>(version.body);
    const notes = await packAnnotations(workspaceId, packId, undefined, 'GET', userId);
    return {
      ...submitted,
      status: String(version.state) === 'reviewed' ? 'reviewed' : 'submitted',
      annotations: notes.annotations?.filter((entry) => entry.version === submitted.version) ?? [],
    };
  }
  return pack;
}

export async function updatePack(
  workspaceId: string,
  packId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const input = z
    .object({
      title: z.string().trim().min(1).max(160).optional(),
      sections: z
        .array(
          z
            .object({
              id: z.string().uuid(),
              title: z.string().trim().min(1).max(160),
              content: z.string().max(12000),
              sourceRefs: z
                .array(
                  z
                    .object({
                      documentId: z.string(),
                      name: z.string(),
                      page: z.number().int().positive(),
                      quote: z.string(),
                    })
                    .strict(),
                )
                .max(20),
            })
            .strict(),
        )
        .max(100)
        .optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0)
    .parse(body);
  const access = await workspaceAccess(workspaceId, userId);
  return transaction(async () => {
    const row = await getPackRow(workspaceId, packId, access.ownerId);
    const current = packFromRow(row);
    const next = {
      ...current,
      ...input,
      version: current.version + 1,
      status: 'draft' as const,
      submittedAt: null,
      updatedAt: new Date().toISOString(),
    };
    for (const section of next.sections) {
      section.sourceRefs = section.sourceRefs.map((ref) => {
        const document = access.workspace.documents.find((doc) => doc.id === ref.documentId);
        const page = document?.pages[ref.page - 1];
        if (!document || !page || !ref.quote || !page.includes(ref.quote))
          throw new P1Error('引用必须能在当前事项的原文页逐字定位');
        return { ...ref, name: document.name };
      });
    }
    const encrypted = seal(JSON.stringify(next));
    await query(
      'UPDATE packs SET status=?,version=?,body=?,submitted_version=NULL,submitted_at=NULL,updated_at=? WHERE id=? AND workspace_id=? AND owner_id=?',
      [
        next.status,
        next.version,
        encrypted,
        Date.parse(next.updatedAt),
        packId,
        workspaceId,
        access.ownerId,
      ],
    );
    await query(
      'INSERT INTO pack_versions (pack_id,workspace_id,owner_id,version,state,body,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        packId,
        workspaceId,
        access.ownerId,
        next.version,
        'draft',
        encrypted,
        userId,
        Date.parse(next.updatedAt),
      ],
    );
    await auditEvent(userId, 'pack', packId, 'pack.edited');
    return next;
  });
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buffer: Buffer) {
  let crc = 0xffffffff;
  for (const value of buffer) crc = crcTable[(crc ^ value) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function zip(entries: { name: string; data: Buffer }[]) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(0, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    const localPart = Buffer.concat([header, name, data]);
    local.push(localPart);
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x800, 8);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([centralHeader, name]));
    offset += localPart.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function packArchive(pack: PackBody) {
  const checklist = {
    label: 'AI 草稿',
    title: pack.title,
    version: pack.version,
    sections: pack.sections.map(({ id, title, content, sourceRefs }) => ({
      id,
      title,
      content,
      sourceRefs,
    })),
  };
  const csv = [
    '材料,要求,来源页码,原文引用',
    ...pack.sections.map((section) =>
      [
        section.title,
        section.content,
        section.sourceRefs.map((ref) => ref.page).join(';'),
        section.sourceRefs.map((ref) => ref.quote).join(';'),
      ]
        .map((v) => `"${String(v).replaceAll('"', '""')}"`)
        .join(','),
    ),
  ].join('\r\n');
  const summary = [
    '事项,材料,状态,要求',
    ...pack.sections.map((section) =>
      [pack.title, section.title, '待准备', section.content]
        .map((v) => `"${String(v).replaceAll('"', '""')}"`)
        .join(','),
    ),
  ].join('\r\n');
  const readme = `${pack.title}\n版本：${pack.version}\n状态：AI 草稿，请核对后使用。系统不会代签、代盖章或代提交。\n`;
  const personalStatement =
    '个人陈述初稿（AI 草稿）\n\n请由本人填写真实经历、分工与成果。当前系统没有可核实的个人陈述事实，因此未自动编写或代填个人经历。\n';
  const checks =
    '提交前检查清单（AI 草稿）\n☐ 核对每项材料要求与来源引用\n☐ 核对文件格式、命名和份数\n☐ 需要签字或盖章的材料已人工核实\n☐ 截止时间与提交方式已人工确认\n☐ 未将本草稿视为已签署或已提交材料\n';
  const references = pack.sections.flatMap((section) =>
    section.sourceRefs.map((source) => ({
      sectionId: section.id,
      sectionTitle: section.title,
      ...source,
    })),
  );
  return zip([
    { name: '材料清单.csv', data: Buffer.from('\ufeff' + csv) },
    { name: '汇总表.csv', data: Buffer.from('\ufeff' + summary) },
    {
      name: '材料包草稿.json',
      data: Buffer.from(JSON.stringify(checklist, null, 2)),
    },
    {
      name: '来源引用.json',
      data: Buffer.from(JSON.stringify(references, null, 2)),
    },
    { name: '个人陈述初稿.txt', data: Buffer.from(personalStatement) },
    { name: '提交前检查清单.txt', data: Buffer.from(checks) },
    { name: '使用说明.txt', data: Buffer.from(readme) },
  ]);
}

export async function exportPack(
  workspaceId: string,
  packId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  z.object({ confirmed: z.literal(true) })
    .strict()
    .parse(body);
  return accountChange(async () => {
    const access = await workspaceAccess(workspaceId, userId);
    await requireTeamManager(access, '仅事项负责人可以导出材料包');
    const row = await getPackRow(workspaceId, packId, access.ownerId);
    const current = packFromRow(row);
    if (current.status !== 'draft') throw new P1Error('请先编辑为草稿状态再导出', 409);
    const next = {
      ...current,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    const bytes = packArchive(next);
    const storageName = `pack-${workspaceId}-${packId}-v${next.version}-${randomUUID()}.enc`;
    await writeFile(path.join(dataDir, 'uploads', storageName), seal(bytes), {
      flag: 'wx',
      mode: 0o600,
    });
    const encrypted = seal(JSON.stringify(next));
    const now = Date.parse(next.updatedAt);
    await query(
      'UPDATE packs SET version=?,body=?,updated_at=? WHERE id=? AND workspace_id=? AND owner_id=?',
      [next.version, encrypted, now, packId, workspaceId, access.ownerId],
    );
    await query(
      'INSERT INTO pack_versions (pack_id,workspace_id,owner_id,version,state,body,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
      [packId, workspaceId, access.ownerId, next.version, 'exported', encrypted, userId, now],
    );
    await query(
      'INSERT INTO pack_exports (id,pack_id,workspace_id,owner_id,version,storage_name,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)',
      [randomUUID(), packId, workspaceId, access.ownerId, next.version, storageName, userId, now],
    );
    await auditEvent(userId, 'pack', packId, 'pack.exported');
    return {
      export: {
        version: next.version,
        createdAt: next.updatedAt,
        downloadUrl: `/api/workspaces/${encodeURIComponent(workspaceId)}/packs/${encodeURIComponent(packId)}/exports/${next.version}`,
      },
    };
  });
}

export async function downloadPack(
  workspaceId: string,
  packId: string,
  version: number,
  userId = currentOwnerId(),
) {
  const access = await workspaceAccess(workspaceId, userId);
  if (access.role === 'member' && access.workspace.sharedWithTeam)
    throw new P1Error('导出文件不存在', 404);
  const [row] = await query(
    'SELECT storage_name FROM pack_exports WHERE pack_id=? AND workspace_id=? AND owner_id=? AND version=?',
    [packId, workspaceId, access.ownerId, version],
  );
  if (!row) throw new P1Error('导出文件不存在', 404);
  const bytes = unseal(
    await readFile(path.join(dataDir, 'uploads', path.basename(String(row.storage_name))), 'utf8'),
  );
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''zhiqi-pack-v${version}.zip`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function submitPack(
  workspaceId: string,
  packId: string,
  body: unknown,
  userId = currentOwnerId(),
) {
  const input = z
    .object({
      version: z.number().int().positive(),
      confirmed: z.literal(true),
    })
    .strict()
    .parse(body);
  return accountChange(async () => {
    const [pending] = await query('SELECT user_id FROM account_deletions WHERE user_id=?', [
      userId,
    ]);
    if (pending) throw new AccountError('账号处于注销冷静期', 403, 'ACCOUNT_DELETION_PENDING');
    const access = await workspaceAccess(workspaceId, userId);
    await requireTeamManager(access, '仅事项负责人可以提交材料包审核');
    const row = await getPackRow(workspaceId, packId, access.ownerId);
    const current = packFromRow(row);
    const [exported] = await query(
      'SELECT id FROM pack_exports WHERE pack_id=? AND version=? AND owner_id=?',
      [packId, input.version, access.ownerId],
    );
    if (input.version !== current.version || !exported || current.status !== 'draft')
      throw new P1Error('提交版本必须是当前已导出的草稿版本', 409);
    const now = new Date().toISOString();
    const submitted = {
      ...current,
      version: current.version + 1,
      status: 'submitted' as const,
      submittedAt: now,
      updatedAt: now,
    };
    const encrypted = seal(JSON.stringify(submitted));
    await query(
      "UPDATE packs SET status='submitted',version=?,body=?,submitted_version=?,submitted_at=?,updated_at=? WHERE id=? AND workspace_id=? AND owner_id=?",
      [
        submitted.version,
        encrypted,
        submitted.version,
        Date.parse(now),
        Date.parse(now),
        packId,
        workspaceId,
        access.ownerId,
      ],
    );
    await query(
      'INSERT INTO pack_versions (pack_id,workspace_id,owner_id,version,state,body,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        packId,
        workspaceId,
        access.ownerId,
        submitted.version,
        'submitted',
        encrypted,
        userId,
        Date.parse(now),
      ],
    );
    await auditEvent(userId, 'pack', packId, 'pack.submitted');
    return {
      pack: {
        id: packId,
        status: submitted.status,
        version: submitted.version,
        submittedAt: now,
      },
    };
  });
}

export async function packAnnotations(
  workspaceId: string,
  packId: string,
  body: unknown,
  method: string,
  userId = currentOwnerId(),
) {
  let access: WorkspaceAccess | null = null;
  try {
    access = await workspaceAccess(workspaceId, userId);
  } catch {}
  const ownerId = access?.ownerId || (await getTeacherPackScope(workspaceId, userId)).ownerId;
  const row = await getPackRow(workspaceId, packId, ownerId);
  const pack = packFromRow(row);
  const teacher = !access;
  const [latestSubmittedVersion] = teacher
    ? await query(
        "SELECT version,body FROM pack_versions WHERE pack_id=? AND workspace_id=? AND owner_id=? AND state IN ('submitted','reviewed') ORDER BY version DESC LIMIT 1",
        [packId, workspaceId, ownerId],
      )
    : [];
  if (teacher && !latestSubmittedVersion) throw new P1Error('材料包不存在', 404);
  if (method === 'GET') {
    const where = teacher
      ? " AND version IN (SELECT v.version FROM pack_versions v WHERE v.pack_id=? AND v.workspace_id=? AND v.owner_id=? AND v.state IN ('submitted','reviewed'))"
      : '';
    const keys = [packId, workspaceId, ownerId];
    const rows = await query(
      'SELECT id,version,author_id,author_role,body,created_at FROM pack_annotations WHERE pack_id=? AND workspace_id=? AND owner_id=?' +
        where +
        ' ORDER BY created_at',
      teacher ? [...keys, ...keys] : keys,
    );
    return {
      annotations: await Promise.all(
        rows.map(async (item) => {
          const data = decode<{ sectionId: string | null; body: string }>(item.body);
          return {
            id: String(item.id),
            version: Number(item.version),
            sectionId: data.sectionId,
            authorId: String(item.author_id),
            authorName: await annotationAuthor(String(item.author_id)),
            authorRole: String(item.author_role),
            body: data.body,
            createdAt: iso(item.created_at),
          };
        }),
      ),
    };
  }
  const input = z
    .object({
      sectionId: z.string().uuid().nullable(),
      body: z.string().trim().min(1).max(4000),
    })
    .strict()
    .parse(body);
  if (teacher && !row.submitted_version && !(await teamWorkspaceScope(workspaceId, userId)))
    throw new P1Error('材料包不存在', 404);
  if (!teacher && access?.role === 'member' && !pack.sections.length)
    throw new P1Error('材料包不可用', 404);
  const target = teacher ? decode<PackBody>(latestSubmittedVersion!.body) : pack;
  if (input.sectionId && !target.sections.some((section) => section.id === input.sectionId))
    throw new P1Error('材料包章节不存在', 404);
  const now = timestamp();
  const id = randomUUID();
  const authorRole = teacher ? 'teacher' : 'student';
  const version = teacher ? Number(latestSubmittedVersion!.version) : pack.version;
  const encrypted = seal(JSON.stringify(input));
  await transaction(async () => {
    await query(
      'INSERT INTO pack_annotations (id,pack_id,workspace_id,owner_id,version,author_id,author_role,body,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [id, packId, workspaceId, ownerId, version, userId, authorRole, encrypted, now],
    );
    await auditEvent(userId, 'pack', packId, 'pack.annotated');
    if (teacher) {
      const next = {
        ...target,
        status: 'reviewed' as const,
        updatedAt: new Date(now).toISOString(),
      };
      await query(
        "UPDATE packs SET status='reviewed',body=?,updated_at=? WHERE id=? AND workspace_id=? AND owner_id=? AND version=? AND submitted_version=?",
        [seal(JSON.stringify(next)), now, packId, workspaceId, ownerId, version, version],
      );
      await query(
        "UPDATE pack_versions SET state='reviewed' WHERE pack_id=? AND version=? AND owner_id=?",
        [packId, version, ownerId],
      );
    }
  });
  return {
    id,
    version,
    sectionId: input.sectionId,
    authorId: userId,
    authorName: await annotationAuthor(userId),
    authorRole,
    body: input.body,
    createdAt: new Date(now).toISOString(),
  };
}

async function auditEvent(actorId: string, scopeType: string, scopeId: string, action: string) {
  await query(
    'INSERT INTO audit_events (id,actor_id,scope_type,scope_id,action,created_at) VALUES (?,?,?,?,?,?)',
    [randomUUID(), actorId, scopeType, scopeId, action, timestamp()],
  );
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleP1Request(
  request: Request,
  parts: string[],
  userId: string,
): Promise<Response | null> {
  const method = request.method;
  const [resource, id, action, itemId, extra, finalId] = parts;
  const body = () => readJson(request);
  if (
    resource === 'notices' &&
    id &&
    action === 'collaborators' &&
    itemId === 'join' &&
    method === 'POST'
  )
    await requireTeacher(userId);
  const legacy =
    resource === 'classes' ||
    (resource === 'teacher' && ['classes', 'notices', 'templates'].includes(id)) ||
    resource === 'notices';
  if (legacy && method !== 'GET') {
    const [cutover] = await query('SELECT id FROM site_settings WHERE id=?', [
      'competition_cutover',
    ]);
    if (cutover) throw new P1Error('旧接口已停止写入，请使用比赛与队伍接口', 404);
  }

  if (resource === 'teacher' && id === 'context' && method === 'GET' && parts.length === 2)
    return json(await getTeacherContext(userId));
  if (resource === 'teacher' && id === 'classes' && !action && method === 'POST')
    return json({ class: await createClass(await body(), userId) }, 201);
  if (
    resource === 'teacher' &&
    id === 'classes' &&
    action &&
    itemId === 'invitations' &&
    method === 'POST'
  )
    return json({ invitation: await createClassInvitation(action, await body(), userId) }, 201);
  if (resource === 'teacher' && id === 'templates' && !action && method === 'GET') {
    const classId = new URL(request.url).searchParams.get('classId') || undefined;
    return json({ templates: await listNoticeTemplates(classId, userId) });
  }
  if (resource === 'teacher' && id === 'templates' && !action && method === 'POST')
    return json({ template: await createNoticeTemplate(await body(), userId) }, 201);
  if (resource === 'classes' && id === 'join' && parts.length === 2 && method === 'POST')
    return json({ membership: await joinClass(await body(), userId) }, 201);
  if (resource === 'classes' && id === 'mine' && parts.length === 2 && method === 'GET')
    return json({ classes: await listMyStudentClasses(userId) });
  if (resource === 'classes' && id && action === 'notices' && method === 'GET')
    return json({ notices: await listClassNotices(id, userId) });
  if (resource === 'notices' && id && !action && method === 'GET')
    return json(await getStudentNotice(id, userId));
  if (resource === 'notices' && id && action === 'claim' && method === 'POST') {
    const result = await claimNotice(id, userId);
    return json(
      { workspace: result.workspace, created: result.created },
      result.created ? 201 : 200,
    );
  }
  if (resource === 'notices' && id && action === 'confirm' && method === 'POST') {
    z.object({})
      .strict()
      .parse(await body());
    return json(await confirmStudentNotice(id, userId));
  }
  if (
    resource === 'notices' &&
    id &&
    action === 'collaborators' &&
    itemId === 'join' &&
    method === 'POST'
  )
    return json(
      {
        collaboration: await joinNoticeCollaboration(id, await body(), userId),
      },
      201,
    );
  if (resource === 'teacher' && id === 'notices' && !action && method === 'POST')
    return json({ notice: await publishNotice(await body(), userId) }, 201);
  if (resource === 'teacher' && id === 'notices' && !action && method === 'GET') {
    const classId = new URL(request.url).searchParams.get('classId') || undefined;
    return json({ notices: await listTeacherNotices(classId, userId) });
  }
  if (
    resource === 'teacher' &&
    id === 'notices' &&
    action &&
    itemId === 'dashboard' &&
    !extra &&
    method === 'GET'
  )
    return json(await teacherDashboard(action, userId));
  if (
    resource === 'teacher' &&
    id === 'notices' &&
    action &&
    itemId === 'dashboard' &&
    extra === 'students' &&
    method === 'GET'
  )
    return json(await teacherDashboardStudents(action, new URL(request.url).searchParams, userId));
  if (
    resource === 'teacher' &&
    id === 'notices' &&
    action &&
    itemId === 'invitations' &&
    method === 'POST'
  )
    return json(
      {
        invitation: await createNoticeInvitation(action, await body(), userId),
      },
      201,
    );

  if (resource === 'workspaces' && !id && method === 'GET')
    return json(await listAccessibleWorkspaces(userId));
  if (resource === 'workspaces' && id && !action && method === 'GET') {
    try {
      const access = await workspaceAccess(id, userId);
      return json(
        workspaceDto(access.workspace, access.role, access.workspace.canUsePrivateWorkspace),
      );
    } catch (error) {
      if (error instanceof P1Error && error.status === 404) return null;
      throw error;
    }
  }
  if (resource === 'workspaces' && id && action === 'files' && itemId && method === 'GET') {
    const access = await workspaceAccess(id, userId);
    const document = access.workspace.documents.find((entry) => entry.id === itemId);
    if (!document) throw new P1Error('文件不存在', 404);
    if (!document.path)
      return new Response(document.pages.join('\n\n—— 下一页 ——\n\n'), {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    const bytes = unseal(
      await readFile(path.join(dataDir, 'uploads', path.basename(document.path)), 'utf8'),
    );
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': document.mime,
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(document.name)}`,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  if (resource === 'workspaces' && id && action === 'members' && !itemId && method === 'GET') {
    const members = await listWorkspaceMembers(id, userId);
    const scope = await teamWorkspaceScope(id, userId);
    if (!scope || Number(scope.active) !== 1 || !scope.role) return json({ members });
    const teamId = String(scope.team_id);
    return json({
      members,
      teamId,
      teamName: String(scope.team_name),
      teachers: await teamTeachers(teamId, userId),
    });
  }
  if (
    resource === 'workspaces' &&
    id &&
    action === 'members' &&
    itemId === 'invitations' &&
    method === 'POST'
  )
    return json({ invitation: await inviteWorkspaceMember(id, await body(), userId) }, 201);
  if (resource === 'workspaces' && id && action === 'members' && !itemId && method === 'POST')
    return json({ member: await joinWorkspace(id, await body(), userId) }, 201);
  if (resource === 'workspaces' && id && action === 'members' && itemId && method === 'DELETE') {
    await removeWorkspaceMember(id, itemId, userId);
    return new Response(null, {
      status: 204,
      headers: { 'Cache-Control': 'no-store' },
    });
  }
  if (
    resource === 'workspaces' &&
    id &&
    action === 'tasks' &&
    itemId &&
    extra === 'claim' &&
    method === 'POST'
  ) {
    z.object({})
      .strict()
      .parse(await body());
    const access = await workspaceAccess(id, userId);
    return json(workspaceChangeDto(access, await claimWorkspaceTask(id, itemId, userId)));
  }
  if (
    resource === 'workspaces' &&
    id &&
    action === 'tasks' &&
    itemId &&
    !extra &&
    method === 'PATCH'
  ) {
    const access = await workspaceAccess(id, userId);
    const next = await updateMemberTask(id, itemId, await body(), userId);
    return json(workspaceChangeDto(access, next));
  }
  if (resource === 'workspaces' && id && action === 'tasks' && !itemId && method === 'POST') {
    const access = await workspaceAccess(id, userId);
    await requireTeamManager(access, '事项不存在或无权生成任务');
    const next = await withOwner(access.ownerId, () =>
      mutateWorkspace(id, (workspace) => {
        workspace.tasks.push(...draftTasks(workspace.fields, workspace.tasks));
      }),
    );
    return json(workspaceChangeDto(access, next));
  }
  if (
    resource === 'workspaces' &&
    id &&
    !itemId &&
    method === 'GET' &&
    (action === 'tasks' || action === 'fields')
  ) {
    const access = await workspaceAccess(id, userId);
    return json(
      action === 'tasks' ? { tasks: access.workspace.tasks } : { fields: access.workspace.fields },
    );
  }
  if (
    resource === 'workspaces' &&
    id &&
    ((action === 'fields' && itemId && method === 'PATCH') ||
      (action === 'confirm-tasks' && !itemId && method === 'POST'))
  ) {
    const access = await workspaceAccess(id, userId);
    await requireTeamManager(access, '事项不存在或无权修改日期');
    const patch = action === 'fields' ? fieldPatchSchema.parse(await body()) : null;
    const next = await withOwner(access.ownerId, () =>
      mutateWorkspace(id, (workspace) => {
        if (!patch) return confirmLinkedTasks(workspace);
        const field = workspace.fields.find((field) => field.id === itemId);
        if (!field) throw new P1Error('字段不存在', 404);
        Object.assign(field, patch);
        if (field.type === 'date') field.date = normalizeTimelineDate(patch.value);
        updateTimelineFromField(workspace, field);
      }),
    );
    return json(workspaceChangeDto(access, next));
  }

  if (resource === 'workspaces' && id && action === 'calendar' && !itemId && method === 'GET') {
    const { workspace } = await workspaceAccess(id, userId);
    const selected = new Set(new URL(request.url).searchParams.getAll('task'));
    const tasks = workspace.tasks.filter(
      (task) => task.confirmed && task.date && (!selected.size || selected.has(task.id)),
    );
    if (!tasks.length) throw new P1Error('请先确认至少一个带日期的任务');
    return new Response(calendar(tasks, workspace.title), {
      headers: {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="zhiqi-calendar.ics"',
        'Cache-Control': 'private, no-store',
      },
    });
  }

  if (
    resource === 'workspaces' &&
    id &&
    action === 'materials' &&
    !itemId &&
    (method === 'GET' || method === 'POST')
  ) {
    const access = await workspaceAccess(id, userId);
    if (method === 'POST') {
      await requireTeamManager(access, '只有事项负责人可以生成材料清单');
      z.object({})
        .strict()
        .parse(await body());
    }
    return withOwner(access.ownerId, async () =>
      json(await getMaterialsPayload(access.workspace), method === 'POST' ? 201 : 200),
    );
  }

  if (
    resource === 'workspaces' &&
    id &&
    action === 'materials' &&
    itemId &&
    !extra &&
    method === 'PATCH'
  ) {
    const access = await workspaceAccess(id, userId);
    const input = z
      .object({
        status: z.enum(['not_started', 'preparing', 'uploaded', 'revisions_needed']).optional(),
        dueAt: z.union([z.iso.date(), z.iso.datetime()]).nullable().optional(),
      })
      .strict()
      .refine((patch) => patch.status !== undefined || Object.hasOwn(patch, 'dueAt'))
      .parse(await body());
    return withOwner(access.ownerId, async () => {
      await syncMaterials(access.workspace);
      const updated = await updateMaterialStatus(
        access.workspace,
        itemId,
        input.status,
        input.dueAt,
      );
      const current = await getMaterialsPayload(access.workspace);
      return json({
        item: current.items.find((entry) => entry.id === updated.id),
        summary: current.summary,
      });
    });
  }

  if (resource === 'workspaces' && id && action === 'materials' && itemId) {
    const access = await workspaceAccess(id, userId);
    if (access.role !== 'owner') {
      return withOwner(access.ownerId, async () => {
        if (parts[4] === 'files' && parts[5]) {
          const fileId = parts[5];
          if (method === 'GET') {
            const { file, bytes } = await readMaterialFile(id, itemId, fileId);
            return new Response(new Uint8Array(bytes), {
              headers: {
                'Content-Type': file.mime,
                'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
              },
            });
          }
          if (method === 'DELETE') {
            const removed = await removeMaterialFile(id, itemId, fileId);
            const current = await getMaterialsPayload(access.workspace);
            return json({
              ok: true,
              item: current.items.find((entry) => entry.id === removed.id),
              summary: current.summary,
            });
          }
        }
        if (parts[4] === 'files' && !parts[5] && method === 'POST') {
          if (+request.headers.get('content-length')! > 22 * 1024 * 1024)
            throw new MaterialUploadError('文件超过 20 MB，请压缩后重试', 413);
          const form = await request.formData();
          const item = await uploadMaterialFile(access.workspace, itemId, form);
          const current = await getMaterialsPayload(access.workspace);
          return json(
            {
              file: current.items.find((entry) => entry.id === item.id)?.files.at(-1),
              item: current.items.find((entry) => entry.id === item.id),
              summary: current.summary,
            },
            201,
          );
        }
        if (parts[4] === 'reminders' && parts[5] === 'read' && method === 'POST') {
          z.object({})
            .strict()
            .parse(await body());
          await markMaterialRemindersRead(id, itemId);
          return json(await getMaterialsPayload(access.workspace));
        }
        if (!parts[4] && method === 'GET') return json(await getMaterialsPayload(access.workspace));
        return null;
      }).then((response) => response);
    }
  }

  if (resource === 'workspaces' && id && action === 'packs' && !itemId) {
    if (method === 'GET') return json({ packs: await listPacks(id, userId) });
    if (method === 'POST') return json({ pack: await createPack(id, await body(), userId) }, 201);
  }
  if (resource === 'workspaces' && id && action === 'packs' && itemId) {
    if (itemId === 'invitations') return null;
    if (extra === 'exports' && finalId && method === 'GET')
      return downloadPack(id, itemId, Number(finalId), userId);
    if (extra === 'export' && method === 'POST')
      return json(await exportPack(id, itemId, await body(), userId), 201);
    if (extra === 'submit' && method === 'POST')
      return json(await submitPack(id, itemId, await body(), userId));
    if (extra === 'annotations' && !finalId && method === 'GET')
      return json(await packAnnotations(id, itemId, undefined, method, userId));
    if (extra === 'annotations' && !finalId && method === 'POST')
      return json(
        {
          annotation: await packAnnotations(id, itemId, await body(), method, userId),
        },
        201,
      );
    if (!extra && method === 'GET') return json({ pack: await getPack(id, itemId, userId) });
    if (!extra && method === 'PATCH')
      return json({ pack: await updatePack(id, itemId, await body(), userId) });
  }
  return null;
}
