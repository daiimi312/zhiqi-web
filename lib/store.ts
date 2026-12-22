import { unlink } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import path from 'node:path';
import {
  dataDir,
  seal,
  decodeStored,
  normalizeTeacherRealName,
  teacherRealNameHash,
} from './crypto.ts';
import { StoredDataError } from './api-errors.ts';
import type { Workspace, Chunk, PersonalProfile } from './types.ts';
import { accountTables, migrateAccountSchema } from './account-schema.ts';
export { dataDir };
// 开发热更新时保留连接池、SQLite 句柄和建表状态，避免重复建立连接。
const globals = globalThis as unknown as {
  zhiqiPool?: Pool;
  zhiqiLocal?: DatabaseSync;
  zhiqiReady?: { version: number; promise: Promise<void> };
};
const schemaVersion = 11;
// 为当前异步事务保存专用 MySQL 连接，不与并发请求共用事务状态。
const connection = new AsyncLocalStorage<PoolConnection>();
// 为当前异步请求保存已登录用户 ID，后续资料查询都从这里取归属。
const owner = new AsyncLocalStorage<string>();
// 用户归属随异步请求传递；未设置归属时拒绝访问，不能退回公共工作空间。
/**
 * 为一次业务请求绑定用户归属。上下文随 Promise 链传递，不能使用全局变量保存当前用户。
 * 所有事项、个人条件和检索索引必须在此作用域内访问；归属只取已验证的会话。
 */
export const withOwner = <T>(id: string, fn: () => T) => owner.run(id, fn);
function ownerId() {
  // 读取当前请求的账号归属。
  const id = owner.getStore();
  // 缺少归属时拒绝访问，不能默认读取公共资料或其他用户资料。
  if (!id) throw new Error('请先登录');
  // 返回已验证的归属 ID，供带 owner_id 条件的查询使用。
  return id;
}
/** Expose the authenticated request owner to adjacent data stores without accepting a client ID. */
export function currentOwnerId() {
  return ownerId();
}
// 配置数据库连接地址时使用 MySQL，否则只允许开发环境使用 SQLite。
const useMysql = () => Boolean(process.env.DATABASE_URL);
function pool() {
  // 首次查询才创建连接池，后续请求复用同一连接池，最多保留十个连接。
  return (globals.zhiqiPool ??= mysql.createPool({
    uri: process.env.DATABASE_URL!,
    connectionLimit: 10,
    ...(process.env.MYSQL_SSL_CA
      ? {
          ssl: {
            ca: process.env.MYSQL_SSL_CA.replace(/\\n/g, '\n'),
            rejectUnauthorized: true,
          },
        }
      : {}),
  }));
}
function local() {
  // 正式环境缺少 MySQL 配置时直接报错，避免悄悄写进本地数据库。
  if (process.env.NODE_ENV === 'production') throw new Error('生产环境请配置 MySQL DATABASE_URL');
  if (!globals.zhiqiLocal) {
    // 开发数据库放在当前数据目录，与正式站数据库分开。
    globals.zhiqiLocal = new DatabaseSync(path.join(dataDir, 'accounts.sqlite'));
    // 开启 WAL 并允许等待写锁五秒，减少本地并发操作造成的锁冲突。
    globals.zhiqiLocal.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
  }
  // 返回复用的本地连接，不在每次查询后重新打开文件。
  return globals.zhiqiLocal;
}
/**
 * 执行参数化 SQL，并在事务存在时复用同一连接。
 * MySQL 使用连接池；开发用 SQLite 同步执行，返回统一的行数组。
 */
async function raw(
  sql: string,
  values: (string | number | null)[] = [],
): Promise<Record<string, unknown>[]> {
  if (useMysql()) {
    // 事务内优先使用绑定连接，事务外使用连接池，并通过参数绑定传入数据。
    const [rows] = await (connection.getStore() || pool()).execute<RowDataPacket[]>(sql, values);
    // SELECT 返回行数组，写入结果统一转换为空数组。
    return Array.isArray(rows) ? rows : [];
  }
  // SQLite 先准备语句，参数值不会拼接进 SQL 文本。
  const stmt = local().prepare(sql);
  // 读取语句返回所有记录，其他语句按写入方式执行。
  if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return stmt.all(...values) as Record<string, unknown>[];
  // 执行带参数的本地写入语句。
  stmt.run(...values);
  return [];
}
/**
 * 只创建不存在的表，不写入默认账号、示例事项或初始化业务数据。
 * 用户归属保存在 owner_id 列，正文独立加密，便于先做权限过滤再解密。
 */
