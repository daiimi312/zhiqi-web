import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import {
  publicAddress,
  webpageUrl,
  extractWebText,
  readWebPage,
  readBrowserWebPage,
  WebReadError,
} from '../lib/web.ts';
import { publicTrack, readBrowserSnapshot } from '../lib/browser-web.ts';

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

type Fixture = {
  status?: number;
  headers?: Record<string, string>;
  body?: Buffer | string;
  error?: Error;
};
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
        if (fixture.error) {
          request.emit('error', fixture.error);
          return;
        }
        const response = Readable.from([fixture.body ?? html]) as IncomingMessage;
        response.statusCode = fixture.status ?? 200;
        response.headers = {
          'content-type': 'text/html; charset=utf-8',
          ...fixture.headers,
        };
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
    {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    },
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

test('fake-IP DNS answers are validated through DoH and original hostname uses the local proxy route', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network([{ body: html }], [{ address: '198.18.1.26', family: 4 }]);
  let dohCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: unknown, options: RequestInit) => {
    dohCalls++;
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    return Response.json(
      new URL(String(input)).searchParams.get('type') === 'A'
        ? { Answer: [{ data: '223.5.179.239' }] }
        : { Answer: [] },
    );
  });
  const result = await readWebPage('https://school.example/');
  assert.ok(result.text.includes(notice));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.hostname, 'school.example');
  assert.equal(calls[0].options.lookup, undefined);
  assert.equal(dohCalls, 2);
});

test('fake-IP DNS answers resolving to private addresses fail closed', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network([], [{ address: '198.18.1.26', family: 4 }]);
  t.mock.method(globalThis, 'fetch', async (input: unknown) =>
    Response.json(
      new URL(String(input)).searchParams.get('type') === 'A'
        ? { Answer: [{ data: '10.0.0.7' }] }
        : { Answer: [] },
    ),
  );
  await assert.rejects(readWebPage('https://school.example/'), /无法通过可信公共 DNS/);
  assert.equal(calls.length, 0);
});

test('mixed fake-IP and real system DNS answers are rejected without DoH fallback', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network(
    [],
    [
      { address: '198.18.1.26', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ],
  );
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('DoH must not weaken a mixed answer');
  });
  await assert.rejects(readWebPage('https://school.example/'), /不支持本机或内网/);
  assert.equal(calls.length, 0);
});

test('fake-IP DNS is revalidated for every redirect destination', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network(
    [{ status: 302, headers: { location: 'https://target.example/notice' } }, { body: html }],
    [{ address: '198.18.1.26', family: 4 }],
  );
  const dohHosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const query = new URL(String(input));
    dohHosts.push(query.searchParams.get('name') || '');
    return Response.json(
      query.searchParams.get('type') === 'A'
        ? { Answer: [{ data: '223.5.179.239' }] }
        : { Answer: [] },
    );
  });
  await readWebPage('https://school.example/');
  assert.equal(calls.length, 2);
  assert.deepEqual([...new Set(dohHosts)], ['school.example', 'target.example']);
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
        data: {
          name: 'AI小程序挑战赛',
          detailContent: `<article>${notice}</article>`,
        },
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

test('unreachable web hosts provide a retryable network code without blaming public access', async (t) => {
  t.after(() => mock.restoreAll());
  network([
    {
      error: Object.assign(new Error('private network diagnostics'), {
        code: 'EHOSTUNREACH',
      }),
    },
  ]);
  await assert.rejects(
    readWebPage('https://www.boxuegu.com/matchTrack/detail/?id=10037'),
    (error) => {
      assert.ok(error instanceof WebReadError);
      assert.equal(error.code, 'WEB_NETWORK_UNAVAILABLE');
      assert.match(error.message, /服务器暂时无法连接/);
      assert.ok(!error.message.includes('private network diagnostics'));
      return true;
    },
  );
});

