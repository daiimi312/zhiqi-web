import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';

const playwright = process.argv[2];
const { chromium } = await import(
  playwright ? pathToFileURL(path.resolve(playwright)) : 'playwright'
);
const database = new URL(process.env.AVATAR_TEST_MYSQL_URL ?? 'about:blank');
assert.equal(
  database.protocol,
  'mysql:',
  'set AVATAR_TEST_MYSQL_URL to a fresh loopback test database',
);
assert.equal(database.hostname, '127.0.0.1');
assert.match(database.pathname, /^\/avatar_[a-z0-9_]+_test$/);
await mkdir('.next', { recursive: true });
// Keep SQLite and upload writes outside Turbopack's watched source tree.
const directory = await mkdtemp(path.resolve('.next/avatar-browser-'));
for (const name of Object.keys(process.env))
  if (/^(DATABASE_URL|TEST_MYSQL_URL|MYSQL_|SMTP_|MAIL_|AI_|EMBEDDING_)/.test(name))
    delete process.env[name];
Object.assign(process.env, {
  NODE_ENV: 'production',
  DATA_DIR: directory,
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  DATABASE_URL: database.href,
  AI_PROVIDER: '',
  AI_API_KEY: '',
  AI_VISION_MODEL: '',
  NEXT_TELEMETRY_DISABLED: '1',
});

