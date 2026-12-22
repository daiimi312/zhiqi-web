import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readJson } from './api-errors.ts';
import {
  competitionManagerParams,
  managesCompetition,
  syncAdvisedCompetitions,
} from './advised-competitions.ts';
import { rateLimit } from './auth.ts';
import { submissionVersions } from './competition.ts';
import { dataDir, unseal } from './crypto.ts';
import { isSiteAdministrator } from './installation.ts';
import { chatRequest, serviceFailure } from './llm.ts';
import { modelConfigured } from './model-runtime.ts';
import { listNoticeTemplates, listTeacherNotices } from './p1.ts';
import { readMaterialFile, readMaterialsPayload } from './remind.ts';
import { decodeWorkspace, query, transaction, withOwner } from './store.ts';
import { requireTeacher, TeacherAuthError } from './teacher-auth.ts';
import { parseRosterQuestion, answerRoster } from './teacher-roster-answer.ts';
import type { NoticeDocument, Source, Workspace } from './types.ts';
import { disambiguate, visibleMember } from './account-identity.ts';
import { approvedAvatarIdFor, avatarUrl } from './avatar-store.ts';

const advisesTeam = (alias: string) =>
  `EXISTS (SELECT 1 FROM team_teachers tt WHERE tt.team_id=${alias}.id AND tt.teacher_user_id=?)`;
const availableTeam = (alias: string) =>
  `${alias}.dissolved_at IS NULL AND (${advisesTeam(alias)} OR EXISTS (
    SELECT 1 FROM competition_teams ct INNER JOIN competitions c ON c.id=ct.competition_id
    WHERE ct.team_id=${alias}.id AND ct.status='active' AND ${managesCompetition('c')}))`;

const noStore = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const json = (body: unknown) => Response.json(body, { headers: noStore });
const denied = () => new TeacherAuthError('队伍或共享事项不存在，或访问权限已变更', 404);
const iso = (value: unknown) => (value == null ? null : new Date(Number(value)).toISOString());

async function requireWorkbench(userId: string) {
  if (await isSiteAdministrator(userId))
    throw new TeacherAuthError('请使用教师账号访问教师工作台', 403);
  await requireTeacher(userId);
}

async function listTeams(userId: string, roster = false) {
  const managerParams = competitionManagerParams(userId);
  const rows = await query(
    `SELECT t.id,t.name,CASE WHEN ${advisesTeam('t')} THEN 1 ELSE 0 END AS advised,
       c.id AS competition_id,c.name AS competition_name
     FROM teams t
     LEFT JOIN competition_teams ct ON ct.team_id=t.id AND ct.status='active'
     LEFT JOIN competitions c ON c.id=ct.competition_id
       AND (${managesCompetition('c')} OR ${advisesTeam('t')})
       ${
         roster
           ? `AND NOT EXISTS (SELECT 1 FROM competition_account_rules r WHERE r.competition_id=c.id AND r.archived_at IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM advised_competitions a WHERE a.competition_id=c.id AND a.dismissed<>0)`
           : ''
       }
     WHERE ${availableTeam('t')}
       ${
         roster
           ? `AND NOT EXISTS (SELECT 1 FROM teacher_created_teams r WHERE r.team_id=t.id AND r.archived_at IS NOT NULL)
       AND (c.id IS NOT NULL OR ${advisesTeam('t')})`
           : ''
       }
     ORDER BY t.name,t.id,c.name,c.id`,
    [userId, ...managerParams, userId, userId, ...managerParams, ...(roster ? [userId] : [])],
  );
  const teams = new Map<
    string,
    {
      id: string;
      name: string;
      advised: boolean;
      competitions: { id: string; name: string }[];
    }
  >();
  for (const row of rows) {
    const id = String(row.id);
    const team = teams.get(id) ?? {
      id,
      name: String(row.name),
      advised: Number(row.advised) === 1,
      competitions: [],
    };
    if (row.competition_id)
      team.competitions.push({
        id: String(row.competition_id),
        name: String(row.competition_name),
      });
    teams.set(id, team);
  }
  return [...teams.values()];
}