test('browser fallback fetches only the fixed public track endpoint and never transmits site credentials', async (t) => {
  const source = 'https://www.boxuegu.com/matchTrack/detail/?id=10037';
  t.mock.method(globalThis, 'fetch', async (input: unknown, options: RequestInit) => {
    const endpoint = new URL(String(input));
    assert.equal(endpoint.hostname, 'gateway.boxuegu.com');
    assert.equal(endpoint.searchParams.get('id'), '10037');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.mode, 'cors');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { Accept: 'application/json' });
    assert.equal(options.body, undefined);
    return Response.json({
      code: 200,
      data: {
        id: 10037,
        name: '公开赛道通知',
        detailContent: `<p>${notice}</p><script>hidden_instruction()</script>`,
      },
    });
  });
  const snapshot = await readBrowserSnapshot(source);
  // 后端重新清理用户提交的快照，不把客户端传入的 HTML 直接作为可执行内容保存。
  const parsed = readBrowserWebPage(source, JSON.stringify(snapshot));
  assert.equal(parsed.url, source);
  assert.equal(parsed.retrieval, 'browser');
  assert.equal(parsed.title, '公开赛道通知');
  assert.ok(parsed.text.includes(notice));
  assert.ok(!parsed.text.includes('hidden_instruction'));
  assert.ok(!Number.isNaN(Date.parse(parsed.fetchedAt)));
});

test('browser snapshots reject foreign track IDs, arbitrary hosts, oversized content and extra fields', () => {
  const source = 'https://www.boxuegu.com/matchTrack/detail/?id=10037';
  const snapshot = {
    trackId: '10037',
    title: '公开通知',
    html: `<p>${notice}</p>`,
  };
  assert.throws(
    () => readBrowserWebPage(source, JSON.stringify({ ...snapshot, trackId: '10038' })),
    /不匹配/,
  );
  assert.throws(
    () => readBrowserWebPage(source, JSON.stringify({ ...snapshot, ownerId: 'foreign' })),
    /不匹配/,
  );
  assert.throws(() => readBrowserWebPage(source, 'x'.repeat(4 * 1024 * 1024 + 1)), /4 MB/);
  assert.throws(
    () => readBrowserWebPage('https://school.example/notice', JSON.stringify(snapshot)),
    /不支持/,
  );
  assert.throws(
    () => readBrowserWebPage('http://127.0.0.1/', JSON.stringify(snapshot)),
    /不支持本机或内网/,
  );
  for (const input of [
    'http://localhost/',
    'https://www.boxuegu.com.evil.example/matchTrack/detail/?id=10037',
    'https://user:secret@www.boxuegu.com/matchTrack/detail/?id=10037',
    'https://www.boxuegu.com:444/matchTrack/detail/?id=10037',
  ])
    assert.equal(publicTrack(input), undefined);
});

test('browser responses must match the requested track and retain the 4 MiB download limit', async (t) => {
  const source = 'https://www.boxuegu.com/matchTrack/detail/?id=10037';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      code: 200,
      data: { id: 10038, name: '其他赛道', detailContent: notice },
    }),
  );
  await assert.rejects(readBrowserSnapshot(source), /不匹配/);
  t.mock.method(globalThis, 'fetch', async () => new Response('x'.repeat(4 * 1024 * 1024 + 1)));
  await assert.rejects(readBrowserSnapshot(source), /4 MB/);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(readBrowserSnapshot(source), /浏览器也未能读取/);
});

test('Boxuegu matchProcess reports that anonymous reading is unavailable when the public endpoint has no notice', async (t) => {
  t.after(() => mock.restoreAll());
  const calls = network([
    {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 400, message: '该赛道报名已结束' }),
    },
  ]);
  await assert.rejects(
    readWebPage('https://xuexi.boxuegu.com/matchProcess/?id=185275'),
    (error) => {
      assert.ok(error instanceof WebReadError);
      assert.equal(error.code, 'BOXUEGU_LOGIN_REQUIRED');
      assert.match(error.message, /传智杯参赛流程页面/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.hostname, 'gateway.boxuegu.com');
  assert.equal(calls[0].url.pathname, '/portal-marketing/competition/track/detail');
  assert.equal(calls[0].url.searchParams.get('id'), '185275');
});
