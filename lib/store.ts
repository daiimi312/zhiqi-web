import { unlink } from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import path from 'node:path';
import { dataDir, seal, unseal } from './crypto.ts';
import type { Workspace, Chunk, PersonalProfile } from './types.ts';
export { dataDir };
// 开发热更新时保留连接池、SQLite 句柄和建表状态，避免重复建立连接。
const globals = globalThis as unknown as {
  zhiqiPool?: Pool;
  zhiqiLocal?: DatabaseSync;
  zhiqiReady?: Promise<void>;
};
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
// 配置数据库连接地址时使用 MySQL，否则只允许开发环境使用 SQLite。
const useMysql = () => Boolean(process.env.DATABASE_URL);
function pool() {
  // 首次查询才创建连接池，后续请求复用同一连接池，最多保留十个连接。
  return (globals.zhiqiPool ??= mysql.createPool({
    uri: process.env.DATABASE_URL!,
    connectionLimit: 10,
    ...(process.env.MYSQL_SSL_CA
      ? { ssl: { ca: process.env.MYSQL_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true } }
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
    'CREATE TABLE IF NOT EXISTS users (id VARCHAR(36) PRIMARY KEY, username VARCHAR(40) NOT NULL UNIQUE, contact_hash VARCHAR(64) NOT NULL UNIQUE, contact TEXT NOT NULL, contact_verified INTEGER NOT NULL DEFAULT 0, password TEXT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS sessions (token VARCHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, expires BIGINT NOT NULL${useMysql() ? ', INDEX session_user (user_id), INDEX session_expiry (expires)' : ''})`,
    'CREATE TABLE IF NOT EXISTS challenges (id VARCHAR(36) PRIMARY KEY, contact_hash VARCHAR(64) NOT NULL, purpose VARCHAR(20) NOT NULL, code_hash VARCHAR(64) NOT NULL, expires BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS rate_limits (id VARCHAR(64) PRIMARY KEY, count INTEGER NOT NULL, expires BIGINT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS user_workspaces (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, body LONGTEXT NOT NULL${useMysql() ? ', INDEX workspace_owner (owner_id)' : ''})`,
    'CREATE TABLE IF NOT EXISTS user_chunks (workspace_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS user_profiles (owner_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)',
    // 移动端后台导入任务只记录归属与进度，原始输入另行加密暂存。
    'CREATE TABLE IF NOT EXISTS import_jobs (id VARCHAR(64) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, workspace_id VARCHAR(36) NOT NULL, state VARCHAR(16) NOT NULL, error TEXT NOT NULL, updated_at BIGINT NOT NULL)',
    // 站点配置与个人业务资料分开保存，配置正文使用相同的数据密钥加密。
    'CREATE TABLE IF NOT EXISTS site_settings (id VARCHAR(40) PRIMARY KEY, body LONGTEXT NOT NULL)',
  ];
  // 依次建立缺失的表，已有表和已有业务数据保持原样。
  for (const sql of statements) await raw(sql);
}
/**
 * 复用建表 Promise，防止并发首请求重复初始化。初始化失败后清除缓存，允许后续请求重试。
 */
export async function query(sql: string, values: (string | number | null)[] = []) {
  // 首个请求创建建表 Promise，其他并发请求等待同一个初始化结果。
  globals.zhiqiReady ??= init().catch((e) => {
    // 清除初始化标记，下次查询可以重新检查表结构。
    globals.zhiqiReady = undefined;
    throw e;
  });
  // 表结构准备完成后才执行本次查询。
  await globals.zhiqiReady;
  // 将 SQL 和参数原样交给当前数据库适配层。
  return raw(sql, values);
}
// 开发环境的 SQLite 使用同步连接，需要在异步回调之间串行安排事务。
let pending = Promise.resolve();
/**
 * 让回调中的查询处于同一事务内，异常时整体回滚。
 * MySQL 用独立连接与行锁；SQLite 把异步事务串行化，避免互相提交对方的写入。
 */
export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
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
  local().exec('BEGIN IMMEDIATE');
  try {
    // 等待事务回调完成，包含其所有异步步骤。
    const result = await fn();
    // 本地事务成功后提交写入。
    local().exec('COMMIT');
    return result;
  } catch (e) {
    // 本地事务失败后撤销写入。
    local().exec('ROLLBACK');
    throw e;
  } finally {
    // 释放事务队列，让下一个等待中的操作继续。
    release();
  }
}
// 数据库正文先通过完整性校验并解密，再按 JSON 解析为业务对象。
const decode = <T>(value: unknown): T => JSON.parse(unseal(String(value)).toString());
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
    .map((row) => decode<Workspace>(row.body))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
  return decode<Workspace>(row.body);
}
export async function saveWorkspace(workspace: Workspace) {
  // 每次写入都更新服务器时间，列表据此排序。
  workspace.updatedAt = new Date().toISOString();
  // 创建事项时绑定当前用户，并把正文加密后存储。
  await query('INSERT INTO user_workspaces (id,owner_id,body) VALUES (?,?,?)', [
    workspace.id,
    ownerId(),
    seal(JSON.stringify(workspace)),
  ]);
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
export async function deleteWorkspace(id: string) {
  const jobs = await transaction(async () => {
    // 删除前在事务内再次检查所有权并锁定事项。
    await getWorkspace(id, true);
    // 先取本事项后台任务编号，事务提交后清理加密暂存，不留下失败任务原文。
    const pending = await query('SELECT id FROM import_jobs WHERE workspace_id=? AND owner_id=?', [
      id,
      ownerId(),
    ]);
    await query('DELETE FROM import_jobs WHERE workspace_id=? AND owner_id=?', [id, ownerId()]);
    // 删除该事项原有索引，后续按同一事项重新写入或完成整体删除。
    await query('DELETE FROM user_chunks WHERE workspace_id=?', [id]);
    // 只删除当前用户拥有的事项，其他账号的数据不受影响。
    await query('DELETE FROM user_workspaces WHERE id=? AND owner_id=?', [id, ownerId()]);
    return pending;
  });
  await Promise.all(
    jobs.map((job) =>
      unlink(path.join(dataDir, 'imports', path.basename(String(job.id)))).catch(() => undefined),
    ),
  );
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