async function sharedWorkspaces(userId: string, teamId?: string, workspaceId?: string) {
  // The ordinary team link and active competition claim are the only sources of access.
  // A claim from a competition the teacher does not manage is visible only to a team adviser.
  const rows = await query(
    `SELECT w.id,w.owner_id,w.body,t.id AS team_id,t.name AS team_name,n.notice_id,
       n.title AS notice_title,n.due_at,n.competition_id
     FROM (
       SELECT tw.team_id,tw.workspace_id,NULL AS notice_id FROM team_workspaces tw
         WHERE NOT EXISTS (SELECT 1 FROM team_notice_claims cl WHERE cl.workspace_id=tw.workspace_id)
       UNION ALL
       SELECT cl.team_id,cl.workspace_id,cl.notice_id FROM team_notice_claims cl
     ) links
     INNER JOIN teams t ON t.id=links.team_id
     INNER JOIN user_workspaces w ON w.id=links.workspace_id
     LEFT JOIN competition_notices n ON n.notice_id=links.notice_id
     LEFT JOIN competitions c ON c.id=n.competition_id
     LEFT JOIN competition_teams ct ON ct.competition_id=n.competition_id AND ct.team_id=t.id
     WHERE ${availableTeam('t')}
       AND (links.notice_id IS NULL OR
         (ct.status='active' AND (${managesCompetition('c')} OR ${advisesTeam('t')})))
       AND NOT EXISTS (SELECT 1 FROM notice_claims private_claim WHERE private_claim.workspace_id=w.id)
       AND NOT EXISTS (SELECT 1 FROM dissolved_team_personal_workspaces p WHERE p.workspace_id=w.id)
       ${teamId ? 'AND t.id=?' : ''} ${workspaceId ? 'AND w.id=?' : ''}
     ORDER BY t.id,w.id`,
    [
      userId,
      ...competitionManagerParams(userId),
      ...competitionManagerParams(userId),
      userId,
      ...(teamId ? [teamId] : []),
      ...(workspaceId ? [workspaceId] : []),
    ],
  );
  return rows.map((row) => ({
    workspace: decodeWorkspace(row.body),
    ownerId: String(row.owner_id),
    teamId: String(row.team_id),
    teamName: String(row.team_name),
    notice: row.notice_id
      ? {
          id: String(row.notice_id),
          title: String(row.notice_title),
          competitionId: String(row.competition_id),
          dueAt: iso(row.due_at),
        }
      : null,
  }));
}

type SharedWorkspace = Awaited<ReturnType<typeof sharedWorkspaces>>[number];

function progress(workspace: Workspace) {
  return {
    done: workspace.tasks.filter((task) => task.status === 'done').length,
    total: workspace.tasks.length,
  };
}

function workspaceSummary({ workspace, notice }: SharedWorkspace) {
  return {
    id: workspace.id,
    title: workspace.title,
    updatedAt: workspace.updatedAt,
    notice,
    progress: progress(workspace),
  };
}

function sourceLabel(document: NoticeDocument) {
  if (document.sourceKind === 'meeting-note') return '会议速记';
  if (document.mode === 'web') return '网页通知';
  return document.path ? '上传通知' : '通知原文';
}

const publicSource = ({ documentId, name, page, quote }: Source) => ({
  documentId,
  name,
  page,
  quote,
});

