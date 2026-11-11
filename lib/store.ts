import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Workspace, Chunk } from './types';

export const dataDir = path.resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || '.data');
mkdirSync(path.join(dataDir, 'uploads'), { recursive: true, mode: 0o700 });
const globalDb = globalThis as unknown as { zhiqiDb?: DatabaseSync };
export const db = globalDb.zhiqiDb ??= new DatabaseSync(path.join(dataDir, 'zhiqi.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chunks (workspace_id TEXT NOT NULL, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS chunks_workspace ON chunks(workspace_id);`);

export function listWorkspaces(): Workspace[] {
  return (db.prepare('SELECT body FROM workspaces').all() as { body: string }[])
    .map(row => JSON.parse(row.body) as Workspace).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
export function getWorkspace(id: string): Workspace {
  const row = db.prepare('SELECT body FROM workspaces WHERE id=?').get(id) as { body: string } | undefined;
  if (!row) throw new Error('事项不存在或已删除');
  return JSON.parse(row.body);
}
export function saveWorkspace(workspace: Workspace) {
  workspace.updatedAt = new Date().toISOString();
  db.prepare('INSERT OR REPLACE INTO workspaces (id,body) VALUES (?,?)').run(workspace.id, JSON.stringify(workspace));
  return workspace;
}
export function mutateWorkspace(id: string, fn: (workspace: Workspace) => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const workspace = getWorkspace(id);
    fn(workspace);
    saveWorkspace(workspace);
    db.exec('COMMIT');
    return workspace;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
export function insertChunks(id: string, chunks: Chunk[]) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const stmt = db.prepare('INSERT INTO chunks (workspace_id,body) VALUES (?,?)');
    for (const chunk of chunks) stmt.run(id, JSON.stringify(chunk));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function getChunks(id: string): Chunk[] {
  return (db.prepare('SELECT body FROM chunks WHERE workspace_id=?').all(id) as { body: string }[]).map(row => JSON.parse(row.body));
}
export function deleteWorkspace(id: string) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM chunks WHERE workspace_id=?').run(id);
    db.prepare('DELETE FROM workspaces WHERE id=?').run(id);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
