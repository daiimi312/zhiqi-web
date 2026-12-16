import { randomUUID } from 'node:crypto';
import { query, transaction, linkTeamWorkspace } from './store.ts';
import { seal, unseal } from './crypto.ts';

type LegacyRow = Awaited<ReturnType<typeof query>>[number];

async function migrateNotices(classId: string, competitionId: string) {
  const notices = await query(
    'SELECT id,body,created_at FROM teacher_notices WHERE class_id=? ORDER BY created_at,id',
    [classId],
  );
  for (const notice of notices) {
    const snapshot = JSON.parse(unseal(String(notice.body)).toString());
    const date = Date.parse(String(snapshot.dueAt ?? ''));
    await query(
      'INSERT INTO competition_notices (notice_id,competition_id,title,due_at,require_pack,created_at) VALUES (?,?,?,?,?,?)',
      [
        String(notice.id),
        competitionId,
        String(snapshot.title).slice(0, 200),
        Number.isFinite(date) ? date : null,
        snapshot.requirePack ? 1 : 0,
        Number(notice.created_at),
      ],
    );
    const { classId: _classId, workspaceId: _source, ...body } = snapshot;
    await query('INSERT INTO competition_notice_bodies (notice_id,body) VALUES (?,?)', [
      String(notice.id),
      seal(JSON.stringify(body)),
    ]);
  }
  return notices;
}

async function migrateStudent(
  student: LegacyRow,
  notices: LegacyRow[],
  classId: string,
  competitionId: string,
  teamName: string,
) {
  const userId = String(student.user_id);
  const teamId = randomUUID();
  const joinedAt = Number(student.joined_at);
  await query('INSERT INTO teams (id,name,created_by,created_at,dissolved_at) VALUES (?,?,?,?,?)', [
    teamId,
    teamName,
    userId,
    joinedAt,
    null,
  ]);
  await query(
    'INSERT INTO team_members (id,team_id,user_id,role,real_name,student_number,student_number_hash,joined_at) VALUES (?,?,?,?,?,?,?,?)',
    [
      randomUUID(),
      teamId,
      userId,
      'leader',
      String(student.real_name),
      student.student_number ? String(student.student_number) : null,
      student.student_number_hash ? String(student.student_number_hash) : null,
      joinedAt,
    ],
  );
  await query(
    'INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,?,?)',
    [randomUUID(), competitionId, teamId, 'active', joinedAt],
  );
  await query(
    'INSERT INTO legacy_class_migrations (class_id,student_user_id,competition_id,team_id,migrated_at) VALUES (?,?,?,?,?)',
    [classId, userId, competitionId, teamId, Date.now()],
  );
  let migratedClaims = 0;
  for (const notice of notices) {
    const noticeId = String(notice.id);
    const [claim] = await query(
      'SELECT c.workspace_id,c.claimed_at FROM notice_claims c INNER JOIN user_workspaces w ON w.id=c.workspace_id AND w.owner_id=c.user_id WHERE c.notice_id=? AND c.user_id=?',
      [noticeId, userId],
    );
    if (claim) {
      await query(
        'INSERT INTO team_notice_claims (notice_id,team_id,workspace_id,claimed_by,claimed_at) VALUES (?,?,?,?,?)',
        [noticeId, teamId, String(claim.workspace_id), userId, Number(claim.claimed_at)],
      );
      await linkTeamWorkspace(teamId, String(claim.workspace_id), userId);
      migratedClaims += 1;
    }
    const [receipt] = await query(
      'SELECT read_at,confirmed_at FROM notice_receipts WHERE notice_id=? AND user_id=?',
      [noticeId, userId],
    );
    if (receipt)
      await query(
        'INSERT INTO team_notice_receipts (notice_id,team_id,user_id,read_at,confirmed_at) VALUES (?,?,?,?,?)',
        [
          noticeId,
          teamId,
          userId,
          receipt.read_at == null ? null : Number(receipt.read_at),
          receipt.confirmed_at == null ? null : Number(receipt.confirmed_at),
        ],
      );
  }
  return migratedClaims;
}

