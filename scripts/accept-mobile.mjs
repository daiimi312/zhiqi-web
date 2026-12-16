// 对真实 HTTPS 接口执行闭环验收，只创建并清理本次生成的合成事项。
// 用法：TEST_BASE_URL=... TEST_USERNAME=... TEST_PASSWORD=... node --experimental-strip-types scripts/accept-mobile.mjs 报告.json
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { textPdf } from '../tests/fixtures/pdf.ts';

const base = process.env.TEST_BASE_URL;
assert.ok(base && new URL(base).protocol === 'https:', '请指定实际 HTTPS 地址');
assert.ok(process.env.TEST_USERNAME && process.env.TEST_PASSWORD, '请通过环境变量提供测试凭据');
const report = {
  checkedAt: new Date().toISOString(),
  base,
  checks: [],
  cleanup: [],
};
const created = [];
let token = '';
async function call(path, method = 'GET', body, headers = {}, mobile = true) {
  return fetch(`${base}/api/${mobile ? 'mobile/' : ''}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });
}
async function json(path, method = 'GET', body, headers = {}, mobile = true) {
  const response = await call(path, method, body, headers, mobile);
  assert.ok(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}
async function check(name, action) {
  const start = Date.now();
  try {
    const evidence = await action();
    report.checks.push({
      name,
      passed: true,
      milliseconds: Date.now() - start,
      ...evidence,
    });
    console.log('PASS', name);
  } catch (error) {
    // 不记录原始 HTTP 响应或登录对象，报告只保留安全的断言消息。
    report.checks.push({ name, passed: false, error: error.message });
    console.log('FAIL', name, error.message);
    process.exitCode = 1;
  }
}
async function importNotice(kind) {
  const item = await json('workspaces', 'POST', {
    title: `临时验收-${kind}-${Date.now()}`,
  });
  created.push(item.id);
  let body;
  if (kind === 'PDF') {
    body = new FormData();
    body.set(
      'file',
      new Blob(
        [
          textPdf([
            [
              'Synthetic campus notice. Registration deadline: 2026-12-20.',
              'Materials required: project document and source code.',
              'Each team must have 1 to 3 students from the same school.',
            ],
          ]),
        ],
        { type: 'application/pdf' },
      ),
      'synthetic-notice.pdf',
    );
  } else if (kind === 'URL') body = { url: 'https://www.boxuegu.com/matchTrack/detail/?id=10038' };
  else
    body = {
      name: '合成校园通知',
      text: '校园创新活动通知\n参赛对象：全日制在校学生，同校组队，每队1至3人。\n报名截止：2026年12月20日。\n材料要求：提交项目说明文档和源代码。',
    };
  const job = await json(`workspaces/${item.id}/imports`, 'POST', body);
  const end = Date.now() + 180000;
  let state;
  do {
    state = await json(`workspaces/${item.id}/imports/${job.id}`);
    if (state.state === 'done' || state.state === 'error') break;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  } while (Date.now() < end);
  assert.equal(state.state, 'done', `${kind} 后台整理未完成`);
  const full = await json(`workspaces/${item.id}`);
  assert.equal(full.documents.length, 1);
  assert.ok(full.documents[0].pageCount > 0);
  assert.ok(full.fields.length > 0);
  for (const field of full.fields) {
    const page = await json(
      `workspaces/${item.id}/pages/${field.source.documentId}?page=${field.source.page}`,
    );
    assert.ok(page.text.includes(field.source.quote), '要求引用无法定位到原文');
  }
  return full;
}
try {
  await check('未登录不能读取事项', async () => {
    assert.equal((await call('workspaces')).status, 401);
  });
  await check('用户名密码登录并获取原生会话', async () => {
    const credentials = await json('auth/login', 'POST', {
      identifier: process.env.TEST_USERNAME,
      password: process.env.TEST_PASSWORD,
    });
    assert.match(credentials.token, /^[a-f\d]{64}$/);
    token = credentials.token;
  });
  assert.ok(token, '登录未成功，停止后续检查');
  await check('跨站来源和管理员配置接口被拒绝', async () => {
    assert.equal(
      (
        await call('workspaces', 'GET', undefined, {
          Origin: 'https://foreign.example',
        })
      ).status,
      403,
    );
    assert.equal((await call('settings/model')).status, 404);
  });
  for (const kind of ['文字', 'PDF', 'URL']) {
    await check(`${kind}导入、后台整理与原文引用`, async () => {
      const item = await importNotice(kind);
      if (kind === '文字') {
        await check('网页与小程序读取同一事项', async () => {
          const web = await json(
            `workspaces/${item.id}`,
            'GET',
            undefined,
            {
              Cookie: `zhiqi_session=${token}`,
            },
            false,
          );
          assert.equal(web.id, item.id);
          assert.equal(web.documents.length, 1);
        });
        await check('资格核对返回可追溯结论', async () => {
          const checked = await json(`workspaces/${item.id}/eligibility`, 'POST', {});
          assert.ok(checked.eligibility);
          assert.ok(checked.eligibility.groups.length > 0);
        });
        await check('问答包含原文引用', async () => {
          const answered = await json(`workspaces/${item.id}/ask`, 'POST', {
            question: '需要提交哪些材料？',
          });
          const answer = answered.messages.at(-1);
          assert.equal(answer.role, 'assistant');
          assert.ok(answer.sources?.length > 0);
          assert.ok(/文档|源代码/.test(answer.text));
          return { mode: answer.mode, sources: answer.sources.length };
        });
        await check('生成待办、保存确认、完成任务与重复生成去重', async () => {
          const draft = await json(`workspaces/${item.id}/tasks`, 'POST', {});
          assert.ok(draft.tasks.length > 0);
          const repeated = await json(`workspaces/${item.id}/tasks`, 'POST', {});
          assert.equal(repeated.tasks.length, draft.tasks.length);
          await json(`workspaces/${item.id}/confirm-tasks`, 'POST', {});
          const changed = await json(
            `workspaces/${item.id}/tasks/${draft.tasks[0].id}`,
            'POST',
            { status: 'done' },
            { 'X-Zhiqi-Method': 'PATCH' },
          );
          assert.equal(changed.tasks.find((task) => task.id === draft.tasks[0].id).status, 'done');
        });
      }
      return {
        documents: item.documents.length,
        fields: item.fields.length,
        extractionMode: item.extractionMode,
        warning: item.analysisWarning || null,
      };
    });
  }
} finally {
  // 清理范围只来自本次 POST 返回的 ID，不按名称批量删除，不读取其他账号资料。
  for (const id of created) {
    try {
      assert.equal((await call(`workspaces/${id}`, 'DELETE')).status, 200);
      assert.equal((await call(`workspaces/${id}`)).status, 404);
      report.cleanup.push({ deleted: true });
    } catch {
      report.cleanup.push({ deleted: false, workspaceId: id });
      process.exitCode = 1;
    }
  }
  if (token) await call('auth/logout', 'POST', {}).catch(() => undefined);
  await writeFile(
    process.argv[2] || '/tmp/zhiqi-live-mobile.json',
    JSON.stringify(report, null, 2) + '\n',
  );
}
