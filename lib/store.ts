import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import path from 'node:path';
import { dataDir, seal, unseal } from './crypto.ts';
import type { Workspace, Chunk, PersonalProfile } from './types.ts';
export { dataDir };
const globals = globalThis as unknown as { zhiqiPool?: Pool; zhiqiLocal?: DatabaseSync; zhiqiReady?: Promise<void> };
const connection = new AsyncLocalStorage<PoolConnection>();
const owner = new AsyncLocalStorage<string>();
// 用户归属随异步请求传递；未设置归属时拒绝访问，不能退回公共工作空间。
export const withOwner = <T>(id: string, fn: () => T) => owner.run(id, fn);
function ownerId() { const id = owner.getStore(); if (!id) throw new Error('请先登录'); return id; }
const useMysql = () => Boolean(process.env.DATABASE_URL);
function pool() { return globals.zhiqiPool ??= mysql.createPool({ uri: process.env.DATABASE_URL!, connectionLimit: 10, ...(process.env.MYSQL_SSL_CA ? { ssl: { ca: process.env.MYSQL_SSL_CA.replace(/\\n/g, '\n'), rejectUnauthorized: true } } : {}) }); }
function local() {
  if (process.env.NODE_ENV === 'production') throw new Error('生产环境请配置 MySQL DATABASE_URL');
  if (!globals.zhiqiLocal) { globals.zhiqiLocal = new DatabaseSync(path.join(dataDir, 'accounts.sqlite')); globals.zhiqiLocal.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000'); }
  return globals.zhiqiLocal;
}
async function raw(sql: string, values: (string | number | null)[] = []): Promise<Record<string, unknown>[]> {
  if (useMysql()) { const [rows] = await (connection.getStore() || pool()).execute<RowDataPacket[]>(sql, values); return Array.isArray(rows) ? rows : []; }
  const stmt = local().prepare(sql);
  if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return stmt.all(...values) as Record<string, unknown>[];
  stmt.run(...values); return [];
}
async function init() {
  const statements = [
    'CREATE TABLE IF NOT EXISTS users (id VARCHAR(36) PRIMARY KEY, username VARCHAR(40) NOT NULL UNIQUE, contact_hash VARCHAR(64) NOT NULL UNIQUE, contact TEXT NOT NULL, contact_verified INTEGER NOT NULL DEFAULT 0, password TEXT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS sessions (token VARCHAR(64) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, expires BIGINT NOT NULL${useMysql() ? ', INDEX session_user (user_id), INDEX session_expiry (expires)' : ''})`,
    'CREATE TABLE IF NOT EXISTS challenges (id VARCHAR(36) PRIMARY KEY, contact_hash VARCHAR(64) NOT NULL, purpose VARCHAR(20) NOT NULL, code_hash VARCHAR(64) NOT NULL, expires BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS rate_limits (id VARCHAR(64) PRIMARY KEY, count INTEGER NOT NULL, expires BIGINT NOT NULL)',
    `CREATE TABLE IF NOT EXISTS user_workspaces (id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL, body LONGTEXT NOT NULL${useMysql() ? ', INDEX workspace_owner (owner_id)' : ''})`,
    'CREATE TABLE IF NOT EXISTS user_chunks (workspace_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS user_profiles (owner_id VARCHAR(36) PRIMARY KEY, body LONGTEXT NOT NULL)',
  ];
  for (const sql of statements) await raw(sql);
}
export async function query(sql: string, values: (string | number | null)[] = []) {
  globals.zhiqiReady ??= init().catch(e => { globals.zhiqiReady = undefined; throw e; });
  await globals.zhiqiReady;
  return raw(sql, values);
}
// SQLite operations are synchronous; serialize async transactions for the development adapter.
let pending = Promise.resolve();
export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  await query('SELECT 1');
  if (useMysql()) {
    // 事务中的所有查询复用同一连接，确保行锁和提交范围一致。
    const conn = await pool().getConnection();
    try { await conn.beginTransaction(); const result = await connection.run(conn, fn); await conn.commit(); return result; }
    catch(e) { await conn.rollback(); throw e; } finally { conn.release(); }
  }
  const previous = pending; let release!: () => void;
  pending = new Promise<void>(resolve => { release = resolve; }); await previous;
  local().exec('BEGIN IMMEDIATE');
  try { const result = await fn(); local().exec('COMMIT'); return result; }
  catch(e) { local().exec('ROLLBACK'); throw e; } finally { release(); }
}
const decode = <T>(value: unknown): T => JSON.parse(unseal(String(value)).toString());
export async function getProfile(): Promise<PersonalProfile | null> {
  const [row] = await query('SELECT body FROM user_profiles WHERE owner_id=?', [ownerId()]);
  return row ? decode<PersonalProfile>(row.body) : null;
}
export async function saveProfile(profile: PersonalProfile) {
  // 归属只取会话上下文，客户端不能指定别人的用户 ID；个人条件与通知采用相同加密方式。
  const sql = useMysql() ? 'INSERT INTO user_profiles (owner_id,body) VALUES (?,?) ON DUPLICATE KEY UPDATE body=VALUES(body)' : 'INSERT INTO user_profiles (owner_id,body) VALUES (?,?) ON CONFLICT(owner_id) DO UPDATE SET body=excluded.body';
  await query(sql, [ownerId(), seal(JSON.stringify(profile))]);
  return profile;
}
export async function listWorkspaces(): Promise<Workspace[]> {
  return (await query('SELECT body FROM user_workspaces WHERE owner_id=?', [ownerId()])).map(row => decode<Workspace>(row.body)).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
}
export async function getWorkspace(id: string, lock = false): Promise<Workspace> {
  const [row] = await query(`SELECT body FROM user_workspaces WHERE id=? AND owner_id=?${lock && useMysql() ? ' FOR UPDATE' : ''}`, [id, ownerId()]);
  if (!row) throw new Error('事项不存在或已删除'); return decode<Workspace>(row.body);
}
export async function saveWorkspace(workspace: Workspace) {
  workspace.updatedAt = new Date().toISOString();
  await query('INSERT INTO user_workspaces (id,owner_id,body) VALUES (?,?,?)', [workspace.id, ownerId(), seal(JSON.stringify(workspace))]);
  return workspace;
}
export async function mutateWorkspace(id: string, fn: (workspace: Workspace) => void | Promise<void>) {
  return transaction(async () => {
    const workspace = await getWorkspace(id, true); await fn(workspace); workspace.updatedAt = new Date().toISOString();
    await query('UPDATE user_workspaces SET body=? WHERE id=? AND owner_id=?', [seal(JSON.stringify(workspace)), id, ownerId()]); return workspace;
  });
}
export async function insertChunks(id: string, chunks: Chunk[]) {
  await getWorkspace(id);
  await query('DELETE FROM user_chunks WHERE workspace_id=?', [id]);
  await query('INSERT INTO user_chunks (workspace_id,body) VALUES (?,?)', [id, seal(JSON.stringify(chunks))]);
}
export async function getChunks(id: string): Promise<Chunk[]> {
  await getWorkspace(id);
  // 检索索引本身也带用户条件，不能只依赖上一步的事项权限检查。
  const [row] = await query('SELECT user_chunks.body FROM user_chunks INNER JOIN user_workspaces ON user_chunks.workspace_id=user_workspaces.id WHERE user_chunks.workspace_id=? AND user_workspaces.owner_id=?', [id, ownerId()]);
  return row ? decode<Chunk[]>(row.body) : [];
}
export async function deleteWorkspace(id: string) {
  await transaction(async () => { await getWorkspace(id, true); await query('DELETE FROM user_chunks WHERE workspace_id=?', [id]); await query('DELETE FROM user_workspaces WHERE id=? AND owner_id=?', [id, ownerId()]); });
}

export async function closeStore() {
  if (globals.zhiqiPool) { await globals.zhiqiPool.end(); globals.zhiqiPool = undefined; }
  if (globals.zhiqiLocal) { globals.zhiqiLocal.close(); globals.zhiqiLocal = undefined; }
  globals.zhiqiReady = undefined;
}
