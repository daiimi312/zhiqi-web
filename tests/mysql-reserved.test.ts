import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 静态检查：防止 SQL 表别名再次使用 MySQL 8.4 保留字（尤其 LEAD/LAG 等窗口函数名）。
test('SQL table aliases avoid MySQL reserved keywords', async () => {
  const files = [
    ...(await readdir('lib')).filter((f) => f.endsWith('.ts')).map((f) => path.join('lib', f)),
    ...(await readdir('app'))
      .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
      .map((f) => path.join('app', f)),
  ];
  const reserved = 'lead|lag|rank|dense_rank|row_number|ntile|groups|system|window|rows';
  const aliasPattern = new RegExp(`\\b(?:JOIN|FROM)\\s+[\\w.]+\\s+(${reserved})\\b`, 'i');
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const lines = source.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const match = lines[index].match(aliasPattern);
      assert.equal(match, null, `${file}:${index + 1} uses reserved SQL alias ${match?.[1]}`);
    }
  }
});

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-mysql-reserved-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
if (process.env.TEST_MYSQL_URL) {
  assert.ok(new URL(process.env.TEST_MYSQL_URL).pathname.endsWith('_test'));
  process.env.DATABASE_URL = process.env.TEST_MYSQL_URL;
} else delete process.env.DATABASE_URL;

test(
  'fresh empty-site user can load workspaces and teacher context on MySQL',
  { skip: !process.env.TEST_MYSQL_URL && 'Requires the dedicated MySQL test database' },
  async () => {
    const { query, closeStore, withOwner } = await import('../lib/store.ts');
    const { contactHash, seal, teacherRealNameHash } = await import('../lib/crypto.ts');
    const { handleAuth, hashPassword } = await import('../lib/auth.ts');
    const { listAccessibleWorkspaces } = await import('../lib/p1.ts');
    const { handleCompetitionRequest } = await import('../lib/competition.ts');
    const suffix = randomBytes(4).toString('hex');
    const userId = randomUUID();
    const username = `mysql_alias_${suffix}`;
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
      [
        userId,
        username,
        contactHash(`unused:${suffix}`),
        seal(''),
        0,
        await hashPassword(suffix),
        Date.now(),
      ],
    );
    const name = `测试教师 ${suffix}`;
    await query(
      "INSERT INTO teacher_applications (user_id,teacher_status,profile) VALUES (?,'verified',?)",
      [userId, seal(JSON.stringify({ realName: name }))],
    );
    try {
      await closeStore();
      const [stored] = await query(
        'SELECT real_name_hash FROM teacher_applications WHERE user_id=?',
        [userId],
      );
      assert.equal(stored.real_name_hash, teacherRealNameHash(name));
      const [index] = await query(
        "SELECT NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='teacher_applications' AND INDEX_NAME='teacher_real_name' AND COLUMN_NAME='real_name_hash'",
      );
      assert.equal(Number(index.NON_UNIQUE), 1);
      assert.deepEqual(await withOwner(userId, () => listAccessibleWorkspaces(userId)), []);
      const context = await withOwner(userId, () =>
        handleCompetitionRequest(
          new Request('http://localhost/api/teacher/context'),
          ['teacher', 'context'],
          userId,
        ),
      );
      assert.equal(context?.status, 200);
      const payload = await context!.json();
      assert.equal(payload.user.id, userId);
      assert.ok(Array.isArray(payload.advisedTeams));
      assert.ok(Array.isArray(payload.competitions));
      const workspaces = await withOwner(userId, () => listAccessibleWorkspaces(userId));
      assert.deepEqual(workspaces, []);
      const response = await handleAuth(
        new Request('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: `测试教师\t ${suffix.toUpperCase()}`,
            password: suffix,
            role: 'teacher',
          }),
        }),
        'login',
      );
      assert.equal((await response.json()).username, username);
    } finally {
      await query('DELETE FROM sessions WHERE user_id=?', [userId]);
      await query('DELETE FROM teacher_applications WHERE user_id=?', [userId]);
      await query('DELETE FROM audit_events WHERE actor_id=?', [userId]);
      await query('DELETE FROM users WHERE id=?', [userId]);
      await closeStore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
