import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { NoticeDocument, Workspace } from '../lib/types.ts';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-voice-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;

const { createUserSession, currentUser } = await import('../lib/auth.ts');
const { handleCompetitionRequest } = await import('../lib/competition.ts');
const { extractRules } = await import('../lib/core.ts');
const { seal } = await import('../lib/crypto.ts');
const { mobileGateway } = await import('../lib/mobile.ts');
const { withModel, environmentModel } = await import('../lib/model-runtime.ts');
const { writeSiteSetting } = await import('../lib/site-settings.ts');
const { verifyNoticeSource } = await import('../lib/veracity.ts');
const {
  closeStore,
  deleteWorkspace,
  getWorkspace,
  linkTeamWorkspace,
  query,
  saveWorkspace,
  withOwner,
} = await import('../lib/store.ts');
const { handleVoiceNotes, waitForVoiceTranscriptions, VoiceNoteError } =
  await import('../lib/voice-notes.ts');

const route = 'http://localhost/api/workspaces';
const transcript = '报名截止时间为2027年1月17日。\n\n竞赛报名须提交 PDF 报名表。';
const model = {
  ...environmentModel(),
  apiKey: '',
  asrBaseUrl: 'https://api.openai.com/v1',
  asrModel: 'whisper-1',
  asrApiKey: 'synthetic-asr-key',
};
const wav = Buffer.alloc(46);
wav.write('RIFF', 0);
wav.writeUInt32LE(38, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24);
wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(2, 40);

function recording(bytes: Buffer = wav) {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(bytes)], { type: 'audio/wav' }), 'fixture.wav');
  form.set('title', '会议记录');
  form.set('durationMs', '250');
  return form;
}

function rejected(status: number, code?: string) {
  return (error: unknown) => {
    const err = error as { status: number; code?: string };
    assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    return true;
  };
}