let server;
let browser;
try {
  const listener = createServer();
  await new Promise((resolve, reject) =>
    listener.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const base = 'http://127.0.0.1:' + listener.address().port;
  await new Promise((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  const { query, closeStore } = await import('../lib/store.ts');
  const { contactHash, digest, seal } = await import('../lib/crypto.ts');
  const { createUserSession, hashPassword } = await import('../lib/auth.ts');
  const { writeSiteSetting } = await import('../lib/site-settings.ts');
  const password = await hashPassword('Qa1-' + randomBytes(7).toString('hex'));
  assert.deepEqual(await query('SELECT id FROM users LIMIT 1'), [], 'use a fresh test database');
  const accounts = [];
  for (const username of ['avatar_browser_a', 'avatar_browser_b', 'avatar_browser_admin']) {
    const id = randomUUID();
    const email = username + '@example.invalid';
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,password,created_at) VALUES (?,?,?,?,?,?)',
      [id, username, contactHash(email), seal(email), password, Date.now()],
    );
    const cookie = (await createUserSession(id, new Request(base))).split(';')[0];
    accounts.push({ id, cookie, token: cookie.split('=')[1] });
  }
  const [first, second, admin] = accounts;
  const adminToken = randomBytes(32).toString('hex');
  await writeSiteSetting('installation', { ownerId: admin.id, completedAt: Date.now() });
  await query('INSERT INTO admin_sessions (token,user_id,expires,created_at) VALUES (?,?,?,?)', [
    digest(adminToken),
    admin.id,
    Date.now() + 10 * 60_000,
    Date.now(),
  ]);
  await closeStore();

  server = spawn(
    process.execPath,
    [
      'node_modules/next/dist/bin/next',
      'start',
      '--hostname',
      '127.0.0.1',
      '--port',
      new URL(base).port,
    ],
    { env: process.env, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  let ready = false;
  for (let i = 0; i < 80 && server.exitCode === null; i++) {
    ready = await fetch(base + '/api/organizations', { signal: AbortSignal.timeout(1500) })
      .then((res) => res.ok)
      .catch(() => false);
    if (ready) break;
    await delay(250);
  }
  assert.ok(ready, 'local Next.js must start');

  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route('**/*', (route) =>
    route
      .request()
      .url()
      .startsWith(base + '/')
      ? route.continue()
      : route.abort(),
  );
  const signIn = (account) =>
    context.addCookies([
      { name: 'zhiqi_session', value: account.token, url: base, httpOnly: true },
    ]);
  await signIn(first);
  const page = await context.newPage();
  await page.goto(base);
  const settings = page.getByRole('button', { name: '账号与安全' });
  const dialog = page.getByRole('dialog', { name: '账号与安全' });
  const upload = dialog.getByRole('button', { name: /上传头像|更换头像/ });
  const input = dialog.locator('input[type=file]');
  const image = dialog.locator('.zq-user-avatar-img');
  const defaultAvatar = dialog.locator('.zq-user-avatar-initial');
  const close = dialog.getByRole('button', { name: '关闭', exact: true });
  const sidebar = page.locator('.profile-user');
  const request = (endpoint, account) =>
    fetch(base + endpoint, { headers: { cookie: account.cookie } });
  const adminHeaders = { cookie: admin.cookie + '; zhiqi_admin=' + adminToken };
  async function pendingId() {
    const response = await fetch(base + '/api/admin/avatars', { headers: adminHeaders });
    assert.equal(response.status, 200);
    return (await response.json()).items.find((item) => item.userId === first.id).id;
  }
  async function review(id, decision, reason) {
    const response = await fetch(base + '/api/admin/avatars/' + id + '/review', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ decision, reason }),
    });
    assert.equal(response.status, 200);
  }
  async function findImage(prefix) {
    await page.waitForFunction((src) => {
      const img = document.querySelector('.account-avatar-settings img');
      return img?.getAttribute('src')?.startsWith(src) && img.complete && img.naturalWidth > 0;
    }, prefix);
    return image.getAttribute('src');
  }

  const rgb = Buffer.alloc(450 * 150 * 3);
  for (let i = 0; i < 450 * 150; i++)
    rgb.set(i % 450 < 150 ? [200, 10, 10] : i % 450 < 300 ? [15, 210, 30] : [15, 45, 215], i * 3);
  const png = await sharp(rgb, { raw: { width: 450, height: 150, channels: 3 } })
    .png()
    .toBuffer();
  await settings.click();
  assert.equal(await input.getAttribute('accept'), 'image/*');
  assert.ok(await input.isHidden());
  const cancel = await Promise.all([page.waitForEvent('filechooser'), upload.click()]);
  await cancel[0].setFiles([]);
  assert.ok(await defaultAvatar.isVisible());

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/account/avatar', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    started.resolve();
    await release.promise;
    await route.continue();
  });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), upload.click()]);
  await chooser.setFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: png });
  await started.promise;
  const localUrl = await findImage('blob:');
  const localSquare = Buffer.from(
    await page.evaluate(
      async (url) => Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer())),
      localUrl,
    ),
  );
  const localMeta = await sharp(localSquare).metadata();
  assert.deepEqual([localMeta.width, localMeta.height, localMeta.format], [512, 512, 'webp']);
  const pixel = await sharp(localSquare)
    .extract({ left: 4, top: 4, width: 1, height: 1 })
    .raw()
    .toBuffer();
  assert.ok(pixel[1] > 190 && pixel[0] < 40 && pixel[2] < 60);
  assert.equal(await image.evaluate((img) => getComputedStyle(img).objectFit), 'cover');
  assert.equal(await sidebar.locator('img').count(), 0);
  assert.ok(await upload.isDisabled());
  release.resolve();
  await dialog.getByText('已提交，审核中，通过后展示').waitFor();

  const id = await pendingId();
  const privateResponse = await request('/api/account/avatar/preview', first);
  assert.equal(privateResponse.status, 200);
  assert.match(privateResponse.headers.get('cache-control'), /no-store/);
  assert.equal((await request('/api/account/avatar/preview', second)).status, 404);
  assert.equal((await fetch(base + '/api/avatars/' + id)).status, 404);
  assert.equal(await sidebar.locator('img').count(), 0);
  await close.click();
  assert.equal(
    await page.evaluate(
      (url) =>
        fetch(url).then(
          () => false,
          () => true,
        ),
      localUrl,
    ),
    true,
  );
  await settings.click();
  await findImage('blob:');
  const publicPicture = '**/api/avatars/' + id;
  await page.route(publicPicture, (route) =>
    route.fulfill({ status: 404, headers: { 'Cache-Control': 'no-store' } }),
  );
  await review(id, 'approve');
  await dialog.getByText('头像已通过审核').waitFor();
  await defaultAvatar.waitFor();
  assert.equal(await image.count(), 0);
  await page.unroute(publicPicture);
  await page.reload();
  await settings.click();
  assert.equal(await findImage('/api/avatars/'), '/api/avatars/' + id);
  assert.equal(await sidebar.locator('img').getAttribute('src'), '/api/avatars/' + id);
  console.log(
    'PASS picker cancellation, local preview before POST, centre crop, pending, approval and broken-image fallback',
  );

  await page.unroute('**/api/account/avatar');
  const fallback = await sharp({
    create: { width: 2200, height: 2000, channels: 3, background: '#349c62' },
  })
    .tiff({ compression: 'none' })
    .toBuffer();
  assert.ok(fallback.length > 10 * 1024 * 1024);
  const fallbackStarted = Promise.withResolvers();
  const fallbackRelease = Promise.withResolvers();
  await page.route('**/api/account/avatar', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    fallbackStarted.resolve();
    await fallbackRelease.promise;
    await route.continue();
  });
  const fallbackResponse = page.waitForResponse(
    (res) => res.url() === base + '/api/account/avatar' && res.request().method() === 'POST',
  );
  await input.setInputFiles({ name: 'photo.tiff', mimeType: 'image/tiff', buffer: fallback });
  await fallbackStarted.promise;
  await dialog.getByText('正在上传原图，由服务器生成头像…').waitFor();
  fallbackRelease.resolve();
  assert.equal((await fallbackResponse).status(), 201);
  await page.unroute('**/api/account/avatar');
  await findImage('blob:');
  const replacement = await pendingId();
  assert.equal((await fetch(base + '/api/avatars/' + id)).status, 404);
  await review(replacement, 'reject', '合成图片审核驳回');
  await dialog.getByText('驳回原因：合成图片审核驳回').waitFor();
  await defaultAvatar.waitFor();
  assert.equal(await image.count(), 0);
  console.log(
    'PASS browser-undecodable 10+ MiB TIFF travels through Next.js and a rejection restores the default',
  );

  const stale = Promise.withResolvers();
  const staleRelease = Promise.withResolvers();
  await page.route('**/api/account/avatar', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    stale.resolve();
    await staleRelease.promise;
    await route
      .fulfill({
        status: 201,
        json: { avatar: { status: 'approved', url: '/api/avatars/' + id, note: null } },
      })
      .catch(() => {});
  });
  await input.setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: png });
  await stale.promise;
  const staleUrl = await findImage('blob:');
  await signIn(second);
  await page.evaluate(() => window.dispatchEvent(new Event('zhiqi-session-expired')));
  await sidebar.getByText('avatar_browser_b', { exact: true }).waitFor();
  staleRelease.resolve();
  await settings.click();
  await defaultAvatar.waitFor();
  assert.equal(
    await page.evaluate(
      (url) =>
        fetch(url).then(
          () => false,
          () => true,
        ),
      staleUrl,
    ),
    true,
  );
  assert.equal(await sidebar.locator('img').count(), 0);
  console.log('PASS stale upload and blob URL are discarded on account change');
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    const stopped = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGTERM');
    await stopped;
  }
  await rm(directory, { recursive: true, force: true });
}
