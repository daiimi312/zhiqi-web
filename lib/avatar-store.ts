import { constants } from 'node:fs';
import { mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { accountChange, notFound } from './account-identity.ts';
import { dataDir, query } from './store.ts';

export const avatarId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const folder = path.join(dataDir, 'uploads', 'avatars');
const cleanupFolder = 'avatars';

function avatarPath(name: string) {
  if (!name.endsWith('.webp') || !avatarId.test(name.slice(0, -5))) throw notFound();
  return path.join(folder, name);
}

export async function writeAvatarFile(name: string, bytes: Buffer) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = await open(avatarPath(name), 'wx', 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function readAvatarFile(name: string, size: number) {
  try {
    const file = await open(avatarPath(name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== size || size < 1 || size > 5 * 1024 * 1024)
        throw notFound();
      return new Uint8Array(await file.readFile());
    } finally {
      await file.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') throw notFound();
    throw error;
  }
}

export async function queueAvatarCleanup(name: unknown) {
  if (typeof name !== 'string') return;
  avatarPath(name);
  const insert = process.env.DATABASE_URL ? 'INSERT IGNORE' : 'INSERT OR IGNORE';
  await query(insert + ' INTO account_cleanup_files (folder,storage_name) VALUES (?,?)', [
    cleanupFolder,
    name,
  ]);
}

export async function avatarCleanupQueued(name: string) {
  const [row] = await query(
    'SELECT storage_name FROM account_cleanup_files WHERE folder=? AND storage_name=?',
    [cleanupFolder, name],
  );
  return Boolean(row);
}

export async function clearAvatarCleanup(name: string) {
  await query('DELETE FROM account_cleanup_files WHERE folder=? AND storage_name=?', [
    cleanupFolder,
    name,
  ]);
}

export function drainAvatarFile(name: string) {
  // Publication and cleanup share the account lock. A stale sweep cannot unlink a claimed file.
  return accountChange(async () => {
    if (!(await avatarCleanupQueued(name))) return;
    await unlink(avatarPath(name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await clearAvatarCleanup(name);
  });
}

export async function removeAccountAvatar(userId: string) {
  const [row] = await query('SELECT storage_name FROM account_avatars WHERE user_id=?', [userId]);
  await queueAvatarCleanup(row?.storage_name);
  await query('DELETE FROM account_avatars WHERE user_id=?', [userId]);
}

export const avatarUrl = (id: unknown) => (id ? '/api/avatars/' + String(id) : null);
export const activeAvatarAccount = `d.user_id IS NULL
  AND (t.user_id IS NULL OR t.teacher_status='verified')`;
export const avatarAccounts = `FROM account_avatars a JOIN users u ON u.id=a.user_id
  LEFT JOIN account_deletions d ON d.user_id=u.id
  LEFT JOIN teacher_applications t ON t.user_id=u.id`;

// The column is a fixed SQL identifier from the caller's roster or user query.
export const approvedAvatarIdFor = (userColumn: string, scoped = false) =>
  `(SELECT av.id FROM account_avatars av
    LEFT JOIN account_deletions avd ON avd.user_id=av.user_id
    LEFT JOIN teacher_applications avt ON avt.user_id=av.user_id
    WHERE av.user_id=${userColumn} AND av.status='approved' AND av.storage_name IS NOT NULL
    AND avd.user_id IS NULL AND (avt.user_id IS NULL OR avt.teacher_status='verified')
    ${
      scoped
        ? `AND EXISTS (SELECT 1 FROM users avu
          LEFT JOIN teacher_applications avut ON avu.id=avut.user_id
          LEFT JOIN account_identities avi ON avu.id=avi.user_id
          LEFT JOIN account_deletions avud ON avu.id=avud.user_id
          WHERE avu.id=? AND avud.user_id IS NULL
          AND (avut.user_id IS NULL OR avut.teacher_status='verified')
          AND NOT EXISTS (SELECT 1 FROM account_identities avti
            WHERE avti.user_id=av.user_id AND avti.school_hash<>avi.school_hash))`
        : ''
    })`;
