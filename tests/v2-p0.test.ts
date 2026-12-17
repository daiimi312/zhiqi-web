import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Workspace } from '../lib/types.ts';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-v2-p0-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;

const { withOwner, closeStore } = await import('../lib/store.ts');
const {
  getMaterialsPayload,
  markMaterialRemindersRead,
  readMaterialFile,
  sweepMaterialReminders,
  syncMaterials,
  updateMaterialStatus,
  uploadMaterialFile,
} = await import('../lib/remind.ts');
const { verifyNoticeSource } = await import('../lib/veracity.ts');
const { listMaterials } = await import('../lib/v2-store.ts');

function fixtureWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const documentId = 'a'.repeat(64);
  return {
    id: randomUUID(),
    title: '测试事项',
    category: '比赛通知',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    documents: [
      {
        id: documentId,
        name: '通知截图.png',
        mime: 'image/png',
        path: '',
        pages: ['报名需提交材料'],
        createdAt: '2026-01-01T00:00:00.000Z',
        mode: 'ocr',
      },
    ],
    fields: [
      {
        id: randomUUID(),
        type: 'material',
        label: '报名表',
        value: '需提交 PDF 报名表，命名为 {studentId}-form.pdf，提交2份。',
        source: {
          documentId,
          name: '通知截图.png',
          page: 1,
          quote: '需提交 PDF 报名表',
        },
        confirmed: true,
      },
      {
        id: randomUUID(),
        type: 'date',
        label: '材料提交截止日期',
        value: '材料提交截止日期为 2026年1月4日',
        date: '2026-01-04',
        source: {
          documentId,
          name: '通知截图.png',
          page: 1,
          quote: '材料提交截止日期为 2026年1月4日',
        },
        confirmed: true,
      },
    ],
    tasks: [],
    messages: [],
    extractionMode: 'rules',
    ...overrides,
  };
}

test('verification never calls unlinked screenshots official and never downgrades read failures', async () => {
  const workspace = fixtureWorkspace();
  const screenshot = await verifyNoticeSource(workspace, workspace.documents[0].id);
  assert.equal(screenshot.verdict, 'unverified');
  assert.equal(screenshot.evidence[0].code, 'screenshot_only');

  workspace.documents[0].url = 'https://official.example.edu.cn/notice';
  const official = await verifyNoticeSource(workspace, workspace.documents[0].id, {
    officialSources: [{ domain: 'example.edu.cn', organizations: ['示例大学'] }],
    now: new Date('2025-12-31T00:00:00.000Z'),
    reader: async (url) => ({
      title: '学校报名通知',
      text: '主办单位：示例大学。联系人：teacher@example.edu.cn。报名截止日期为2026年1月4日。',
      url,
      fetchedAt: '2025-12-31T00:00:00.000Z',
      retrieval: 'server',
    }),
  });
  assert.equal(official.verdict, 'official');
  assert.ok(official.evidence.some((entry) => entry.code === 'organization_domain_match'));

  const risk = await verifyNoticeSource(workspace, workspace.documents[0].id, {
    officialSources: [{ domain: 'example.edu.cn', organizations: ['示例大学'] }],
    reader: async (url) => ({
      title: '报名通知',
      text: '主办单位：示例大学。报名费请转账至个人微信账户。',
      url,
      fetchedAt: '2025-12-31T00:00:00.000Z',
      retrieval: 'server',
    }),
  });
  assert.equal(risk.verdict, 'risk');

  const incomplete = await verifyNoticeSource(workspace, workspace.documents[0].id, {
    reader: async () => {
      throw new Error('network unavailable');
    },
  });
  assert.equal(incomplete.verdict, 'incomplete');
  assert.equal(incomplete.evidence[0].code, 'source_unavailable');
});

