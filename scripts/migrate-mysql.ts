// Run only with the application stopped. Secrets come from the server environment.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  stat,
  lstat,
  chown,
  chmod,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import { dataDir, seal, unseal, contactHash } from '../lib/crypto.ts';
import { hashPassword, normalizeEmail } from '../lib/auth.ts';
import { query, transaction, closeStore } from '../lib/store.ts';
import { splitChunks } from '../lib/core.ts';
import type { Workspace, Chunk } from '../lib/types.ts';

const backup = process.env.MIGRATION_BACKUP_DIR;
if (!backup || !process.env.DATA_ENCRYPTION_KEY || !process.env.DATABASE_URL)
  throw new Error('迁移需要 MySQL、加密密钥和独立备份目录');
const database = path.join(dataDir, 'zhiqi.sqlite');
const uploads = path.join(dataDir, 'uploads');
type FileInfo = { name: string; uid: number; gid: number };
type Manifest = {
  databaseUid: number;
  databaseGid: number;
  files: FileInfo[];
  workspaceIds: string[];
};

async function atomic(file: string, data: Buffer | string, uid: number, gid: number) {
  const temporary = file + '.migration-' + randomUUID();
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    await chown(temporary, uid, gid);
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
async function restore(manifest: Manifest) {
  for (const file of manifest.files) {
    await atomic(
      path.join(uploads, file.name),
      unseal(await readFile(path.join(backup!, 'uploads', file.name), 'utf8')),
      file.uid,
      file.gid,
    );
  }
  for (const suffix of ['-wal', '-shm']) await rm(database + suffix, { force: true });
  await atomic(
    database,
    unseal(await readFile(path.join(backup!, 'database.sealed'), 'utf8')),
    manifest.databaseUid,
    manifest.databaseGid,
  );
  await rm(path.join(backup!, 'complete'), { force: true });
}

try {
  if (process.argv.includes('--restore')) {
    const manifest = JSON.parse(
      unseal(await readFile(path.join(backup, 'manifest.sealed'), 'utf8')).toString(),
    ) as Manifest;
    await restore(manifest);
    console.log('Legacy database and uploads restored from encrypted backup');
  } else {
    const username = process.env.LEGACY_OWNER_USERNAME || 'exampleuser';
    const contact = normalizeEmail(process.env.LEGACY_OWNER_CONTACT || 'exampleuser@example.com');
    const password = process.env.LEGACY_OWNER_PASSWORD || process.env.ACCESS_CODE;
    if (!password) throw new Error('请通过环境提供原工作空间访问码或迁移账号密码');
    const legacy = new DatabaseSync(database);
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const workspaces = (
      legacy.prepare('SELECT body FROM workspaces').all() as { body: string }[]
    ).map((row) => JSON.parse(row.body) as Workspace);
    const chunks = new Map<string, Chunk>();
    for (const row of legacy.prepare('SELECT body FROM chunks').all() as { body: string }[]) {
      const chunk = JSON.parse(row.body) as Chunk;
      chunks.set(chunk.id, chunk);
    }
    legacy.close();
    await mkdir(path.join(backup, 'uploads'), { recursive: true, mode: 0o700 });
    await chmod(backup, 0o700);
    const dbInfo = await stat(database);
    const manifest: Manifest = {
      databaseUid: dbInfo.uid,
      databaseGid: dbInfo.gid,
      files: [],
      workspaceIds: workspaces.map((workspace) => workspace.id),
    };
    await writeFile(path.join(backup, 'database.sealed'), seal(await readFile(database)), {
      flag: 'wx',
      mode: 0o600,
    });
    for (const name of await readdir(uploads)) {
      if (path.basename(name) !== name) throw new Error('上传文件名不合法');
      const file = path.join(uploads, name);
      const info = await lstat(file);
      if (!info.isFile()) throw new Error('迁移上传目录包含非常规文件');
      manifest.files.push({ name, uid: info.uid, gid: info.gid });
      await writeFile(path.join(backup, 'uploads', name), seal(await readFile(file)), {
        flag: 'wx',
        mode: 0o600,
      });
    }
    await writeFile(path.join(backup, 'manifest.sealed'), seal(JSON.stringify(manifest)), {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      const hashed = await hashPassword(password);
      await transaction(async () => {
        if (
          (
            await query('SELECT id FROM users WHERE username=? OR contact_hash=?', [
              username,
              contactHash(contact),
            ])
          ).length
        )
          throw new Error('迁移账号已存在，请检查是否已执行迁移');
        const owner = randomUUID();
        await query(
          'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password) VALUES (?,?,?,?,0,?)',
          [owner, username, contactHash(contact), seal(contact), hashed],
        );
        for (const workspace of workspaces) {
          await query('INSERT INTO user_workspaces (id,owner_id,body) VALUES (?,?,?)', [
            workspace.id,
            owner,
            seal(JSON.stringify(workspace)),
          ]);
          const index = workspace.documents.flatMap(splitChunks).map((chunk) => {
            const old = chunks.get(chunk.id);
            return old?.text === chunk.text ? old : chunk;
          });
          await query('INSERT INTO user_chunks (workspace_id,body) VALUES (?,?)', [
            workspace.id,
            seal(JSON.stringify(index)),
          ]);
        }
        for (const file of manifest.files) {
          const original = unseal(await readFile(path.join(backup, 'uploads', file.name), 'utf8'));
          await atomic(path.join(uploads, file.name), seal(original), file.uid, file.gid);
          if (!unseal(await readFile(path.join(uploads, file.name), 'utf8')).equals(original))
            throw new Error('上传文件加密核对失败');
        }
      });
      const count = await query('SELECT id FROM user_workspaces');
      if (!manifest.workspaceIds.every((id) => count.some((row) => row.id === id)))
        throw new Error('迁移事项数量核对失败');
      await writeFile(path.join(backup, 'complete'), 'Migration verified\n', { mode: 0o600 });
      for (const suffix of ['', '-wal', '-shm']) await rm(database + suffix, { force: true });
      console.log(
        `MySQL migration verified: ${workspaces.length} workspaces, ${manifest.files.length} encrypted uploads; owner=${username}`,
      );
    } catch (error) {
      await restore(manifest);
      throw error;
    }
  }
} finally {
  await closeStore();
}
