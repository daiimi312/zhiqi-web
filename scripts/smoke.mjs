import assert from 'node:assert/strict';

const base = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
let cookie = '';
async function request(route, method = 'GET', body) {
  const response = await fetch(`${base}/api/${route}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  if (route === 'auth/login' && response.ok)
    cookie = response.headers.get('set-cookie')?.split(';')[0] || '';
  return response;
}
const config = await (await request('status')).json();
if (config.auth) {
  assert.ok(
    process.env.TEST_USERNAME && process.env.TEST_PASSWORD,
    'Set TEST_USERNAME and TEST_PASSWORD to run account smoke tests',
  );
  assert.equal(
    (
      await request('auth/login', 'POST', {
        identifier: process.env.TEST_USERNAME,
        password: process.env.TEST_PASSWORD,
      })
    ).status,
    200,
  );
}
let id;
try {
  // 验收沿用正式导入流程，不依赖产品中的预置资料。
  assert.equal((await request('workspaces', 'POST', { demo: true })).status, 400);
  const created = await request('workspaces', 'POST', { title: '接口验收事项' });
  assert.equal(created.status, 201);
  let workspace = await created.json();
  id = workspace.id;
  assert.equal(workspace.documents.length, 0);
  const initial = new FormData();
  initial.set('name', '接口验收通知');
  initial.set(
    'text',
    '接口验收通知\n报名截止：2026年11月18日。\n材料要求：提交项目介绍文档和代码仓库链接。',
  );
  const imported = await request(`workspaces/${id}/documents`, 'POST', initial);
  assert.equal(imported.status, 200, await imported.clone().text());
  workspace = await imported.json();
  assert.equal(workspace.documents.length, 1);
  assert.ok(
    workspace.fields.every((field) =>
      workspace.documents[0].pages[field.source.page - 1].includes(field.source.quote),
    ),
  );
  workspace = await (await request(`workspaces/${id}/tasks`, 'POST', {})).json();
  const count = workspace.tasks.length;
  assert.ok(count > 0);
  workspace = await (await request(`workspaces/${id}/tasks`, 'POST', {})).json();
  assert.equal(workspace.tasks.length, count);
  assert.equal((await request(`workspaces/${id}/calendar`)).status, 400);
  workspace = await (await request(`workspaces/${id}/confirm-tasks`, 'POST', {})).json();
  assert.ok(workspace.tasks.every((task) => task.confirmed));
  const exported = await request(`workspaces/${id}/calendar`);
  assert.equal(exported.status, 200);
  assert.ok((await exported.text()).includes('BEGIN:VCALENDAR'));
  const task = workspace.tasks[0];
  workspace = await (
    await request(`workspaces/${id}/tasks/${task.id}`, 'PATCH', {
      status: 'done',
      date: '2026-11-17',
    })
  ).json();
  assert.equal(workspace.tasks.find((item) => item.id === task.id).status, 'done');
  workspace = await (
    await request(`workspaces/${id}/ask`, 'POST', { question: '宇宙飞船燃料' })
  ).json();
  assert.ok(workspace.messages.at(-1).text.includes('未找到'));
  const form = new FormData();
  form.set('text', '补充通知\n作品提交截止：2026年11月19日。\n材料要求：补交项目介绍文档。');
  form.set('name', '接口测试补充通知');
  const upload = await request(`workspaces/${id}/documents`, 'POST', form);
  assert.equal(upload.status, 200, await upload.clone().text());
  workspace = await upload.json();
  assert.equal(workspace.documents.length, 2);
  assert.equal(workspace.tasks.find((item) => item.id === task.id).status, 'done');
  const duplicate = await request(`workspaces/${id}/documents`, 'POST', form);
  assert.equal(duplicate.status, 400);
  const file = await request(`workspaces/${id}/files/${workspace.documents[1].id}`);
  assert.ok((await file.text()).includes('2026年11月19日'));
  console.log(
    'PASS: authentication, source references, task idempotency, confirmation, calendar, edits, unknown questions, upload, duplicate protection, file retrieval',
  );
} finally {
  if (id) assert.equal((await request(`workspaces/${id}`, 'DELETE')).status, 200);
}