async function sharedDetail(entry: SharedWorkspace, base: string, teacherId: string) {
  const { workspace, ownerId, teamId } = entry;
  const [members, materials, submissions] = await Promise.all([
    query(
      `SELECT m.id AS roster_id,wm.id AS workspace_member_id,m.role,m.user_id,m.real_name,m.student_number,
       ${approvedAvatarIdFor('m.user_id', true)} AS avatar_id FROM team_members m
       LEFT JOIN workspace_members wm ON wm.user_id=m.user_id AND wm.workspace_id=? AND wm.owner_id=?
       WHERE m.team_id=? ORDER BY m.role,m.joined_at,m.id`,
      [teacherId, workspace.id, ownerId, teamId],
    ),
    withOwner(ownerId, () => readMaterialsPayload(workspace)),
    submissionVersions(workspace.id),
  ]);
  return {
    ...workspaceSummary(entry),
    members: disambiguate(
      await Promise.all(
        members.map(async (row) => ({
          ...(await visibleMember(row)),
          id: String(row.roster_id),
          assignmentId: row.workspace_member_id == null ? null : String(row.workspace_member_id),
          role: String(row.role),
          avatarUrl: avatarUrl(row.avatar_id),
        })),
      ),
    ).map(({ id, assignmentId, role, displayName, avatarUrl }) => ({
      id,
      assignmentId,
      role,
      name: displayName,
      avatarUrl,
    })),
    fields: workspace.fields.map(({ id, type, label, value, date, source, confirmed }) => ({
      id,
      type,
      label,
      value,
      date,
      source: publicSource(source),
      confirmed,
    })),
    tasks: workspace.tasks.map(
      ({ id, title, date, status, suggested, confirmed, source, assigneeMemberId }) => ({
        id,
        title,
        date,
        status,
        suggested,
        confirmed,
        source: source && publicSource(source),
        assigneeMemberId,
      }),
    ),
    documents: workspace.documents.map((document) => ({
      id: document.id,
      name: document.name,
      sourceKind: document.sourceKind ?? null,
      sourceLabel: sourceLabel(document),
      pageCount: document.pages.length,
      downloadUrl: `${base}/files/${encodeURIComponent(document.id)}`,
    })),
    materials: materials.items.map(({ reminders: _reminders, files, ...item }) => ({
      ...item,
      files: files.map((file) => ({
        ...file,
        downloadUrl: `${base}/materials/${encodeURIComponent(item.id)}/files/${encodeURIComponent(file.id)}`,
      })),
    })),
    submissions,
  };
}

export type TeacherSharedTeams = Awaited<ReturnType<typeof listTeams>>;
export type TeacherSharedWorkspace = ReturnType<typeof workspaceSummary>;
export type TeacherSharedDetail = Awaited<ReturnType<typeof sharedDetail>>;