test('materials are scoped by owner, detect attachment gaps, and protect uploaded bytes', async () => {
  const workspace = fixtureWorkspace();
  let materialId = '';
  let fileId = '';
  let storageName = '';
  await withOwner('owner-one', async () => {
    const now = new Date('2026-01-01T17:00:00.000Z');
    const first = await getMaterialsPayload(workspace, now);
    assert.equal(first.items.length, 1);
    const material = first.items[0];
    materialId = material.id;
    assert.deepEqual(material.gapReasons, ['required_not_ready']);
    assert.deepEqual(material.reminders.stagesSent, ['t3']);
    assert.equal(first.summary.unreadReminderCount, 1);

    await markMaterialRemindersRead(workspace.id, material.id);
    const read = await getMaterialsPayload(workspace, now);
    assert.equal(read.summary.unreadReminderCount, 0);
    const readUpdatedAt = (await listMaterials(workspace.id))[0].updatedAt;
    await getMaterialsPayload(workspace, new Date(now.getTime() + 5000));
    assert.equal((await listMaterials(workspace.id))[0].updatedAt, readUpdatedAt);

    await updateMaterialStatus(workspace, material.id, 'preparing');
    await updateMaterialStatus(workspace, material.id, undefined, '2026-01-02');
    assert.deepEqual(await sweepMaterialReminders(now), {
      scanned: 1,
      created: 1,
    });
    const t1 = await getMaterialsPayload(workspace, now);
    assert.deepEqual(t1.items[0].reminders.stagesSent, ['t3', 't1']);
    await markMaterialRemindersRead(workspace.id, material.id);
    const form = new FormData();
    const jpg = new File([Uint8Array.from([0xff, 0xd8, 0xff, 0x00])], 'wrong.jpg', {
      type: 'image/jpeg',
    });
    form.set('file', jpg);
    const uploaded = await uploadMaterialFile(workspace, material.id, form);
    fileId = uploaded.files[0].id;
    storageName = uploaded.files[0].storageName;
    assert.ok(uploaded.files[0].storageName);

    const payload = await getMaterialsPayload(workspace, now);
    const view = payload.items[0];
    assert.ok(view.gapReasons.includes('required_not_ready'));
    assert.ok(view.gapReasons.includes('format_mismatch'));
    assert.ok(view.gapReasons.includes('filename_mismatch'));
    assert.ok(view.gapReasons.includes('copies_insufficient'));
    assert.equal(JSON.stringify(view).includes('storageName'), false);
    assert.equal(
      view.files[0].downloadUrl,
      `/api/workspaces/${workspace.id}/materials/${materialId}/files/${fileId}`,
    );

    const downloaded = await readMaterialFile(workspace.id, materialId, fileId);
    assert.equal(downloaded.bytes.toString('hex'), 'ffd8ff00');
    const ciphertext = await readFile(path.join(directory, 'uploads', storageName), 'utf8');
    assert.match(ciphertext, /^v1\./);
    assert.equal(ciphertext.includes('ffd8ff00'), false);
    await assert.doesNotReject(access(path.join(directory, 'uploads', storageName)));
    workspace.fields = workspace.fields.filter((field) => field.type !== 'material');
    await syncMaterials(workspace);
    assert.equal((await listMaterials(workspace.id)).length, 0);
    await assert.rejects(access(path.join(directory, 'uploads', storageName)));
  });

  await withOwner('owner-two', async () => {
    assert.equal(await listMaterials(workspace.id).then((rows) => rows.length), 0);
    await assert.rejects(readMaterialFile(workspace.id, materialId, fileId), /材料不存在/);
  });
});

test('material upload rejects unsupported and oversized files', async () => {
  const workspace = fixtureWorkspace();
  await withOwner('owner-upload', async () => {
    const item = (await getMaterialsPayload(workspace)).items[0];
    const bad = new FormData();
    bad.set('file', new File(['not a pdf'], 'payload.exe'));
    await assert.rejects(uploadMaterialFile(workspace, item.id, bad), /只支持/);
    const large = new FormData();
    large.set('file', new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'large.pdf'));
    await assert.rejects(uploadMaterialFile(workspace, item.id, large), /20 MB/);
  });
  await closeStore();
  await rm(directory, { recursive: true, force: true });
});
