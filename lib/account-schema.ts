import { contactHash, seal, unseal } from './crypto.ts';

export const memberName = (value: string) => value.normalize('NFC').replace(/\s/gu, '');
export const validMemberName = (value: string) =>
  [...value].length >= 2 &&
  [...value].length <= 12 &&
  /^[\p{L}\p{M}·・'’-]+$/u.test(value) &&
  /\p{L}/u.test(value);
export const studentNameHash = (value: string) =>
  contactHash('identity:student:name:v1:' + memberName(value).toLowerCase());
export const studentNumberHash = (schoolId: string, value: string) =>
  contactHash('identity:student:number:v1:' + schoolId + ':' + value.toUpperCase());
export const organizationHash = (id: string) => contactHash('identity:organization:v1:' + id);
export const studentNumberText = (value: string) => value.trim().normalize('NFKC');
export const validStudentNumber = (value: string) =>
  /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,79}$/u.test(value);
export const removedTeacher = 'deleted-teacher';
export const removedStudent = 'deleted-student';
export function readSnapshot(value: unknown) {
  if (!value) return '';
  try {
    return unseal(String(value)).toString();
  } catch {
    return '';
  }
}

export const accountTables = [
  'CREATE TABLE IF NOT EXISTS identity_mutation_lock (id VARCHAR(20) PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS organization_nodes (id VARCHAR(36) PRIMARY KEY, kind VARCHAR(16) NOT NULL, parent_id VARCHAR(36), name VARCHAR(160) NOT NULL, active INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS account_identities (user_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL, complete INTEGER NOT NULL, name_hash VARCHAR(64), school_hash VARCHAR(64), department_hash VARCHAR(64), class_hash VARCHAR(64), number_hash VARCHAR(64) UNIQUE)',
  'CREATE TABLE IF NOT EXISTS account_identity_audits (id VARCHAR(36) PRIMARY KEY, actor_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, action VARCHAR(40) NOT NULL, body LONGTEXT NOT NULL, created_at BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS username_changes (user_id VARCHAR(36) PRIMARY KEY, changed_at BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS competition_account_rules (competition_id VARCHAR(36) PRIMARY KEY, allow_multiple INTEGER NOT NULL DEFAULT 0, archived_at BIGINT)',
  'CREATE TABLE IF NOT EXISTS teacher_created_teams (team_id VARCHAR(36) PRIMARY KEY, competition_id VARCHAR(36) NOT NULL, member_limit INTEGER NOT NULL, archived_at BIGINT)',
  'CREATE TABLE IF NOT EXISTS account_notifications (id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, competition_id VARCHAR(36) NOT NULL, team_id VARCHAR(36) NOT NULL, event_type VARCHAR(24) NOT NULL, message TEXT NOT NULL, created_at BIGINT NOT NULL, read_at BIGINT)',
  'CREATE TABLE IF NOT EXISTS competition_notice_authors (notice_id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL)',
  'CREATE TABLE IF NOT EXISTS voice_note_authors (note_id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL)',
  'CREATE TABLE IF NOT EXISTS account_deletions (user_id VARCHAR(36) PRIMARY KEY, requested_at BIGINT NOT NULL, delete_at BIGINT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS account_cleanup_files (folder VARCHAR(16) NOT NULL, storage_name VARCHAR(180) NOT NULL, PRIMARY KEY (folder,storage_name))',
  'CREATE TABLE IF NOT EXISTS account_deletion_mail (id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL, next_attempt BIGINT NOT NULL, expires_at BIGINT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS account_avatars (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL UNIQUE,
    storage_name VARCHAR(64),
    mime VARCHAR(24) NOT NULL,
    byte_size INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    status VARCHAR(12) NOT NULL CHECK (status IN ('pending','approved','rejected')),
    submitted_at BIGINT NOT NULL,
    reviewed_at BIGINT,
    reviewer_id VARCHAR(36),
    reviewer_name VARCHAR(160),
    review_reason LONGTEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`,
];

type Execute = (
  sql: string,
  params?: (string | number | null)[],
) => Promise<Record<string, unknown>[]>;

export async function migrateAccountSchema(execute: Execute, mysql: boolean) {
  const insert = mysql ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
  await execute(insert + ' INTO identity_mutation_lock (id) VALUES (?)', ['accounts']);
  const indexes = [
    ['identity_student_name', 'account_identities', 'name_hash'],
    ['identity_roster', 'account_identities', 'school_hash,department_hash,class_hash'],
    ['organization_parent', 'organization_nodes', 'parent_id'],
    ['teacher_teams_competition', 'teacher_created_teams', 'competition_id'],
    ['account_notification_user', 'account_notifications', 'user_id,read_at,created_at'],
    ['account_deletion_due', 'account_deletions', 'delete_at'],
    ['account_avatar_review_queue', 'account_avatars', 'status,submitted_at,id'],
  ];
  for (const [index, table, columns] of indexes) {
    if (mysql) {
      const [exists] = await execute(
        'SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?',
        [table, index],
      );
      if (exists) continue;
    }
    try {
      await execute(
        'CREATE INDEX ' +
          (mysql ? '' : 'IF NOT EXISTS ') +
          index +
          ' ON ' +
          table +
          '(' +
          columns +
          ')',
      );
    } catch (error) {
      if (!mysql || !/duplicate key name/i.test(String(error))) throw error;
    }
  }
  const [done] = await execute('SELECT id FROM schema_migrations WHERE id=?', [
    'account-identity-v1',
  ]);
  if (done) return;
  const rows = await execute(`SELECT m.user_id,m.real_name,m.student_number FROM team_members m
    JOIN users u ON u.id=m.user_id LEFT JOIN teacher_applications a ON a.user_id=m.user_id
    LEFT JOIN account_identities i ON i.user_id=m.user_id
    WHERE a.user_id IS NULL AND i.user_id IS NULL ORDER BY m.joined_at DESC,m.id`);
  const snapshots = new Map<string, { realName: string; studentNumber: string }>();
  for (const row of rows) {
    const id = String(row.user_id);
    const profile = snapshots.get(id) ?? { realName: '', studentNumber: '' };
    const name = memberName(readSnapshot(row.real_name));
    const number = studentNumberText(readSnapshot(row.student_number));
    if (!profile.realName && validMemberName(name)) profile.realName = name;
    if (!profile.studentNumber && validStudentNumber(number)) profile.studentNumber = number;
    snapshots.set(id, profile);
  }
  for (const [id, profile] of snapshots) {
    if (!profile.realName && !profile.studentNumber) continue;
    await execute(
      insert + ' INTO account_identities (user_id,body,complete,name_hash) VALUES (?,?,0,?)',
      [
        id,
        seal(JSON.stringify(profile)),
        profile.realName ? studentNameHash(profile.realName) : null,
      ],
    );
  }
  await execute(insert + ' INTO schema_migrations (id) VALUES (?)', ['account-identity-v1']);
}