/** Copy each class and its relations atomically. Original workspaces and artifacts stay in place. */
export async function migrateLegacyClasses() {
  const classes = await query('SELECT id FROM classes ORDER BY id');
  const totals = {
    migratedClasses: 0,
    migratedTeams: 0,
    migratedNotices: 0,
    migratedClaims: 0,
  };
  for (const row of classes) {
    const classId = String(row.id);
    const result = await transaction(async () => {
      const [legacy] = await query(
        'SELECT teacher_id,name,created_at FROM classes WHERE id=?' +
          (process.env.DATABASE_URL ? ' FOR UPDATE' : ''),
        [classId],
      );
      const [mapped] = await query(
        'SELECT competition_id FROM legacy_class_competitions WHERE class_id=?' +
          (process.env.DATABASE_URL ? ' FOR UPDATE' : ''),
        [classId],
      );
      if (!legacy || mapped) return null;
      const competitionId = randomUUID();
      const ownerId = String(legacy.teacher_id);
      const timestamp = Date.now();
      await query(
        'INSERT INTO competitions (id,owner_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)',
        [competitionId, ownerId, String(legacy.name), '', Number(legacy.created_at), timestamp],
      );
      const teachers = await query(
        "SELECT user_id,joined_at FROM class_members WHERE class_id=? AND role='teacher' AND user_id<>?",
        [classId, ownerId],
      );
      for (const teacher of teachers)
        await query(
          'INSERT INTO competition_collaborators (competition_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
          [competitionId, String(teacher.user_id), ownerId, Number(teacher.joined_at)],
        );
      for (const userId of [ownerId, ...teachers.map((teacher) => String(teacher.user_id))]) {
        const insert = process.env.DATABASE_URL ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
        await query(
          `${insert} INTO teacher_applications (user_id,teacher_status)
          SELECT id,'verified' FROM users WHERE id=?`,
          [userId],
        );
      }
      const notices = await migrateNotices(classId, competitionId);
      const templates = await query(
        'SELECT id,teacher_id,name,body,created_at FROM notice_templates WHERE class_id=?',
        [classId],
      );
      for (const template of templates)
        await query(
          'INSERT INTO competition_notice_templates (id,competition_id,name,body,created_by,created_at) VALUES (?,?,?,?,?,?)',
          [
            String(template.id),
            competitionId,
            String(template.name),
            String(template.body),
            String(template.teacher_id),
            Number(template.created_at),
          ],
        );
      const students = await query(
        "SELECT user_id,real_name,student_number,student_number_hash,joined_at FROM class_members WHERE class_id=? AND role='student' ORDER BY joined_at,id",
        [classId],
      );
      let claims = 0;
      for (const [index, student] of students.entries())
        claims += await migrateStudent(
          student,
          notices,
          classId,
          competitionId,
          `历史队伍 ${index + 1}`,
        );
      await query(
        'INSERT INTO legacy_class_competitions (class_id,competition_id,migrated_at) VALUES (?,?,?)',
        [classId, competitionId, timestamp],
      );
      return { teams: students.length, notices: notices.length, claims };
    });
    if (!result) continue;
    totals.migratedClasses += 1;
    totals.migratedTeams += result.teams;
    totals.migratedNotices += result.notices;
    totals.migratedClaims += result.claims;
  }
  return totals;
}

export async function completeLegacyCompetitionCutover() {
  await transaction(async () => {
    const [state] = await query('SELECT id FROM site_settings WHERE id=?', ['competition_cutover']);
    if (!state)
      await query('INSERT INTO site_settings (id,body) VALUES (?,?)', [
        'competition_cutover',
        seal(JSON.stringify({ completedAt: new Date().toISOString() })),
      ]);
  });
}