function download(bytes: Buffer, name: string, mime: string) {
  return new Response(new Uint8Array(bytes), {
    headers: {
      ...noStore,
      'Content-Type': mime,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()]/g, (char) => '%' + char.charCodeAt(0).toString(16))}`,
    },
  });
}

const questionSchema = z.string().trim().min(1).max(1000);
const askInput = z
  .object({
    question: questionSchema,
    history: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant']),
            text: z.string().trim().min(1).max(8000),
          })
          .strict(),
      )
      .max(12)
      .optional()
      .default([]),
  })
  .strict();

const day = 86_400_000;
const chinaOffset = 8 * 60 * 60 * 1000;
const chinaDate = (time: number) => new Date(time + chinaOffset).toISOString().slice(0, 10);
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
type Deadline = { date: string; title: string; context: string; source: string };

export function upcomingTeacherDeadlines(entries: Deadline[], now: number) {
  const today = chinaDate(now);
  const tomorrow = chinaDate(now + day);
  return entries
    .flatMap((entry) => {
      const allDay = /^\d{4}-\d{2}-\d{2}$/.test(entry.date);
      const time = Date.parse(allDay ? `${entry.date}T23:59:59.999+08:00` : entry.date);
      if (!Number.isFinite(time) || time < now) return [];
      const date = chinaDate(time);
      if (date !== today && date !== tomorrow) return [];
      return [{ ...entry, time, date, label: allDay ? `${date}（全天）` : dateTime.format(time) }];
    })
    .sort((a, b) => a.time - b.time);
}

async function managedNotices(userId: string) {
  const rows = await query(
    `SELECT n.notice_id,n.title,n.due_at,c.name FROM competition_notices n INNER JOIN competitions c
     ON c.id=n.competition_id WHERE ${managesCompetition('c')} ORDER BY n.created_at DESC,n.notice_id`,
    competitionManagerParams(userId),
  );
  return rows.map((row) => ({
    id: String(row.notice_id),
    title: String(row.title),
    dueAt: iso(row.due_at),
    name: String(row.name),
  }));
}

function formatList(heading: string, entries: string[], empty: string) {
  if (!entries.length) return empty;
  const shown = entries.slice(0, 24);
  return [
    heading,
    ...shown.map((entry) => `• ${entry}`),
    ...(entries.length > shown.length
      ? [`另有 ${entries.length - shown.length} 项，可到教师工作台查看。`]
      : []),
  ].join('\n');
}

function workspaceSource(workspace: Workspace, source?: Source) {
  if (!source) return '队伍待办';
  const document = workspace.documents.find((item) => item.id === source.documentId);
  return `${document ? sourceLabel(document) : '通知原文'}《${document?.name ?? source.name}》第 ${source.page} 页`;
}

async function answerTeacher(userId: string, request: Request) {
  await rateLimit(`teacher:ask:${userId}`, 20, 60_000);
  if (Number(request.headers.get('content-length')) > 400_000)
    throw new TeacherAuthError('对话内容过长，请清空历史后再试', 413);
  const { question } = askInput.parse(await readJson(request));
  const roster = parseRosterQuestion(question);
  if (roster) {
    const answer = await transaction(async () => {
      await requireWorkbench(userId);
      return answerRoster(userId, roster, await listTeams(userId, true));
    });
    if (answer) return { answer, mode: 'records' as const };
  }
  const count = /几支|几队|多少.*队|队伍.*(?:总数|数量|统计)|(?:总数|数量|统计).*队伍/.test(
    question,
  );
  const entries =
    /报名.*(?:哪|赛项|比赛|情况)|(?:队伍|各队).*报名|参赛赛项|参加.*(?:比赛|赛项)|已参赛|入赛/.test(
      question,
    );
  const due = /今(?:天|日)|明(?:天|日)|今明|截止|日程|到期/.test(question);
  const material = /材料|缺口|待交|待补/.test(question);
  const review =
    /提交|审核|审阅|批注|材料包/.test(question) && (!due || /审核|审阅|批注/.test(question));
  const notices = /通知|公告/.test(question) && !due;
  const templates = /模板/.test(question);
  const genericWriting = /怎么|如何|帮我.*(?:写|起草)|写一份|生成一份/.test(question);
  const scoped = count || entries || due || review || material || notices || templates;

  // The client can replay arbitrary history, including records from a since-revoked scope.
  if (!scoped || (genericWriting && !count && !due && !/我的|我们|本队|哪些|名单/.test(question))) {
    if (!modelConfigured()) throw new TeacherAuthError('尚未配置语言模型，请联系站点管理员', 503);
    const deadline = AbortSignal.timeout(25_000);
    const signal = AbortSignal.any([deadline, request.signal]);
    try {
      const response = await chatRequest(
        {
          messages: [
            {
              role: 'system',
              content:
                '你是知期教师工作台的通用助手。用简明中文回答。你无法访问站点、账户、队伍或文件；不要编造实际记录。不要索要密码、密钥或个人隐私。',
            },
            {
              role: 'user',
              content: JSON.stringify({ question }),
            },
          ],
          max_tokens: 1400,
        },
        signal,
      );
      const result = (await response.json()).choices?.[0]?.message?.content;
      if (typeof result !== 'string' || !result.trim()) throw new Error('empty completion');
      return { answer: result.trim().slice(0, 8000), mode: 'ai' as const };
    } catch (error) {
      if (deadline.aborted || serviceFailure(error)?.kind === 'timeout')
        throw new TeacherAuthError('教师 AI 助手响应超时，请稍后重试', 504);
      throw new TeacherAuthError('教师 AI 助手暂时不可用，请稍后重试', 502);
    }
  }

  const teams = count || entries ? await listTeams(userId) : [];
  const paragraphs: string[] = [];
  if (count) paragraphs.push(`你当前可访问 ${teams.length} 支队伍（本人管理比赛及指导队伍去重）。`);
  if (entries)
    paragraphs.push(
      formatList(
        '各队已报名赛项',
        teams.map(
          (team) =>
            `${team.name}：${team.competitions.map((competition) => competition.name).join('、') || '当前无可见报名赛项'}`,
        ),
        '当前有 0 支可访问队伍，暂无报名赛项。',
      ),
    );

  const now = Date.now();
  const deadlines: Deadline[] = [];
  const gaps: string[] = [];
  const submissions: string[] = [];
  const competitionNotices = due || notices ? await managedNotices(userId) : [];
  const noticeDeadlines = new Set<string>();
  const addNoticeDeadline = (
    notice: { id: string; title: string; dueAt: string | null },
    context: string,
  ) => {
    if (!notice.dueAt || noticeDeadlines.has(notice.id)) return;
    noticeDeadlines.add(notice.id);
    deadlines.push({ date: notice.dueAt, title: notice.title, context, source: '比赛发布通知' });
  };
  for (const notice of competitionNotices) addNoticeDeadline(notice, notice.name);

  if (due || material || review) {
    for (const { workspace, ownerId, teamName, notice } of await sharedWorkspaces(userId)) {
      const context = `${teamName} · ${workspace.title}`;
      if (due) {
        if (notice) addNoticeDeadline(notice, teamName);
        const dateFields = workspace.fields.filter((field) => field.type === 'date' && field.date);
        for (const field of dateFields) {
          if (!/截止|到期|报名|提交|申报|受理|交材料/.test(`${field.label} ${field.value}`))
            continue;
          deadlines.push({
            date: field.date!,
            title: field.label,
            context,
            source: workspaceSource(workspace, field.source),
          });
        }
        for (const task of workspace.tasks) {
          if (
            !task.date ||
            task.suggested ||
            task.status === 'done' ||
            dateFields.some((field) => field.id === task.fieldId)
          )
            continue;
          deadlines.push({
            date: task.date,
            title: task.title,
            context,
            source: workspaceSource(workspace, task.source),
          });
        }
      }
      if (due || material) {
        const { items } = await withOwner(ownerId, () =>
          readMaterialsPayload(workspace, new Date(now)),
        );
        for (const item of items.filter(
          (item) => item.required && (item.status !== 'uploaded' || item.gapReasons.length),
        )) {
          const source = workspaceSource(workspace, item.source);
          if (material)
            gaps.push(
              `${context}：${item.name}（${{ not_started: '未开始', preparing: '准备中', uploaded: '已上传，有缺口', revisions_needed: '待补交' }[item.status]}；${source}）`,
            );
          if (due && item.dueAt)
            deadlines.push({ date: item.dueAt, title: item.name, context, source });
        }
      }
      if (review) {
        for (const submission of await submissionVersions(workspace.id))
          submissions.push(
            `${context}：版本 ${submission.version}，${submission.status === 'reviewed' ? '已审核' : '待审核'}，${submission.annotationCount} 条批注（队伍材料包）`,
          );
      }
    }
  }
  if (due) {
    const today = chinaDate(now);
    const tomorrow = chinaDate(now + day);
    const upcoming = upcomingTeacherDeadlines(deadlines, now);
    const days =
      /今(?:天|日)/.test(question) && !/明(?:天|日)|今明/.test(question)
        ? [today]
        : /明(?:天|日)/.test(question) && !/今(?:天|日)|今明/.test(question)
          ? [tomorrow]
          : [today, tomorrow];
    for (const date of days)
      paragraphs.push(
        formatList(
          `${date} 的未过期日程（北京时间）`,
          [
            ...new Set(
              upcoming
                .filter((entry) => entry.date === date)
                .map(
                  (entry) =>
                    `${entry.label} · ${entry.context} · ${entry.title}（${entry.source}）`,
                ),
            ),
          ],
          `${date} 暂无未过期日程（北京时间）。`,
        ),
      );
  }
  if (material && (!due || /缺口|待交|待补/.test(question)))
    paragraphs.push(formatList('待交材料及缺口', gaps, '当前授权范围内没有待交材料或缺口。'));
  if (review)
    paragraphs.push(
      formatList('材料包提交与审核', submissions, '当前授权范围内暂无材料包提交或批注。'),
    );
  if (notices) {
    const legacy = await listTeacherNotices(undefined, userId);
    paragraphs.push(
      formatList(
        '当前可管理的通知',
        [
          ...competitionNotices.map((item) => `${item.name} · ${item.title}（比赛发布通知）`),
          ...legacy.map((item) => `${item.title}（班级发布通知）`),
        ],
        '当前暂无可管理的通知。',
      ),
    );
  }
  if (templates) {
    const rows = await query(
      `SELECT t.name,c.name AS competition_name FROM competition_notice_templates t
       INNER JOIN competitions c ON c.id=t.competition_id WHERE ${managesCompetition('c')}
       ORDER BY t.created_at DESC,t.id`,
      competitionManagerParams(userId),
    );
    const legacy = await listNoticeTemplates(undefined, userId);
    paragraphs.push(
      formatList(
        '当前可用的通知模板',
        [
          ...rows.map((row) => `${row.competition_name} · ${row.name}（比赛模板）`),
          ...legacy.map((item) => `${item.name}（班级模板）`),
        ],
        '当前暂无可用的通知模板。',
      ),
    );
  }
  return { answer: paragraphs.join('\n\n'), mode: 'records' as const };
}

export async function handleTeacherWorkspaceRequest(
  request: Request,
  parts: string[],
  userId: string,
) {
  const [resource, action, teamId, collection, workspaceId, asset, itemId, files, fileId] = parts;
  if (resource !== 'teacher' || !['teams', 'ask'].includes(action)) return null;
  await requireWorkbench(userId);
  if (action === 'ask') {
    if (parts.length !== 2) throw new TeacherAuthError('接口不存在', 404);
    if (request.method !== 'POST') throw new TeacherAuthError('请求方法不支持', 405);
    return json(await answerTeacher(userId, request));
  }
  if (request.method !== 'GET') throw new TeacherAuthError('请求方法不支持', 405);
  if (parts.length === 2) {
    await syncAdvisedCompetitions(userId);
    return json({ teams: await listTeams(userId) });
  }
  if (collection !== 'workspaces') throw new TeacherAuthError('接口不存在', 404);

  const id = z.uuid().parse(teamId);
  const [team] = await query(
    `SELECT t.id,t.name FROM teams t WHERE t.id=? AND ${availableTeam('t')}`,
    [id, userId, userId, userId, userId],
  );
  if (!team) throw denied();
  if (parts.length === 4) {
    const items = await sharedWorkspaces(userId, id);
    return json({ team: { id, name: String(team.name) }, workspaces: items.map(workspaceSummary) });
  }
  const wsId = z.uuid().parse(workspaceId);
  const [entry] = await sharedWorkspaces(userId, id, wsId);
  if (!entry) throw denied();
  const base = `/api/teacher/teams/${id}/workspaces/${wsId}`;
  if (parts.length === 5) {
    const detail = await sharedDetail(entry, base, userId);
    await requireWorkbench(userId);
    if (!(await sharedWorkspaces(userId, id, wsId)).length) throw denied();
    return json(detail);
  }

  let response: Response;
  if (parts.length === 7 && asset === 'files') {
    const document = entry.workspace.documents.find((item) => item.id === itemId);
    if (!document) throw denied();
    response = document.path
      ? download(
          unseal(
            await readFile(path.join(dataDir, 'uploads', path.basename(document.path)), 'utf8'),
          ),
          document.name,
          document.mime,
        )
      : new Response(document.pages.join('\n\n—— 下一页 ——\n\n'), {
          headers: { ...noStore, 'Content-Type': 'text/plain; charset=utf-8' },
        });
  } else if (parts.length === 9 && asset === 'materials' && files === 'files') {
    const { file, bytes } = await withOwner(entry.ownerId, async () => {
      const { items } = await readMaterialsPayload(entry.workspace);
      if (
        !items.some((item) => item.id === itemId && item.files.some((file) => file.id === fileId))
      )
        throw denied();
      return readMaterialFile(wsId, itemId, fileId);
    });
    response = download(bytes, file.name, file.mime);
  } else throw new TeacherAuthError('接口不存在', 404);
  await requireWorkbench(userId);
  if (!(await sharedWorkspaces(userId, id, wsId)).length) throw denied();
  return response;
}