async function init() {
  // 集中声明账号、会话、验证码、限流、事项、索引和个人条件七张表。
  const statements = [
    'CREATE TABLE IF NOT EXISTS users (id VARCHAR(36) PRIMARY KEY, username VARCHAR(40) NOT NULL UNIQUE, contact_hash VARCHAR(64) NOT NULL UNIQUE, contact TEXT NOT NULL, contact_verified INTEGER NOT NULL DEFAULT 0, password TEXT NOT NULL, created_at BIGINT)',
    ...accountTables.map((statement) => statement + (useMysql() ? ' ENGINE=InnoDB' : '')),
    `CREATE TABLE IF NOT EXISTS teacher_applications (user_id VARCHAR(36) PRIMARY KEY, teacher_status VARCHAR(16) NOT NULL, school_email_hash VARCHAR(64) UNIQUE, real_name_hash VARCHAR(64), profile LONGTEXT, submitted_at BIGINT, review_deadline BIGINT, reviewed_at BIGINT, reviewed_by VARCHAR(36), reject_reason LONGTEXT${useMysql() ? ', INDEX teacher_expiry (teacher_status,review_deadline), INDEX teacher_review_queue (submitted_at,user_id), INDEX teacher_real_name (real_name_hash)' : ''})`,
    'CREATE TABLE IF NOT EXISTS account_email_locks (contact_hash VARCHAR(64) PRIMARY KEY)',
    'CREATE TABLE IF NOT EXISTS schema_migrations (id VARCHAR(64) PRIMARY KEY)',
    `CREATE TABLE IF NOT EXISTS sessions (token VARCHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, expires BIGINT NOT NULL${useMysql() ? ', INDEX session_user (user_id), INDEX session_expiry (expires)' : ''})`,
    `CREATE TABLE IF NOT EXISTS admin_sessions (token VARCHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, expires BIGINT NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX admin_session_user (user_id), INDEX admin_session_expiry (expires)' : ''})`,
    'CREATE TABLE IF NOT EXISTS challenges (id VARCHAR(36) PRIMARY KEY, contact_hash VARCHAR(64) NOT NULL, purpose VARCHAR(20) NOT NULL, code_hash VARCHAR(64) NOT NULL, expires BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS rate_limits (id VARCHAR(64) PRIMARY KEY, count INTEGER NOT NULL, expires BIGINT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS user_workspaces (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, body LONGTEXT NOT NULL${useMysql() ? ', INDEX workspace_owner (owner_id)' : ''})`,
    'CREATE TABLE IF NOT EXISTS user_chunks (workspace_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS user_profiles (owner_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)',
    // 移动端后台导入任务只记录归属与进度，原始输入另行加密暂存。
    'CREATE TABLE IF NOT EXISTS import_jobs (id VARCHAR(64) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, state VARCHAR(16) NOT NULL, error TEXT NOT NULL, updated_at BIGINT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS voice_notes (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, title LONGTEXT NOT NULL, status VARCHAR(16) NOT NULL, error TEXT, transcript LONGTEXT, duration_ms BIGINT, mime VARCHAR(80) NOT NULL, size BIGINT NOT NULL, audio_path VARCHAR(80) NOT NULL, run_id VARCHAR(36), created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, applied_document_id VARCHAR(64)${useMysql() ? ', INDEX voice_note_workspace (workspace_id,owner_id,created_at)' : ''})`,
    // 站点配置与个人业务资料分开保存，配置正文使用相同的数据密钥加密。
    'CREATE TABLE IF NOT EXISTS site_settings (id VARCHAR(40) PRIMARY KEY, body LONGTEXT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS verification_reports (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, document_id VARCHAR(128) NOT NULL, body LONGTEXT NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX verification_scope (owner_id,workspace_id,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS materials (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, field_id VARCHAR(36) NOT NULL, body LONGTEXT NOT NULL, updated_at BIGINT NOT NULL, UNIQUE (owner_id,workspace_id,field_id)${useMysql() ? ', INDEX material_scope (owner_id,workspace_id,updated_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS classes (id VARCHAR(36) PRIMARY KEY, teacher_id VARCHAR(36) NOT NULL, name VARCHAR(120) NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX class_teacher (teacher_id,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS class_members (id VARCHAR(36) PRIMARY KEY, class_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, real_name LONGTEXT NOT NULL, student_number LONGTEXT, student_number_hash VARCHAR(64), joined_at BIGINT NOT NULL, UNIQUE (class_id,user_id), UNIQUE (class_id,student_number_hash)${useMysql() ? ', INDEX class_roster (class_id,role,joined_at), INDEX class_user (user_id,class_id)' : ''})`,
    // 新业务以比赛和队伍为单位；旧班级表仅供兼容迁移，不作为新接口的授权来源。
    `CREATE TABLE IF NOT EXISTS competitions (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, name VARCHAR(120) NOT NULL, description TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL${useMysql() ? ', INDEX competition_owner (owner_id,created_at)' : ''})`,
    'CREATE TABLE IF NOT EXISTS advised_competitions (scope_hash VARCHAR(64) PRIMARY KEY, competition_id VARCHAR(36) NOT NULL UNIQUE, owner_id VARCHAR(36) NOT NULL, dismissed INTEGER NOT NULL DEFAULT 0)',
    `CREATE TABLE IF NOT EXISTS competition_collaborators (competition_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, invited_by VARCHAR(36) NOT NULL, joined_at BIGINT NOT NULL, PRIMARY KEY (competition_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS teams (id VARCHAR(36) PRIMARY KEY, name VARCHAR(120) NOT NULL, created_by VARCHAR(36) NOT NULL, created_at BIGINT NOT NULL, dissolved_at BIGINT${useMysql() ? ', INDEX team_creator (created_by,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS team_members (id VARCHAR(36) PRIMARY KEY, team_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, real_name LONGTEXT NOT NULL, student_number LONGTEXT, student_number_hash VARCHAR(64), joined_at BIGINT NOT NULL, UNIQUE (team_id,user_id), UNIQUE (team_id,student_number_hash)${useMysql() ? ', INDEX team_roster (team_id,role,joined_at), INDEX team_user (user_id,team_id)' : ''})`,
    'CREATE TABLE IF NOT EXISTS team_workspaces (team_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL UNIQUE, linked_by VARCHAR(36) NOT NULL, linked_at BIGINT NOT NULL, PRIMARY KEY(team_id,workspace_id))',
    'CREATE TABLE IF NOT EXISTS dissolved_team_personal_workspaces (workspace_id VARCHAR(36) PRIMARY KEY)',
    `CREATE TABLE IF NOT EXISTS team_teachers (team_id VARCHAR(36) NOT NULL, teacher_user_id VARCHAR(36) NOT NULL, added_by VARCHAR(36) NOT NULL, added_at BIGINT NOT NULL, PRIMARY KEY(team_id,teacher_user_id)${useMysql() ? ', INDEX advised_teacher (teacher_user_id,added_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS competition_teams (id VARCHAR(36) PRIMARY KEY, competition_id VARCHAR(36) NOT NULL, team_id VARCHAR(36) NOT NULL, status VARCHAR(16) NOT NULL, joined_at BIGINT NOT NULL, UNIQUE (competition_id,team_id)${useMysql() ? ', INDEX competition_team_scope (competition_id,status,joined_at), INDEX team_competitions (team_id,competition_id)' : ''})`,
    `CREATE TABLE IF NOT EXISTS competition_notices (notice_id VARCHAR(36) PRIMARY KEY, competition_id VARCHAR(36) NOT NULL, title VARCHAR(200) NOT NULL, due_at BIGINT, require_pack INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL${useMysql() ? ', INDEX competition_notice_scope (competition_id,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS competition_notice_bodies (notice_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS competition_notice_templates (id VARCHAR(36) PRIMARY KEY, competition_id VARCHAR(36) NOT NULL, name VARCHAR(160) NOT NULL, body LONGTEXT NOT NULL, created_by VARCHAR(36) NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX competition_template_scope (competition_id,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS legacy_class_migrations (class_id VARCHAR(36) NOT NULL, student_user_id VARCHAR(36) NOT NULL, competition_id VARCHAR(36) NOT NULL, team_id VARCHAR(36) NOT NULL, migrated_at BIGINT NOT NULL, PRIMARY KEY (class_id,student_user_id))`,
    `CREATE TABLE IF NOT EXISTS legacy_class_competitions (class_id VARCHAR(36) PRIMARY KEY, competition_id VARCHAR(36) NOT NULL UNIQUE, migrated_at BIGINT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS team_notice_claims (notice_id VARCHAR(36) NOT NULL, team_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, claimed_by VARCHAR(36) NOT NULL, claimed_at BIGINT NOT NULL, PRIMARY KEY (notice_id,team_id), UNIQUE (workspace_id)${useMysql() ? ', INDEX team_notice_claim_time (team_id,claimed_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS team_notice_receipts (notice_id VARCHAR(36) NOT NULL, team_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, read_at BIGINT, confirmed_at BIGINT, PRIMARY KEY (notice_id,team_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS invitations (id VARCHAR(36) PRIMARY KEY, scope_type VARCHAR(16) NOT NULL, scope_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, code_hash VARCHAR(64) NOT NULL UNIQUE, created_by VARCHAR(36) NOT NULL, expires_at BIGINT NOT NULL, max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, created_at BIGINT NOT NULL${useMysql() ? ', INDEX invite_scope (scope_type,scope_id,expires_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS teacher_notices (id VARCHAR(36) PRIMARY KEY, class_id VARCHAR(36) NOT NULL, teacher_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, body LONGTEXT NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX teacher_notice_scope (class_id,teacher_id,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS notice_collaborators (notice_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, invited_by VARCHAR(36) NOT NULL, joined_at BIGINT NOT NULL, PRIMARY KEY (notice_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS notice_templates (id VARCHAR(36) PRIMARY KEY, class_id VARCHAR(36) NOT NULL, teacher_id VARCHAR(36) NOT NULL, name VARCHAR(160) NOT NULL, body LONGTEXT NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX template_scope (class_id,teacher_id,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS notice_claims (notice_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, claimed_at BIGINT NOT NULL, PRIMARY KEY (notice_id,user_id), UNIQUE (workspace_id)${useMysql() ? ', INDEX notice_claim_user (user_id,claimed_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS notice_receipts (notice_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, read_at BIGINT, confirmed_at BIGINT, PRIMARY KEY (notice_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS workspace_members (id VARCHAR(36) PRIMARY KEY, workspace_id VARCHAR(36) NOT NULL, owner_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, display_name TEXT NOT NULL, joined_at BIGINT NOT NULL, UNIQUE (workspace_id,user_id)${useMysql() ? ', INDEX workspace_member_scope (workspace_id,owner_id,user_id)' : ''})`,
    `CREATE TABLE IF NOT EXISTS packs (id VARCHAR(36) PRIMARY KEY, workspace_id VARCHAR(36) NOT NULL, owner_id VARCHAR(36) NOT NULL, status VARCHAR(16) NOT NULL, version INTEGER NOT NULL, body LONGTEXT NOT NULL, submitted_version INTEGER, submitted_at BIGINT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL${useMysql() ? ', INDEX pack_scope (workspace_id,owner_id,status)' : ''})`,
    `CREATE TABLE IF NOT EXISTS pack_versions (pack_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, owner_id VARCHAR(36) NOT NULL, version INTEGER NOT NULL, state VARCHAR(16) NOT NULL, body LONGTEXT NOT NULL, actor_id VARCHAR(36) NOT NULL, created_at BIGINT NOT NULL, PRIMARY KEY (pack_id,version)${useMysql() ? ', INDEX pack_version_scope (workspace_id,owner_id,state)' : ''})`,
    `CREATE TABLE IF NOT EXISTS pack_exports (id VARCHAR(36) PRIMARY KEY, pack_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, owner_id VARCHAR(36) NOT NULL, version INTEGER NOT NULL, storage_name VARCHAR(180) NOT NULL, created_by VARCHAR(36) NOT NULL, created_at BIGINT NOT NULL, UNIQUE (pack_id,version))`,
    `CREATE TABLE IF NOT EXISTS pack_annotations (id VARCHAR(36) PRIMARY KEY, pack_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, owner_id VARCHAR(36) NOT NULL, version INTEGER NOT NULL, author_id VARCHAR(36) NOT NULL, author_role VARCHAR(16) NOT NULL, body LONGTEXT NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX annotation_scope (pack_id,version,created_at)' : ''})`,
    `CREATE TABLE IF NOT EXISTS audit_events (id VARCHAR(36) PRIMARY KEY, actor_id VARCHAR(36) NOT NULL, scope_type VARCHAR(24) NOT NULL, scope_id VARCHAR(36) NOT NULL, action VARCHAR(40) NOT NULL, created_at BIGINT NOT NULL${useMysql() ? ', INDEX audit_scope (scope_type,scope_id,created_at)' : ''})`,
  ];
  // 依次建立缺失的表，已有表和已有业务数据保持原样。
  for (const sql of statements) await raw(sql);
  if (!useMysql()) {
    await raw('CREATE INDEX IF NOT EXISTS admin_session_user ON admin_sessions (user_id)');
    await raw('CREATE INDEX IF NOT EXISTS admin_session_expiry ON admin_sessions (expires)');
    await raw(
      'CREATE INDEX IF NOT EXISTS voice_note_workspace ON voice_notes (workspace_id,owner_id,created_at)',
    );
  }
  const columns = await raw(
    useMysql()
      ? "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='users'"
      : 'PRAGMA table_info(users)',
  );
  if (!columns.some((column) => column.name === 'created_at')) {
    try {
      await raw('ALTER TABLE users ADD COLUMN created_at BIGINT');
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
  }
  const missingDates = await raw('SELECT id FROM users WHERE created_at IS NULL');
  const migratedAt = Date.now();
  for (const account of missingDates) {
    const userId = String(account.id);
    const [audit] = await raw(
      'SELECT MIN(created_at) AS first_at FROM audit_events WHERE actor_id=?',
      [userId],
    );
    const [application] = await raw(
      'SELECT submitted_at FROM teacher_applications WHERE user_id=?',
      [userId],
    );
    const candidates = [Number(audit?.first_at), Number(application?.submitted_at)];
    for (const row of await raw('SELECT body FROM user_workspaces WHERE owner_id=?', [userId])) {
      try {
        candidates.push(Date.parse(decodeStored<Workspace>(row.body).createdAt));
      } catch {}
    }
    await raw('UPDATE users SET created_at=? WHERE id=? AND created_at IS NULL', [
      Math.min(migratedAt, ...candidates.filter((value) => value > 0 && Number.isFinite(value))),
      userId,
    ]);
  }
  await raw(`${useMysql() ? 'INSERT IGNORE' : 'INSERT OR IGNORE'} INTO team_workspaces (team_id,workspace_id,linked_by,linked_at)
    SELECT c.team_id,c.workspace_id,c.claimed_by,c.claimed_at FROM team_notice_claims c INNER JOIN user_workspaces w ON w.id=c.workspace_id`);
  if (useMysql()) {
    const [column] = await raw(
      "SELECT DATA_TYPE AS data_type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='workspace_members' AND COLUMN_NAME='display_name'",
    );
    if (column?.data_type === 'varchar')
      await raw('ALTER TABLE workspace_members MODIFY display_name TEXT NOT NULL');
  }
  await restorePersonalWorkspacesAfterDissolution(raw);
  const teacherMigration = 'teacher-certification-v1';
  const [teacherMigrated] = await raw('SELECT id FROM schema_migrations WHERE id=?', [
    teacherMigration,
  ]);
  if (!teacherMigrated) {
    const insert = useMysql() ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
    await raw(`${insert} INTO teacher_applications (user_id,teacher_status)
      SELECT u.id,'verified' FROM users u WHERE EXISTS (SELECT 1 FROM competitions c WHERE c.owner_id=u.id)
      OR EXISTS (SELECT 1 FROM competition_collaborators cc WHERE cc.user_id=u.id)`);
    await raw(`${insert} INTO schema_migrations (id) VALUES (?)`, [teacherMigration]);
  }
  await migrateTeacherRealNames();
  await migrateAccountSchema(raw, useMysql());
}

async function migrateTeacherRealNames() {
  const columns = await raw(
    useMysql()
      ? "SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='teacher_applications'"
      : 'PRAGMA table_info(teacher_applications)',
  );
  if (!columns.some((column) => column.name === 'real_name_hash')) {
    try {
      await raw('ALTER TABLE teacher_applications ADD COLUMN real_name_hash VARCHAR(64)');
    } catch (error) {
      if (!/duplicate column/i.test(String(error))) throw error;
    }
  }
  if (useMysql()) {
    const [index] = await raw(
      "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='teacher_applications' AND INDEX_NAME='teacher_real_name'",
    );
    if (!index) {
      try {
        await raw('CREATE INDEX teacher_real_name ON teacher_applications (real_name_hash)');
      } catch (error) {
        if (!/duplicate key name/i.test(String(error))) throw error;
      }
    }
  } else {
    await raw(
      'CREATE INDEX IF NOT EXISTS teacher_real_name ON teacher_applications (real_name_hash)',
    );
  }

  const applications = await raw(
    "SELECT user_id,profile FROM teacher_applications WHERE real_name_hash IS NULL AND profile IS NOT NULL AND profile<>''",
  );
  for (const row of applications) {
    let name: unknown;
    try {
      name = decodeStored<{ realName?: unknown } | null>(row.profile)?.realName;
    } catch (error) {
      if (!(error instanceof StoredDataError)) throw error;
      continue;
    }
    if (typeof name !== 'string' || !normalizeTeacherRealName(name)) continue;
    await raw(
      'UPDATE teacher_applications SET real_name_hash=? WHERE user_id=? AND real_name_hash IS NULL AND profile=?',
      [teacherRealNameHash(name), String(row.user_id), String(row.profile)],
    );
  }
}
/**
 * 复用建表 Promise，防止并发首请求重复初始化。初始化失败后清除缓存，允许后续请求重试。
 */
export async function query(sql: string, values: (string | number | null)[] = []) {
  // 首个请求创建建表 Promise，其他并发请求等待同一个初始化结果。
  if (globals.zhiqiReady?.version !== schemaVersion) {
    const promise = init().catch((error) => {
      if (globals.zhiqiReady?.promise === promise) globals.zhiqiReady = undefined;
      throw error;
    });
    globals.zhiqiReady = { version: schemaVersion, promise };
  }
  // 表结构准备完成后才执行本次查询。
  await globals.zhiqiReady.promise;
  if (!useMysql() && !sqliteTransaction.getStore()?.active) await pending;
  // 将 SQL 和参数原样交给当前数据库适配层。
  return raw(sql, values);
}
// 开发环境的 SQLite 使用同步连接，需要在异步回调之间串行安排事务。
let pending = Promise.resolve();
const sqliteTransaction = new AsyncLocalStorage<{ active: boolean }>();
/**
 * 让回调中的查询处于同一事务内，异常时整体回滚。
 * MySQL 用独立连接与行锁；SQLite 把异步事务串行化，避免互相提交对方的写入。
 */
export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  if (connection.getStore() || sqliteTransaction.getStore()?.active) return fn();
  // 先完成连接与建表初始化，再开始事务。
  await query('SELECT 1');
  if (useMysql()) {
    // 事务中的所有查询复用同一连接，确保行锁和提交范围一致。
    const conn = await pool().getConnection();
    try {
      // 开始当前连接的独立事务。
      await conn.beginTransaction();
      // 运行回调，并让其异步子查询都复用当前事务连接。
      const result = await connection.run(conn, fn);
      // 回调全部成功后一次提交。
      await conn.commit();
      return result;
    } catch (e) {
      // 任一步骤失败都撤销当前事务已经进行的写入。
      await conn.rollback();
      throw e;
    } finally {
      // 无论成功失败都把连接归还池，防止耗尽连接。
      conn.release();
    }
  }
  // 保存上一个 SQLite 事务的结束信号。
  const previous = pending;
  // 保留本次事务结束后通知下一位等待者的函数。
  let release!: () => void;
  // 为下一次事务建立等待信号，当前事务结束时才放行。
  pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  // 等前一个本地事务结束，避免不同异步请求互相提交写入。
  await previous;
  // 立即取得 SQLite 写事务，后续读写在同一提交范围内完成。
  const context = { active: true };
  try {
    local().exec('BEGIN IMMEDIATE');
    // 等待事务回调完成，包含其所有异步步骤。
    const result = await sqliteTransaction.run(context, fn);
    // 本地事务成功后提交写入。
    local().exec('COMMIT');
    return result;
  } catch (e) {
    // 本地事务失败后撤销写入。
    if (local().isTransaction) local().exec('ROLLBACK');
    throw e;
  } finally {
    context.active = false;
    // 释放事务队列，让下一个等待中的操作继续。
    release();
  }
}
// 数据库正文先通过完整性校验并解密，再按 JSON 解析为业务对象。
const decode = decodeStored;

export function decodeWorkspace(value: unknown): Workspace {
  const workspace = decode<Workspace>(value);
  if (!workspace || typeof workspace.id !== 'string' || typeof workspace.title !== 'string')
    throw new StoredDataError('已保存的事项格式无效');
  const updatedAt = workspace.updatedAt || workspace.createdAt || new Date(0).toISOString();
  return {
    ...workspace,
    createdAt: workspace.createdAt || updatedAt,
    updatedAt,
    category: workspace.category || '校园事项',
    documents: workspace.documents ?? [],
    tasks: workspace.tasks ?? [],
    messages: workspace.messages ?? [],
    fields: workspace.fields ?? [],
    extractionMode: workspace.extractionMode ?? 'rules',
  };
}
/**
 * 读取当前会话用户的个人条件；没有记录时返回 null，不能回退到其他账号或公共资料。
 */
export async function getProfile(): Promise<PersonalProfile | null> {
  // 个人条件只按当前会话用户查询，不接收前端传入的其他用户 ID。
  const [row] = await query('SELECT body FROM user_profiles WHERE owner_id=?', [ownerId()]);
  // 有记录才解密，没有资料时返回空值让页面提示填写。
  return row ? decode<PersonalProfile>(row.body) : null;
}
/**
 * 以当前用户 ID 为唯一键保存加密资料。调用者只传业务字段，不能传入自选的 owner_id。
 */
export async function saveProfile(profile: PersonalProfile) {
  // 归属只取会话上下文，客户端不能指定别人的用户 ID；个人条件与通知采用相同加密方式。
  const sql = useMysql()
    ? 'INSERT INTO user_profiles (owner_id,body) VALUES (?,?) ON DUPLICATE KEY UPDATE body=VALUES(body)'
    : 'INSERT INTO user_profiles (owner_id,body) VALUES (?,?) ON CONFLICT(owner_id) DO UPDATE SET body=excluded.body';
  // 先把个人条件序列化并加密，再以当前账号归属写入数据库。
  await query(sql, [ownerId(), seal(JSON.stringify(profile))]);
  // 返回刚保存的业务对象，供页面同步显示。
  return profile;
}
export async function listWorkspaces(): Promise<Workspace[]> {
  // 先筛选当前用户事项，再解密并按最近更新时间降序排列。
  return (await query('SELECT body FROM user_workspaces WHERE owner_id=?', [ownerId()]))
    .map((row) => decodeWorkspace(row.body))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function linkTeamWorkspace(teamId: string, workspaceId: string, linkedBy: string) {
  await query(
    `${useMysql() ? 'INSERT IGNORE' : 'INSERT OR IGNORE'} INTO team_workspaces (team_id,workspace_id,linked_by,linked_at) VALUES (?,?,?,?)`,
    [teamId, workspaceId, linkedBy, Date.now()],
  );
}

async function defaultTeamFor(ownerId: string) {
  const [team] = await query(
    "SELECT tm.team_id AS id FROM team_members tm INNER JOIN teams t ON t.id=tm.team_id WHERE tm.user_id=? AND tm.role='leader' AND t.dissolved_at IS NULL AND NOT EXISTS(SELECT 1 FROM teacher_created_teams tt WHERE tt.team_id=t.id) ORDER BY t.created_at,t.id LIMIT 1",
    [ownerId],
  );
  return team ? String(team.id) : null;
}

export async function linkUnassignedWorkspaces(ownerId: string) {
  const teamId = await defaultTeamFor(ownerId);
  if (!teamId) return;
  await query(
    `${useMysql() ? 'INSERT IGNORE' : 'INSERT OR IGNORE'} INTO team_workspaces (team_id,workspace_id,linked_by,linked_at)
    SELECT ?,w.id,?,? FROM user_workspaces w
    WHERE w.owner_id=? AND NOT EXISTS (SELECT 1 FROM team_workspaces tw WHERE tw.workspace_id=w.id)
      AND NOT EXISTS (SELECT 1 FROM team_notice_claims nc WHERE nc.workspace_id=w.id)
      AND NOT EXISTS (SELECT 1 FROM dissolved_team_personal_workspaces p WHERE p.workspace_id=w.id)`,
    [teamId, ownerId, Date.now(), ownerId],
  );
}

export async function refreshTeamWorkspaceMembers(
  workspaceId: string,
  teamId: string,
  ownerId: string,
  active: boolean,
) {
  const roster = active
    ? await query('SELECT user_id,role,real_name,joined_at FROM team_members WHERE team_id=?', [
        teamId,
      ])
    : [];
  const existing = await query(
    'SELECT id,user_id,role,display_name FROM workspace_members WHERE workspace_id=?',
    [workspaceId],
  );
  const expected = new Map(roster.map((row) => [String(row.user_id), row]));
  for (const row of existing) {
    const memberId = String(row.user_id);
    if (!expected.has(memberId))
      await query('DELETE FROM workspace_members WHERE id=?', [String(row.id)]);
  }
  for (const row of roster) {
    const userId = String(row.user_id);
    const role = String(row.role);
    const previous = existing.find((item) => item.user_id === userId);
    if (!previous) {
      await query(
        `${useMysql() ? 'INSERT IGNORE' : 'INSERT OR IGNORE'} INTO workspace_members (id,workspace_id,owner_id,user_id,role,display_name,joined_at) VALUES (?,?,?,?,?,?,?)`,
        [
          randomUUID(),
          workspaceId,
          ownerId,
          userId,
          role,
          String(row.real_name),
          Number(row.joined_at),
        ],
      );
    } else if (previous.role !== role || previous.display_name !== row.real_name) {
      await query('UPDATE workspace_members SET role=?,display_name=? WHERE id=?', [
        role,
        String(row.real_name),
        String(previous.id),
      ]);
    }
  }
}

export async function teamWorkspaceScope(workspaceId: string, userId: string) {
  const [scope] = await query(
    `SELECT links.team_id,t.name AS team_name,c.notice_id,n.competition_id,m.role,w.owner_id,
      CASE WHEN t.dissolved_at IS NULL AND (c.notice_id IS NULL OR entry.status='active') THEN 1 ELSE 0 END AS active
     FROM (SELECT team_id,workspace_id FROM team_workspaces WHERE workspace_id=?
       UNION SELECT team_id,workspace_id FROM team_notice_claims WHERE workspace_id=?) links
     INNER JOIN user_workspaces w ON w.id=links.workspace_id
     LEFT JOIN team_notice_claims c ON c.workspace_id=links.workspace_id AND c.team_id=links.team_id
     LEFT JOIN competition_notices n ON n.notice_id=c.notice_id
     INNER JOIN teams t ON t.id=links.team_id
     LEFT JOIN competition_teams entry ON entry.competition_id=n.competition_id AND entry.team_id=links.team_id
     LEFT JOIN team_members m ON m.team_id=links.team_id AND m.user_id=?`,
    [workspaceId, workspaceId, userId],
  );
  return scope;
}

export function canUseWorkspaceOwnerOperations(
  scope: Awaited<ReturnType<typeof teamWorkspaceScope>> | undefined,
  userId: string,
) {
  return (
    !scope || (scope.owner_id === userId && Number(scope.active) === 1 && scope.role === 'leader')
  );
}

async function restorePersonalWorkspacesAfterDissolution(execute: typeof raw, teamId?: string) {
  const scope =
    teamId === undefined ? 't.dissolved_at IS NOT NULL' : 't.dissolved_at IS NOT NULL AND t.id=?';
  const values = teamId === undefined ? [] : [teamId];
  const ordinaryWorkspaces = `SELECT link.workspace_id FROM team_workspaces link
    INNER JOIN teams t ON t.id=link.team_id WHERE ${scope}
    AND NOT EXISTS (SELECT 1 FROM teacher_created_teams tt WHERE tt.team_id=t.id)
    AND NOT EXISTS (SELECT 1 FROM team_notice_claims c WHERE c.workspace_id=link.workspace_id)`;
  await execute(
    `${useMysql() ? 'INSERT IGNORE' : 'INSERT OR IGNORE'}
    INTO dissolved_team_personal_workspaces (workspace_id) ${ordinaryWorkspaces}`,
    values,
  );
  await execute(
    `DELETE FROM workspace_members WHERE workspace_id IN (${ordinaryWorkspaces})`,
    values,
  );
  await execute(`DELETE FROM team_workspaces WHERE workspace_id IN
    (SELECT workspace_id FROM dissolved_team_personal_workspaces)`);
}

export async function unlinkDissolvedTeamWorkspaces(teamId: string) {
  await restorePersonalWorkspacesAfterDissolution(query, teamId);
}

export async function refreshWorkspaceRostersForTeam(teamId: string) {
  const links = await query(
    'SELECT workspace_id FROM team_workspaces WHERE team_id=? UNION SELECT workspace_id FROM team_notice_claims WHERE team_id=?',
    [teamId, teamId],
  );
  for (const link of links) {
    const id = String(link.workspace_id);
    const scope = await teamWorkspaceScope(id, '');
    if (scope)
      await refreshTeamWorkspaceMembers(
        id,
        teamId,
        String(scope.owner_id),
        Number(scope.active) === 1,
      );
  }
}
/**
 * 同时按事项 ID 和当前用户 ID 查找。需要修改时由调用方开启事务并请求行锁。
 * 未授权和不存在使用同一种错误，避免通过接口枚举他人的事项。
 */
export async function getWorkspace(id: string, lock = false): Promise<Workspace> {
  // 使用下方 SQL 的归属条件读取记录，参数通过绑定传入。
  const [row] = await query(
    `SELECT body FROM user_workspaces WHERE id=? AND owner_id=?${lock && useMysql() ? ' FOR UPDATE' : ''}`,
    [id, ownerId()],
  );
  // 无记录与无权限使用同一提示，避免泄露其他账号的事项存在情况。
  if (!row) throw new Error('事项不存在或已删除');
  // 通过归属检查后才解密事项正文。
  return decodeWorkspace(row.body);
}
export async function saveWorkspace(workspace: Workspace, teamId?: string | null) {
  // 每次写入都更新服务器时间，列表据此排序。
  workspace.updatedAt = new Date().toISOString();
  // 创建事项时绑定当前用户，并把正文加密后存储。
  await query('INSERT INTO user_workspaces (id,owner_id,body) VALUES (?,?,?)', [
    workspace.id,
    ownerId(),
    seal(JSON.stringify(workspace)),
  ]);
  const target = teamId === undefined ? await defaultTeamFor(ownerId()) : teamId;
  if (target) {
    await linkTeamWorkspace(target, workspace.id, ownerId());
    await refreshTeamWorkspaceMembers(workspace.id, target, ownerId(), true);
  }
  // 把本次保存后的事项返回给调用方。
  return workspace;
}
/**
 * 在事务内锁定事项、执行修改并更新时间。回调失败时，正文与同事务内的索引写入一起撤销。
 */
export async function mutateWorkspace(
  id: string,
  fn: (workspace: Workspace) => void | Promise<void>,
) {
  return transaction(async () => {
    // 在当前事务内检查归属并锁定事项，防止并发覆盖修改。
    const workspace = await getWorkspace(id, true);
    // 只允许回调修改已经通过归属校验的事项对象。
    await fn(workspace);
    // 每次写入都更新服务器时间，列表据此排序。
    workspace.updatedAt = new Date().toISOString();
    // 更新语句再次限定用户归属，正文和关联事务写入一起提交。
    await query('UPDATE user_workspaces SET body=? WHERE id=? AND owner_id=?', [
      seal(JSON.stringify(workspace)),
      id,
      ownerId(),
    ]);
    // 把本次保存后的事项返回给调用方。
    return workspace;
  });
}
/**
 * 先验证事项归属，再替换加密索引。上传和重新整理应在外层事务中调用，保持正文与索引一致。
 */
export async function insertChunks(id: string, chunks: Chunk[]) {
  // 先确认当前用户有权访问这个事项，再处理它的检索索引。
  await getWorkspace(id);
  // 删除该事项原有索引，后续按同一事项重新写入或完成整体删除。
  await query('DELETE FROM user_chunks WHERE workspace_id=?', [id]);
  // 索引包含通知正文片段，写入前同样执行加密。
  await query('INSERT INTO user_chunks (workspace_id,body) VALUES (?,?)', [
    id,
    seal(JSON.stringify(chunks)),
  ]);
}
/**
 * 查询中再次 JOIN 所属用户，即使发生并发删除，也不会仅凭事项 ID 返回索引。
 */
export async function getChunks(id: string): Promise<Chunk[]> {
  // 先确认当前用户有权访问这个事项，再处理它的检索索引。
  await getWorkspace(id);
  // 检索索引本身也带用户条件，不能只依赖上一步的事项权限检查。
  // 使用下方 SQL 的归属条件读取记录，参数通过绑定传入。
  const [row] = await query(
    'SELECT user_chunks.body FROM user_chunks INNER JOIN user_workspaces ON user_chunks.workspace_id=user_workspaces.id WHERE user_chunks.workspace_id=? AND user_workspaces.owner_id=?',
    [id, ownerId()],
  );
  // 只有匹配当前用户的索引才会解密，没有索引时返回空数组。
  return row ? decode<Chunk[]>(row.body) : [];
}
/**
 * 在同一事务内删除当前用户的事项及索引。原始文件由接口层在事务成功后清理。
 */
export async function deleteWorkspace(id: string, authorize?: () => Promise<void>) {
  const { jobs, recordings } = await transaction(async () => {
    // 删除前在事务内再次检查所有权并锁定事项。
    await getWorkspace(id, true);
    await authorize?.();
    // 先取本事项后台任务编号，事务提交后清理加密暂存，不留下失败任务原文。
    const pending = await query('SELECT id FROM import_jobs WHERE workspace_id=? AND owner_id=?', [
      id,
      ownerId(),
    ]);
    await query('DELETE FROM import_jobs WHERE workspace_id=? AND owner_id=?', [id, ownerId()]);
    const recordings = await query(
      'SELECT audio_path FROM voice_notes WHERE workspace_id=? AND owner_id=?',
      [id, ownerId()],
    );
    await query(
      'DELETE FROM voice_note_authors WHERE note_id IN (SELECT id FROM voice_notes WHERE workspace_id=? AND owner_id=?)',
      [id, ownerId()],
    );
    await query('DELETE FROM voice_notes WHERE workspace_id=? AND owner_id=?', [id, ownerId()]);
    // 删除该事项原有索引，后续按同一事项重新写入或完成整体删除。
    await query('DELETE FROM user_chunks WHERE workspace_id=?', [id]);
    // 只删除当前用户拥有的事项，其他账号的数据不受影响。
    await query('DELETE FROM user_workspaces WHERE id=? AND owner_id=?', [id, ownerId()]);
    await query('DELETE FROM team_workspaces WHERE workspace_id=?', [id]);
    await query('DELETE FROM dissolved_team_personal_workspaces WHERE workspace_id=?', [id]);
    return { jobs: pending, recordings };
  });
  await Promise.all([
    ...jobs.map((job) =>
      unlink(path.join(dataDir, 'imports', path.basename(String(job.id)))).catch(() => undefined),
    ),
    ...recordings.map(({ audio_path }) =>
      unlink(path.join(dataDir, 'uploads', path.basename(String(audio_path)))).catch(
        () => undefined,
      ),
    ),
  ]);
}

/**
 * 释放连接池和 SQLite 句柄，主要用于测试、维护命令和进程退出，不在每个请求后调用。
 */
export async function closeStore() {
  if (globals.zhiqiPool) {
    // 等待连接池关闭，避免维护命令退出后仍保留数据库连接。
    await globals.zhiqiPool.end();
    // 清空连接池缓存，后续需要时可以重新创建。
    globals.zhiqiPool = undefined;
  }
  if (globals.zhiqiLocal) {
    // 释放本地数据库文件句柄。
    globals.zhiqiLocal.close();
    // 清空本地连接缓存，避免复用已经关闭的句柄。
    globals.zhiqiLocal = undefined;
  }
  // 清除初始化标记，下次查询可以重新检查表结构。
  globals.zhiqiReady = undefined;
}
