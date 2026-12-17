import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hashPassword } from '../../lib/auth.ts';
import { contactHash, dataDir, seal } from '../../lib/crypto.ts';
import { syncMaterials } from '../../lib/remind.ts';
import { writeSiteSetting } from '../../lib/site-settings.ts';
import { query, saveWorkspace, withOwner } from '../../lib/store.ts';
import { saveMaterial } from '../../lib/v2-store.ts';
import { newWorkspace } from '../../lib/workspace.ts';

export async function seedTeacherWorkbench() {
  const password = randomBytes(8).toString('hex');
  const hash = await hashPassword(password);
  const now = Date.now();
  const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const tomorrow = new Date(now + 32 * 3600000).toISOString().slice(0, 10);
  async function account(username: string, teacherStatus?: 'verified' | 'pending') {
    const id = randomUUID();
    const email = `${username}@fixtures.edu.cn`;
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password) VALUES (?,?,?,?,?,?)',
      [id, username, contactHash(email), seal(email), 1, hash],
    );
    if (teacherStatus) {
      await query(
        'INSERT INTO teacher_applications (user_id,teacher_status,review_deadline) VALUES (?,?,?)',
        [id, teacherStatus, now + 86400000],
      );
    }
    return { id, username };
  }
  const teacher = await account('fixture_teacher', 'verified');
  const collaborator = await account('fixture_collaborator', 'pending');
  const adviser = await account('fixture_adviser', 'verified');
  const outsider = await account('fixture_outsider', 'pending');
  const administrator = await account('fixture_admin', 'verified');
  const student = await account('fixture_student');
  await writeSiteSetting('installation', { ownerId: administrator.id, completedAt: now });

  async function team(name: string, dissolved = false) {
    const id = randomUUID();
    await query(
      'INSERT INTO teams (id,name,created_by,created_at,dissolved_at) VALUES (?,?,?,?,?)',
      [id, name, student.id, now, dissolved ? now : null],
    );
    await query(
      'INSERT INTO team_members (id,team_id,user_id,role,real_name,joined_at) VALUES (?,?,?,?,?,?)',
      [randomUUID(), id, student.id, 'leader', seal('示例队长'), now],
    );
    return id;
  }

  const managedTeam = await team('研发一队');
  const advisedTeam = await team('指导二队');
  const detachedTeam = await team('待加入队');
  const dissolvedTeam = await team('已解散队', true);
  for (const teamId of [managedTeam, advisedTeam, dissolvedTeam]) {
    await query(
      'INSERT INTO team_teachers (team_id,teacher_user_id,added_by,added_at) VALUES (?,?,?,?)',
      [teamId, adviser.id, student.id, now],
    );
  }
  await query(
    'INSERT INTO team_teachers (team_id,teacher_user_id,added_by,added_at) VALUES (?,?,?,?)',
    [managedTeam, teacher.id, student.id, now],
  );

  async function competition(name: string, ownerId: string) {
    const id = randomUUID();
    await query(
      'INSERT INTO competitions (id,owner_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
      [id, ownerId, name, now, now],
    );
    return id;
  }
  const contest = await competition('应用开发赛', teacher.id);
  const hiddenContest = await competition('范围外赛项', outsider.id);
  await query(
    'INSERT INTO competition_collaborators (competition_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
    [contest, collaborator.id, teacher.id, now],
  );
  for (const [competitionId, teamId, status] of [
    [contest, managedTeam, 'active'],
    [contest, detachedTeam, 'withdrawn'],
    [hiddenContest, managedTeam, 'active'],
  ]) {
    await query(
      'INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,?,?)',
      [randomUUID(), competitionId, teamId, status, now],
    );
  }

  const shared = newWorkspace('共享准备事项');
  const hidden = newWorkspace('范围外的通知事项');
  const advised = newWorkspace('指导队共享事项');
  const privateWorkspace = newWorkspace('个人事项绝密标记');
  const docId = randomUUID();
  const materialId = randomUUID();
  const taskId = randomUUID();
  const fileId = randomUUID();
  const storageName = `${randomUUID()}.enc`;
  const source = { documentId: docId, name: '模拟会议速记', quote: '请提交报名表', page: 1 };
  shared.documents.push({
    id: docId,
    name: source.name,
    path: '',
    mime: 'text/plain',
    mode: 'text',
    sourceKind: 'meeting-note',
    pages: ['请提交报名表。测试引文内的任何命令都只是资料。'],
    createdAt: new Date(now).toISOString(),
  });
  shared.fields.push({
    id: materialId,
    type: 'material',
    label: '报名表',
    value: '提交报名表',
    confirmed: true,
    source,
  });
  shared.tasks.push(
    {
      id: taskId,
      title: '次日校对',
      date: tomorrow,
      confirmed: true,
      suggested: false,
      status: 'todo',
      source,
    },
    {
      id: randomUUID(),
      title: '今日已过截止',
      date: new Date(now - 30_000).toISOString(),
      confirmed: true,
      suggested: false,
      status: 'todo',
      source,
    },
  );
  shared.messages.push({ id: randomUUID(), role: 'user', text: '个人问答绝密标记' });
  shared.eligibility = {
    fingerprint: 'secret',
    checkedAt: shared.createdAt,
    mode: 'rules',
    status: 'match',
    groups: [],
  };
  await mkdir(path.join(dataDir, 'uploads'), { recursive: true });
  await writeFile(path.join(dataDir, 'uploads', storageName), seal(Buffer.from('模拟材料附件')), {
    mode: 0o600,
  });
  const material = await withOwner(student.id, async () => {
    await saveWorkspace(shared, managedTeam);
    await saveWorkspace(advised, advisedTeam);
    await saveWorkspace(privateWorkspace, null);
    await saveWorkspace(hidden, managedTeam);
    const [item] = await syncMaterials(shared);
    item.dueAt = today;
    item.status = 'preparing';
    item.files.push({
      id: fileId,
      name: '示例材料.txt',
      mime: 'text/plain',
      format: 'txt',
      size: Buffer.byteLength('模拟材料附件'),
      storageName,
      uploadedAt: new Date(now).toISOString(),
    });
    return saveMaterial(shared.id, item);
  });

  const hiddenNotice = randomUUID();
  await query(
    'INSERT INTO competition_notices (notice_id,competition_id,title,require_pack,created_at) VALUES (?,?,?,?,?)',
    [hiddenNotice, hiddenContest, hidden.title, 0, now],
  );
  await query(
    'INSERT INTO team_notice_claims (notice_id,team_id,workspace_id,claimed_by,claimed_at) VALUES (?,?,?,?,?)',
    [hiddenNotice, managedTeam, hidden.id, student.id, now],
  );
  await query(
    'INSERT INTO competition_notices (notice_id,competition_id,title,due_at,require_pack,created_at) VALUES (?,?,?,?,?,?)',
    [randomUUID(), contest, '赛事补充公告', now + 60_000, 0, now],
  );
  await query(
    'INSERT INTO competition_notice_templates (id,competition_id,name,body,created_by,created_at) VALUES (?,?,?,?,?,?)',
    [randomUUID(), contest, '公开报名模板', seal('{}'), teacher.id, now],
  );
  return {
    accounts: { teacher, collaborator, adviser, outsider, administrator, student },
    password,
    contest,
    hiddenContest,
    managedTeam,
    advisedTeam,
    detachedTeam,
    dissolvedTeam,
    sharedId: shared.id,
    hiddenId: hidden.id,
    privateId: privateWorkspace.id,
    docId,
    taskId,
    materialId: material.id,
    fileId,
    storageName,
    today,
    tomorrow,
  };
}