test('meeting recordings use scoped encrypted storage, support retries and add a traceable source', async (t) => {
  t.after(async () => {
    await waitForVoiceTranscriptions();
    await closeStore();
    await rm(directory, { recursive: true, force: true });
  });
  const owner = randomUUID();
  const member = randomUUID();
  const administrator = randomUUID();
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const team = randomUUID();
  const now = new Date().toISOString();
  const official: NoticeDocument = {
    id: randomUUID(),
    name: '通知.pdf',
    path: 'original-fixture',
    mime: 'application/pdf',
    pages: ['报名截止时间为2027年1月15日。'],
    createdAt: now,
    mode: 'text',
  };
  const workspace: Workspace = {
    id: workspaceId,
    title: '演示比赛',
    category: '校园事项',
    createdAt: now,
    updatedAt: now,
    documents: [official],
    fields: extractRules(official).map((field) => ({ ...field, confirmed: true })),
    tasks: [],
    messages: [],
    extractionMode: 'rules',
  };
  assert.ok(workspace.fields.some((field) => field.type === 'date'));
  for (const [id, username] of [
    [owner, 'fixtureOwner'],
    [member, 'fixtureMember'],
    [administrator, 'fixtureAdmin'],
  ]) {
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
      [id, username, id, seal(''), 1, 'unused', Date.now()],
    );
  }
  await writeSiteSetting('installation', { ownerId: administrator, completedAt: Date.now() });
  await withOwner(owner, async () => {
    await saveWorkspace(workspace);
    await saveWorkspace({ ...workspace, id: otherWorkspaceId });
  });
  await query('INSERT INTO teams (id,name,created_by,created_at) VALUES (?,?,?,?)', [
    team,
    '演示队',
    owner,
    Date.now(),
  ]);
  for (const [id, role] of [
    [owner, 'leader'],
    [member, 'member'],
  ]) {
    await query(
      'INSERT INTO team_members (id,team_id,user_id,role,real_name,joined_at) VALUES (?,?,?,?,?,?)',
      [randomUUID(), team, id, role, seal(role), Date.now()],
    );
  }
  await linkTeamWorkspace(team, workspaceId, owner);

  function request(
    method = 'GET',
    parts: string[] = [],
    body?: FormData | Record<string, unknown>,
    actor = owner,
    headers?: HeadersInit,
    id = workspaceId,
  ) {
    const url = [route, id, 'voice-notes', ...parts].join('/');
    return handleVoiceNotes(
      new Request(url, {
        method,
        headers,
        body: body instanceof FormData ? body : JSON.stringify(body),
      }),
      id,
      parts,
      actor,
    );
  }

  await withModel({ ...model, asrApiKey: '' }, async () => {
    await assert.rejects(request('POST', [], recording()), rejected(422, 'ASR_NOT_CONFIGURED'));
    assert.deepEqual((await (await request()).json()).notes, []);
  });

  let response = () => new Response('SYNTHETIC UPSTREAM ERROR', { status: 401 });
  const upstream = t.mock.method(globalThis, 'fetch', async (_url: URL, _init: RequestInit) =>
    response(),
  );
  const qwen = { ...model, asrProtocol: 'qwen-chat' as const };
  await withModel(qwen, async () => {
    await assert.rejects(
      request('POST', [], recording(Buffer.alloc(10 * 1024 * 1024 + 1))),
      (error) =>
        rejected(413, 'VOICE_AUDIO_TOO_LARGE')(error) && /10 MiB/.test((error as Error).message),
    );
    assert.deepEqual((await (await request()).json()).notes, []);
    assert.deepEqual(await readdir(path.join(directory, 'uploads')), []);
    assert.equal(upstream.mock.callCount(), 0);
  });
  await withModel(model, async () => {
    await assert.rejects(
      request('POST', [], recording(Buffer.from('%PDF'))),
      rejected(415, 'VOICE_AUDIO_UNSUPPORTED'),
    );
    await assert.rejects(
      request('POST', [], recording(Buffer.alloc(20 * 1024 * 1024 + 1))),
      rejected(413, 'VOICE_AUDIO_TOO_LARGE'),
    );
    await assert.rejects(
      request('POST', [], recording(), member),
      rejected(403, 'VOICE_NOTE_FORBIDDEN'),
    );
    await assert.rejects(request('GET', [], undefined, administrator), rejected(404));

    const created = await request('POST', [], recording());
    assert.equal(created.status, 201);
    const { note } = await created.json();
    const id: string = note.id;
    assert.equal(note.status, 'pending');
    assert.equal(note.transcript, null);
    assert.equal(note.durationMs, 250);
    assert.equal(note.mime, 'audio/wav');
    assert.ok(!('audioPath' in note));
    await waitForVoiceTranscriptions();
    const failed = (await (await request()).json()).notes[0];
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /认证失败/);
    assert.ok(!failed.error.includes('UPSTREAM'));
    const previousSize = 10 * 1024 * 1024 + 1;
    await query('UPDATE voice_notes SET size=? WHERE id=?', [previousSize, id]);
    await withModel(qwen, async () => {
      await assert.rejects(request('POST', [id, 'retry']), rejected(413, 'VOICE_AUDIO_TOO_LARGE'));
      const saved = (await (await request()).json()).notes[0];
      assert.equal(saved.status, 'failed');
      assert.equal(saved.size, previousSize);
    });
    await query('UPDATE voice_notes SET size=? WHERE id=?', [wav.length, id]);
    await assert.rejects(request('POST', [id, 'apply'], {}), rejected(409, 'VOICE_NOTE_NOT_READY'));
    await query('UPDATE voice_notes SET status=?,updated_at=?,run_id=? WHERE id=?', [
      'transcribing',
      Date.now() - 121_000,
      randomUUID(),
      id,
    ]);
    assert.match((await (await request()).json()).notes[0].error, /已中断/);
    response = () => Response.json({ text: transcript });
    assert.equal((await request('POST', [id, 'retry'])).status, 202);
    await waitForVoiceTranscriptions();
    const [asrUrl, asrInit] = upstream.mock.calls.at(-1)!.arguments;
    assert.equal(asrUrl.toString(), 'https://api.openai.com/v1/audio/transcriptions');
    assert.ok(asrInit?.body instanceof FormData);
    const form = asrInit.body;
    assert.equal(form.get('model'), 'whisper-1');
    assert.equal(form.get('language'), 'zh');
    assert.equal(form.get('response_format'), 'json');
    assert.deepEqual(Buffer.from(await (form.get('file') as File).arrayBuffer()), wav);

    const [stored] = await query('SELECT title,transcript,audio_path FROM voice_notes WHERE id=?', [
      id,
    ]);
    assert.notEqual(stored.title, '会议记录');
    assert.notEqual(stored.transcript, transcript);
    const filename = path.join(directory, 'uploads', String(stored.audio_path));
    assert.notDeepEqual(await readFile(filename), wav);
    const { notes } = await (await request('GET', [], undefined, member)).json();
    assert.equal(notes[0].status, 'ready');
    assert.equal(notes[0].transcript, transcript);
    await assert.rejects(
      request('PATCH', [id], { title: '修改' }, member),
      rejected(403, 'VOICE_NOTE_FORBIDDEN'),
    );
    await assert.rejects(request('GET', [id, 'audio'], undefined, administrator), rejected(404));
    await assert.rejects(
      request('GET', [id, 'audio'], undefined, owner, {}, otherWorkspaceId),
      rejected(404),
    );
    const audio = await request('GET', [id, 'audio'], undefined, member, { range: 'bytes=8-11' });
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get('content-range'), 'bytes 8-11/46');
    assert.equal(audio.headers.get('content-type'), 'audio/wav');
    assert.equal(audio.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await audio.arrayBuffer()), wav.subarray(8, 12));
    assert.equal(
      (await request('GET', [id, 'audio'], undefined, member, { range: 'bytes=80-' })).status,
      416,
    );

    const session = await createUserSession(owner, new Request(route));
    const token = /^zhiqi_session=([a-f0-9]{64})/.exec(session)![1];
    const mobile = mobileGateway(async (forwarded, { params }) => {
      const { parts } = await params;
      const user = await currentUser(forwarded);
      if (!user) return new Response(null, { status: 401 });
      try {
        return await handleVoiceNotes(forwarded, parts[1], parts.slice(3), user.id);
      } catch (error) {
        if (error instanceof VoiceNoteError)
          return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    });
    const mobileRequest = (parts: string[], options?: RequestInit) =>
      mobile(new Request('http://localhost/api/mobile/' + parts.join('/'), options), {
        params: Promise.resolve({ parts }),
      });
    const mobileParts = ['workspaces', workspaceId, 'voice-notes', id];
    assert.equal(
      (await mobileRequest(mobileParts.slice(0, 3), { headers: { cookie: session } })).status,
      401,
    );
    assert.equal((await mobileRequest([...mobileParts, 'not-allowed'])).status, 404);
    assert.equal((await mobileRequest(mobileParts, { method: 'PATCH' })).status, 400);
    const audioFromMobile = await mobileRequest([...mobileParts, 'audio'], {
      headers: { authorization: 'Bearer ' + token },
    });
    assert.deepEqual(Buffer.from(await audioFromMobile.arrayBuffer()), wav);
    const edited = await mobileRequest(mobileParts, {
      method: 'POST',
      headers: { 'x-zhiqi-method': 'PATCH', authorization: 'Bearer ' + token },
      body: JSON.stringify({ title: '会后补充' }),
    });
    assert.equal((await edited.json()).note.title, '会后补充');

    const applied = await (await request('POST', [id, 'apply'], { transcript })).json();
    const supplement = applied.workspace.documents[1];
    assert.equal(applied.note.appliedDocumentId, supplement.id);
    assert.equal(supplement.name, '会议速记 · 会后补充');
    assert.equal(supplement.sourceKind, 'meeting-note');
    assert.equal(supplement.hasOriginalFile, false);
    assert.equal(applied.workspace.documents[0].path, '');
    assert.equal(applied.workspace.membershipRole, 'leader');
    assert.match(applied.warning, /日期存在差异/);
    const officialDate = applied.workspace.fields.find(
      (field: Workspace['fields'][number]) =>
        field.type === 'date' && field.source.documentId === official.id,
    );
    assert.equal(officialDate.confirmed, true);
    const meetingFields = applied.workspace.fields.filter(
      (field: Workspace['fields'][number]) => field.source.documentId === supplement.id,
    );
    assert.ok(meetingFields.some((field: Workspace['fields'][number]) => field.type === 'date'));
    assert.ok(
      meetingFields.some((field: Workspace['fields'][number]) => field.type === 'material'),
    );
    for (const field of meetingFields) {
      assert.equal(field.confirmed, false);
      assert.ok(supplement.pages[field.source.page - 1].includes(field.source.quote));
    }
    const saved = await withOwner(owner, () => getWorkspace(workspaceId));
    assert.deepEqual(saved.documents[0], official);
    const verification = await verifyNoticeSource(saved, supplement.id);
    assert.equal(verification.verdict, 'unverified');
    assert.equal(verification.evidence[0].code, 'meeting_note_only');
    const competitionRequest = (parts: string[], body: Record<string, unknown>) =>
      handleCompetitionRequest(
        new Request('http://localhost/api/' + parts.join('/'), {
          method: 'POST',
          body: JSON.stringify(body),
        }),
        parts,
        owner,
      );
    await writeSiteSetting('installation', { ownerId: owner, completedAt: Date.now() });
    const createdCompetition = await competitionRequest(['competitions'], { name: '速记发布边界' });
    assert.equal(createdCompetition?.status, 201);
    const { competition } = await createdCompetition!.json();
    const publication = await competitionRequest(['teacher', 'notices'], {
      competitionId: competition.id,
      workspaceId,
      title: '独立通知原文',
    });
    assert.equal(publication?.status, 422);
    assert.match((await publication!.json()).error, /会议速记仅用于补充事项要求/);
    const duplicate = await (await request('POST', [id, 'apply'], {})).json();
    assert.equal(duplicate.workspace.documents.length, 2);
    await assert.rejects(request('DELETE', [id]), rejected(409, 'VOICE_NOTE_APPLIED'));

    const second = (await (await request('POST', [], recording())).json()).note;
    await waitForVoiceTranscriptions();
    const [secondFile] = await query('SELECT audio_path FROM voice_notes WHERE id=?', [second.id]);
    assert.equal((await request('DELETE', [second.id])).status, 200);
    await assert.rejects(readFile(path.join(directory, 'uploads', String(secondFile.audio_path))), {
      code: 'ENOENT',
    });
    await query('UPDATE team_members SET role=? WHERE team_id=? AND user_id=?', [
      'member',
      team,
      owner,
    ]);
    await query('UPDATE team_members SET role=? WHERE team_id=? AND user_id=?', [
      'leader',
      team,
      member,
    ]);
    await assert.rejects(request('DELETE', [id]), rejected(403, 'VOICE_NOTE_FORBIDDEN'));
    await assert.rejects(
      request('DELETE', [id], undefined, member),
      rejected(409, 'VOICE_NOTE_APPLIED'),
    );
    await query('DELETE FROM team_members WHERE team_id=? AND user_id=?', [team, owner]);
    await assert.rejects(request('GET', [id, 'audio']), rejected(404));
    await withOwner(owner, () => deleteWorkspace(workspaceId));
    assert.deepEqual(await query('SELECT id FROM voice_notes'), []);
    await assert.rejects(readFile(filename), { code: 'ENOENT' });
  });
});
