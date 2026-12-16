import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, symlink, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
test('全站清空命令要求显式目标，删除全部业务数据但保留全局密钥和目录外文件', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-reset-test-'));
  process.env.DATA_DIR = path.join(directory, 'data');
  process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  delete process.env.DATABASE_URL;
  const { query, closeStore } = await import('../lib/store.ts');
  const { readSiteSetting, writeSiteSetting } = await import('../lib/site-settings.ts');
  const { installationRequired } = await import('../lib/installation.ts');
  const reset = fileURLToPath(new URL('../scripts/reset-data.mjs', import.meta.url));
  try {
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
      ['user', 'reset_user', 'hash', 'encrypted', 0, 'hash', Date.now()],
    );
    await query('INSERT INTO sessions VALUES (?,?,?)', ['token', 'user', Date.now() + 1000]);
    await query('INSERT INTO challenges VALUES (?,?,?,?,?,?)', [
      'challenge',
      'contact',
      'register',
      'code',
      Date.now() + 1000,
      0,
    ]);
    await query('INSERT INTO rate_limits VALUES (?,?,?)', ['rate', 1, Date.now() + 1000]);
    await query('INSERT INTO user_workspaces VALUES (?,?,?)', ['workspace', 'user', 'encrypted']);
    await query('INSERT INTO import_jobs VALUES (?,?,?,?,?,?)', [
      'job',
      'user',
      'workspace',
      'error',
      '',
      Date.now(),
    ]);
    await query('INSERT INTO user_chunks VALUES (?,?)', ['workspace', 'encrypted']);
    await query('INSERT INTO user_profiles VALUES (?,?)', ['user', 'encrypted']);
    await writeSiteSetting('installation', {
      ownerId: 'user',
      completedAt: Date.now(),
    });
    await writeSiteSetting('mail', {
      SMTP_PROVIDER: 'qq',
      SMTP_PASS: 'test-only-global-mail-setting',
    });
    await closeStore();
    const outside = path.join(directory, 'outside');
    await writeFile(outside, 'keep');
    await writeFile(path.join(process.env.DATA_DIR, '.encryption-key'), 'keep');
    await writeFile(path.join(process.env.DATA_DIR, '.setup-token'), 'old-installation-token');
    await symlink(outside, path.join(process.env.DATA_DIR, 'uploads', 'link'));
    await assert.rejects(run(process.execPath, [reset, '--all-user-data', '--database=wrong']));
    assert.equal(Number((await query('SELECT COUNT(*) AS total FROM users'))[0].total), 1);
    await closeStore();
    await run(process.execPath, [reset, '--all-user-data', '--database=local']);
    for (const table of [
      'import_jobs',
      'users',
      'sessions',
      'challenges',
      'rate_limits',
      'user_workspaces',
      'user_chunks',
      'user_profiles',
    ]) {
      assert.equal(Number((await query(`SELECT COUNT(*) AS total FROM ${table}`))[0].total), 0);
    }
    await assert.rejects(access(path.join(process.env.DATA_DIR, 'uploads', 'link')));
    await access(outside);
    await access(path.join(process.env.DATA_DIR, '.encryption-key'));
    await assert.rejects(access(path.join(process.env.DATA_DIR, '.setup-token')));
    assert.equal(await readSiteSetting('installation'), undefined);
    assert.deepEqual(await readSiteSetting('mail'), {
      SMTP_PROVIDER: 'qq',
      SMTP_PASS: 'test-only-global-mail-setting',
    });
    assert.equal(await installationRequired(), true);
  } finally {
    await closeStore();
    await rm(directory, { recursive: true, force: true });
  }
});
