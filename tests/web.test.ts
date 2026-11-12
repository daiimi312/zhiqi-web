import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { publicAddress, webpageUrl, extractWebText, readWebPage } from '../lib/web.ts';

const notice =
  '校园创新展示报名通知。报名截止时间为2026年12月10日18:00。参赛对象为全日制本科生。报名材料包括报名表、项目说明书与三分钟演示视频。每队最多四人，请在截止时间之前提交完整材料，逾期不再受理。';
const html = `<html><head><title>创新展示通知</title></head><body><nav>网站导航</nav><main><h1>创新展示通知</h1><p>${notice}</p></main><footer>广告</footer></body></html>`;

test('高校 form、aside 容器保留正文，优先选择文章区而非栏目导航', () => {
  for (const wrapper of ['form', 'aside']) {
    const result = extractWebText(
      `<body><article><nav>${'导航'.repeat(100)}</nav><${wrapper}><div class="subArticleCon"><p>${notice}</p><input value="不应读取" /></div></${wrapper}></article></body>`,
    );
    assert.ok(result.text.includes(notice));
    assert.ok(!result.text.includes('导航'));
    assert.ok(!result.text.includes('不应读取'));
  }
});

type Fixture = { status?: number; headers?: Record<string, string>; body?: Buffer | string };
function network(fixtures: Fixture[], addresses = [{ address: '8.8.8.8', family: 4 }]) {
  const connections: { url: URL; options: RequestOptions }[] = [];
  mock.method(dns, 'lookup', (async () => addresses) as unknown as typeof dns.lookup);
  mock.method(https, 'request', ((
    url: URL,
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => {
    connections.push({ url, options });
    const fixture = fixtures[Math.min(connections.length - 1, fixtures.length - 1)] || {};
    const request = new EventEmitter() as EventEmitter & { end: () => void };
    request.end = () =>
      queueMicrotask(() => {
        const response = Readable.from([fixture.body ?? html]) as IncomingMessage;
        response.statusCode = fixture.status ?? 200;
        response.headers = { 'content-type': 'text/html; charset=utf-8', ...fixture.headers };
        callback(response);
      });
    return request;
  }) as unknown as typeof https.request);
  return connections;
}

test('web URLs reject private hosts, alternate IP forms, credentials and nonstandard ports', () => {
  for (const url of [
    'file:///etc/passwd',
    'ftp://example.com/a',
    'http://root:secret@example.com',
    'http://example.com:3000',
    'http://localhost/a',
    'http://server.local/',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://192.168.1.10/',
    'http://169.254.169.254/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
  ])
    assert.throws(() => webpageUrl(url), url);
  assert.equal(
    webpageUrl('https://example.com:443/notice#section').href,
    'https://example.com/notice',
  );
  for (const address of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '172.16.1.1',
    '192.168.0.1',
    '224.0.0.1',
    '::',
    'fe80::1',
    'fc00::1',
    '2001:db8::1',
  ])
    assert.equal(publicAddress(address), false, address);
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
});

test('HTML extraction retains notice text and tables without running scripts or including navigation', () => {
  const result = extractWebText(
    html.replace(
      '</main>',
      '<script>恶意脚本</script><p hidden>隐藏诱导</p><table><tr><th>报名方式</th><td>线上提交</td></tr></table></main>',
    ),
  );
  assert.equal(result.title, '创新展示通知');
  assert.ok(result.text.includes(notice));
  assert.match(result.text, /报名方式\s+线上提交/);
  for (const noise of ['网站导航', '广告', '恶意脚本', '隐藏诱导'])
    assert.ok(!result.text.includes(noise));
  assert.throws(
    () => extractWebText('<body><div id="app"></div><script>loadContent()</script></body>'),
    /未能读取/,
  );
  assert.throws(() => extractWebText(`<main>${'正文'.repeat(40001)}</main>`), /8 万字/);
});

test('public redirects preserve the final URL and pin the checked address for the connection', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network([{ status: 302, headers: { location: '/notice#top' } }, { body: html }]);
  const result = await readWebPage('https://school.example/start');
  assert.equal(result.url, 'https://school.example/notice');
  assert.equal(result.title, '创新展示通知');
  assert.ok(result.text.includes(notice));
  assert.ok(!Number.isNaN(Date.parse(result.fetchedAt)));
  assert.equal(calls.length, 2);
  assert.equal(
    (calls[1].options as RequestOptions & { autoSelectFamily: boolean }).autoSelectFamily,
    false,
  );
  calls[1].options.lookup!('school.example', {}, (error, address, family) => {
    assert.equal(error, null);
    assert.equal(address, '8.8.8.8');
    assert.equal(family, 4);
  });
});

test('redirects to private IPs are rejected before any second connection', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network([
    { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } },
  ]);
  await assert.rejects(readWebPage('https://school.example/'), /不支持本机或内网/);
  assert.equal(calls.length, 1);
});

test('DNS results with any private address are rejected before connecting', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network(
    [],
    [
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ],
  );
  await assert.rejects(readWebPage('https://school.example/'), /不支持本机或内网/);
  assert.equal(calls.length, 0);
});

test('downloads decompress text and enforce type, size and redirect limits', async (t) => {
  t.after(() => mock.restoreAll());
  network([{ body: gzipSync(html), headers: { 'content-encoding': 'gzip' } }]);
  assert.ok((await readWebPage('https://school.example/')).text.includes(notice));
  mock.restoreAll();
  network([{ headers: { 'content-type': 'application/pdf' }, body: '%PDF-' }]);
  await assert.rejects(readWebPage('https://school.example/'), /PDF 或图片请下载后上传/);
  mock.restoreAll();
  network([
    {
      body: gzipSync(Buffer.alloc(4 * 1024 * 1024 + 1, 'a')),
      headers: { 'content-encoding': 'gzip' },
    },
  ]);
  await assert.rejects(readWebPage('https://school.example/'), /4 MB/);
  mock.restoreAll();
  const calls = network([{ status: 302, headers: { location: '/again' } }]);
  await assert.rejects(readWebPage('https://school.example/'), /跳转次数过多/);
  assert.equal(calls.length, 5);
});

test('Boxuegu dynamic notice pages use the verified public content endpoint and retain the original source', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network([
    {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: 200,
        data: { name: 'AI小程序挑战赛', detailContent: `<article>${notice}</article>` },
      }),
    },
  ]);
  const result = await readWebPage('https://www.boxuegu.com/matchTrack/detail/?id=10038');
  assert.equal(calls[0].url.hostname, 'gateway.boxuegu.com');
  assert.equal(calls[0].url.searchParams.get('id'), '10038');
  assert.ok(result.text.includes(notice));
  assert.equal(result.url, 'https://www.boxuegu.com/matchTrack/detail/?id=10038');
  assert.equal(result.title, 'AI小程序挑战赛');
});
