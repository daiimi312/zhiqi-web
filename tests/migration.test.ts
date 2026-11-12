import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

test(
  'legacy migration encrypts files, rebuilds indexes and restores the original database for rollback',
  { skip: !process.env.TEST_MYSQL_URL && 'Requires the dedicated MySQL test database' },
  async () => {
    assert.ok(new URL(process.env.TEST_MYSQL_URL!).pathname.endsWith('_test'));
    const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-migration-test-'));
    process.env.DATA_DIR = directory;
    process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    process.env.DATABASE_URL = process.env.TEST_MYSQL_URL;
    const { query, closeStore } = await import('../lib/store.ts');
    const { unseal } = await import('../lib/crypto.ts');
    const id = randomUUID(),
      username = 'migration_' + randomBytes(4).toString('hex');
    const file = 'legacy-notice';
    const original = Buffer.from('Private legacy file contents.');
    const database = path.join(directory, 'zhiqi.sqlite'),
      backup = path.join(directory, 'backup');
    await mkdir(path.join(directory, 'uploads'), { recursive: true });
    await writeFile(path.join(directory, 'uploads', file), original);
    const workspace = {
      id,
      title: 'Legacy private notice',
      category: 'test',
      createdAt: '2026-11-11',
      updatedAt: '2026-11-11',
      documents: [
        {
          id: 'doc',
          name: 'test.txt',
          mime: 'text/plain',
          path: file,
          mode: 'text',
          createdAt: '',
          pages: ['材料要求：提交项目说明书。'],
        },
      ],
      fields: [],
      tasks: [],
      messages: [],
      extractionMode: 'rules',
    };
    const old = new DatabaseSync(database);
    old.exec(
      'CREATE TABLE workspaces (id TEXT PRIMARY KEY, body TEXT); CREATE TABLE chunks (workspace_id TEXT, body TEXT);',
    );
    old.prepare('INSERT INTO workspaces VALUES (?,?)').run(id, JSON.stringify(workspace));
    old.close();
    const run = promisify(execFile);
    const environment = {
      ...process.env,
      MIGRATION_BACKUP_DIR: backup,
      LEGACY_OWNER_USERNAME: username,
      LEGACY_OWNER_CONTACT: username + '@example.com',
      LEGACY_OWNER_PASSWORD: 'Synthetic-migration-password!',
    };
    try {
      await run(process.execPath, ['--experimental-strip-types', 'scripts/migrate-mysql.ts'], {
        env: environment,
      });
      await assert.rejects(access(database));
      const [saved] = await query('SELECT body FROM user_workspaces WHERE id=?', [id]);
      assert.equal(
        JSON.parse(unseal(String(saved.body)).toString()).updatedAt,
        workspace.updatedAt,
      );
      assert.ok(!String(saved.body).includes(workspace.title));
      const [index] = await query('SELECT body FROM user_chunks WHERE workspace_id=?', [id]);
      assert.equal(JSON.parse(unseal(String(index.body)).toString())[0].page, 1);
      assert.ok(
        unseal(await readFile(path.join(directory, 'uploads', file), 'utf8')).equals(original),
      );
      await run(
        process.execPath,
        ['--experimental-strip-types', 'scripts/migrate-mysql.ts', '--restore'],
        { env: environment },
      );
      assert.ok((await readFile(path.join(directory, 'uploads', file))).equals(original));
      const restored = new DatabaseSync(database, { readOnly: true });
      assert.equal(
        (restored.prepare('SELECT body FROM workspaces WHERE id=?').get(id) as { body: string })
          .body,
        JSON.stringify(workspace),
      );
      restored.close();
    } finally {
      await query('DELETE FROM user_chunks WHERE workspace_id=?', [id]);
      await query('DELETE FROM user_workspaces WHERE id=?', [id]);
      await query('DELETE FROM users WHERE username=?', [username]);
      await closeStore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
