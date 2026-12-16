import assert from 'node:assert/strict';

// 检查目标由环境指定，默认只连接本机网站。
const base = process.env.TEST_BASE_URL || 'http://127.0.0.1:3000';
// 本次检查会话只保存在进程内，不写入文件。
let cookie = '';
// 统一携带本次测试账号 Cookie，并按请求体类型设置编码。
async function request(route, method = 'GET', body) {
  // 调用实际业务接口，不能绕过服务器权限检查。
  const response = await fetch(`${base}/api/${route}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  // 只有登录成功才保存服务器返回的会话 Cookie。
  if (route === 'auth/login' && response.ok)
    cookie = response.headers.get('set-cookie')?.split(';')[0] || '';
  // 保留原始响应供每个检查断言状态和内容。
  return response;
}
// 先检查目标站是否需要登录，再决定使用明确提供的测试账号。
const config = await (await request('status')).json();
// 没有有效会话时必须提供测试凭据，不创建默认账号。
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
// 记录本次创建的临时事项，finally 中只清理它。
let id;
try {
  // 验收沿用正式导入流程，不依赖产品中的预置资料。
  // 验证产品不再接受创建预置演示资料的参数。
  assert.equal((await request('workspaces', 'POST', { demo: true })).status, 400);
  // 通过正常业务入口创建独立测试事项。
  const created = await request('workspaces', 'POST', {
    title: '接口验收事项',
  });
  assert.equal(created.status, 201);
  // 后续检查只在本次事项内进行，不改账号原有事项。
  let workspace = await created.json();
  // 保存实际服务器生成的 ID，用于最终清理。
  id = workspace.id;
  assert.equal(workspace.documents.length, 0);
  // 构造明确的合成通知作为导入输入。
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
  // 记录首次生成数量，检查再次生成不会重复添加。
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
  // 选择本次测试事项里的一项任务验证编辑与完成状态。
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
  // 补充通知用第二个独立表单，检查新增原文不会重置旧任务。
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
  // 无论中途通过或失败，都删除本次合成测试事项。
  if (id) assert.equal((await request(`workspaces/${id}`, 'DELETE')).status, 200);
}
