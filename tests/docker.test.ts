import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('container configuration creates private unique credentials and never replaces an existing key', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-docker-config-'));
  try {
    await mkdir(path.join(directory, 'scripts'));
    await mkdir(path.join(directory, 'deploy'));
    await copyFile('scripts/docker-config.mjs', path.join(directory, 'scripts/docker-config.mjs'));
    await copyFile('deploy/docker.env.example', path.join(directory, 'deploy/docker.env.example'));
    const run = () =>
      spawnSync(process.execPath, ['scripts/docker-config.mjs'], {
        cwd: directory,
        encoding: 'utf8',
      });
    assert.equal(run().status, 0);
    const file = path.join(directory, '.env.docker');
    const original = await readFile(file, 'utf8');
    const keys = [
      ...original.matchAll(
        /^(?:MYSQL_PASSWORD|MYSQL_ROOT_PASSWORD|DATA_ENCRYPTION_KEY)=([a-f0-9]{64})$/gm,
      ),
    ];
    assert.equal(keys.length, 3);
    assert.equal(new Set(keys.map((key) => key[1])).size, 3);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    // 重跑必须报错且不改动任何字节，防止更新容器时导致旧数据无法解密。
    assert.equal(run().status, 1);
    assert.equal(await readFile(file, 'utf8'), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('container entrypoint encodes database credentials and rejects missing encryption keys', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-docker-entry-'));
  try {
    await mkdir(path.join(directory, 'deploy'));
    await copyFile('deploy/container.mjs', path.join(directory, 'deploy/container.mjs'));
    // 仅替代服务入口观察子模块收到的配置，不连接数据库或读取真实环境文件。
    await writeFile(
      path.join(directory, 'server.js'),
      `const url = new URL(process.env.DATABASE_URL);
console.log(JSON.stringify({user:decodeURIComponent(url.username),password:decodeURIComponent(url.password),host:url.hostname,database:url.pathname}));`,
    );
    const environment = {
      PATH: process.env.PATH,
      NODE_ENV: 'production' as const,
      DATA_ENCRYPTION_KEY: 'a'.repeat(64),
      MYSQL_HOST: 'mysql',
      MYSQL_USER: 'container-user',
      MYSQL_DATABASE: 'zhiqi_test',
      MYSQL_PASSWORD: 'p@ss:/?#%$ word',
    };
    const run = (overrides = {}, args = ['start']) =>
      spawnSync(process.execPath, ['deploy/container.mjs', ...args], {
        cwd: directory,
        env: { ...environment, ...overrides },
        encoding: 'utf8',
      });
    const valid = run();
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(JSON.parse(valid.stdout), {
      user: environment.MYSQL_USER,
      password: environment.MYSQL_PASSWORD,
      host: 'mysql',
      database: '/zhiqi_test',
    });
    const missing = run({ DATA_ENCRYPTION_KEY: '' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /DATA_ENCRYPTION_KEY/);
    assert.ok(!missing.stderr.includes(environment.MYSQL_PASSWORD));
    assert.equal(run({}, ['unexpected-command']).status, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
