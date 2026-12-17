'use client';

import { useEffect, useState } from 'react';
import type {
  TeacherSharedDetail,
  TeacherSharedTeams,
  TeacherSharedWorkspace,
} from '@/lib/teacher-workbench';
import { formatBeijingDateTime } from '../v2-types';

const advised = 'advised';

async function read<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '加载失败，请刷新重试');
  return data;
}

function useResource<T>(
  url: string,
  revision: number,
): { loading: boolean; data?: T; error?: string } {
  const key = `${revision}:${url}`;
  const [result, setResult] = useState<{ key: string; data?: T; error?: string }>({ key });
  if (result.key !== key) setResult({ key });
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void read<T>(url, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult({ key, data });
      })
      .catch((reason: Error) => {
        if (!controller.signal.aborted) setResult({ key, error: reason.message });
      });
    return () => controller.abort();
  }, [key, url]);
  if (!url || result.key !== key) return { loading: Boolean(url) };
  return { ...result, loading: !result.data && !result.error };
}

const taskStatus = { todo: '待完成', doing: '进行中', done: '已完成' };
const materialStatus = {
  not_started: '未开始',
  preparing: '准备中',
  uploaded: '已上传',
  revisions_needed: '待补交',
};
const materialGaps = {
  required_not_ready: '必交未齐',
  format_mismatch: '格式不符',
  filename_mismatch: '命名不符',
  overdue: '已超期',
  signature_missing: '缺签字盖章',
  copies_insufficient: '份数不足',
};

function time(date: string) {
  return date.length === 10 ? date : formatBeijingDateTime(date);
}

function Detail({ detail }: { detail: TeacherSharedDetail }) {
  return (
    <div className="teacher-section-stack teacher-shared-detail">
      <section className="teacher-card">
        <h2>{detail.title}</h2>
        <p>
          待办已完成 {detail.progress.done} / {detail.progress.total}
        </p>
        {detail.notice?.dueAt && <p>比赛通知截止 {time(detail.notice.dueAt)}（北京时间）</p>}
        <h3>队伍成员</h3>
        {detail.members.length ? (
          <ul>
            {detail.members.map((member) => (
              <li key={member.id || member.name}>
                {member.name}
                {member.role === 'leader' ? '（队长）' : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="subtle-note">暂无成员。</p>
        )}
      </section>
      <section className="teacher-card">
        <h3>通知原文</h3>
        {detail.documents.length ? (
          <ul>
            {detail.documents.map((document) => (
              <li key={document.id}>
                <a href={document.downloadUrl} target="_blank" rel="noreferrer">
                  {document.name}
                </a>
                {' · '}
                {document.sourceLabel} · {document.pageCount} 页
              </li>
            ))}
          </ul>
        ) : (
          <p className="subtle-note">暂无通知原文。</p>
        )}
        <h3>当前要求</h3>
        {detail.fields.length ? (
          <ul>
            {detail.fields.map((field) => (
              <li key={field.id}>
                <strong>{field.label}</strong> · {field.value}
                {field.date && <> · {time(field.date)}（北京时间）</>}
                <small className="subtle-note">
                  {field.source.name} · 第 {field.source.page} 页 ·{' '}
                  {field.confirmed ? '已确认' : '待确认'}
                </small>
              </li>
            ))}
          </ul>
        ) : (
          <p className="subtle-note">暂无已整理的要求。</p>
        )}
        <h3>待办和截止</h3>
        {detail.tasks.length ? (
          <ul>
            {detail.tasks.map((task) => {
              const assignee =
                task.assigneeMemberId &&
                detail.members.find((member) => member.assignmentId === task.assigneeMemberId);
              return (
                <li key={task.id}>
                  <strong>{task.title}</strong> · {taskStatus[task.status]}
                  {task.date && <> · {time(task.date)}（北京时间）</>}
                  {task.suggested && ' · 建议准备日期'}
                  {assignee && <> · {assignee.name}</>}
                  {task.source && (
                    <small className="subtle-note">
                      {task.source.name} · 第 {task.source.page} 页
                    </small>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="subtle-note">暂无待办。</p>
        )}
      </section>
      <section className="teacher-card">
        <h3>材料及附件</h3>
        {detail.materials.length ? (
          <ul>
            {detail.materials.map((item) => (
              <li key={item.fieldId}>
                <strong>{item.name}</strong> · {item.required ? '必交' : '选交'} ·{' '}
                {materialStatus[item.status]}
                {item.dueAt && <> · {time(item.dueAt)}（北京时间）</>}
                <small className="subtle-note">{item.requirement}</small>
                {item.gapReasons.length > 0 && (
                  <small className="subtle-note">
                    {item.gapReasons.map((reason) => materialGaps[reason]).join('、')}
                  </small>
                )}
                {item.files.map((file) => (
                  <small key={file.id}>
                    <a href={file.downloadUrl}>{file.name}</a> · {file.format.toUpperCase()} ·{' '}
                    {Math.ceil(file.size / 1024)} KB
                    {' · '}
                    {time(file.uploadedAt)}
                  </small>
                ))}
              </li>
            ))}
          </ul>
        ) : (
          <p className="subtle-note">暂无材料清单。</p>
        )}
        <h3>材料包提交</h3>
        {detail.submissions.length ? (
          <ul>
            {detail.submissions.map((pack) => (
              <li key={pack.packId}>
                版本 {pack.version} · {pack.status === 'reviewed' ? '已审核' : '待审核'} ·{' '}
                {pack.annotationCount} 条批注 · {time(pack.submittedAt)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="subtle-note">暂无材料包提交。</p>
        )}
      </section>
    </div>
  );
}

export default function TeacherShared({
  competitions,
  initialCompetitionId,
  revision,
}: {
  competitions: { id: string; name: string }[];
  initialCompetitionId: string;
  revision: number;
}) {
  const [scope, setScope] = useState(initialCompetitionId || advised);
  const [teamId, setTeamId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const activeScope = competitions.some((competition) => competition.id === scope)
    ? scope
    : advised;
  const catalog = useResource<{ teams: TeacherSharedTeams }>('/api/teacher/teams', revision);
  const teams = (catalog.data?.teams ?? []).filter((team) =>
    activeScope === advised
      ? team.advised
      : team.competitions.some((competition) => competition.id === activeScope),
  );
  const activeTeam = teams.find((team) => team.id === teamId)?.id ?? teams[0]?.id ?? '';
  const base = activeTeam ? `/api/teacher/teams/${activeTeam}/workspaces` : '';
  const list = useResource<{ workspaces: TeacherSharedWorkspace[] }>(base, revision);
  const summaries = list.data?.workspaces ?? [];
  const activeWorkspace =
    summaries.find((item) => item.id === workspaceId)?.id ?? summaries[0]?.id ?? '';
  const detail = useResource<TeacherSharedDetail>(
    activeWorkspace ? `${base}/${activeWorkspace}` : '',
    revision,
  );
  const error = catalog.error || list.error || detail.error;
  const loading = catalog.loading || list.loading || detail.loading;

  return (
    <div className="teacher-section-stack">
      <section className="teacher-card teacher-shared-controls">
        <label className="teacher-field">
          <span>比赛或指导关系</span>
          <select
            value={activeScope}
            onChange={(event) => {
              setScope(event.target.value);
              setTeamId('');
              setWorkspaceId('');
            }}
          >
            <option value={advised}>我指导的队伍</option>
            {competitions.map((competition) => (
              <option key={competition.id} value={competition.id}>
                {competition.name}
              </option>
            ))}
          </select>
        </label>
        <label className="teacher-field">
          <span>队伍</span>
          <select
            value={activeTeam}
            disabled={!teams.length}
            onChange={(event) => {
              setTeamId(event.target.value);
              setWorkspaceId('');
            }}
          >
            {!teams.length && <option value="">暂无可访问队伍</option>}
            {teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </label>
        <label className="teacher-field">
          <span>共享事项</span>
          <select
            value={activeWorkspace}
            disabled={!summaries.length || !activeTeam}
            onChange={(event) => setWorkspaceId(event.target.value)}
          >
            {!summaries.length && <option value="">暂无共享事项</option>}
            {summaries.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        </label>
      </section>
      {error && (
        <p className="alert error" role="alert">
          {error}。可点击刷新同步权限与资料。
        </p>
      )}
      {!error && loading && <p role="status">正在同步队伍共享资料…</p>}
      {!error && !loading && !activeTeam && <p className="small-empty">当前没有可访问的队伍。</p>}
      {!error && activeTeam && !loading && !activeWorkspace && (
        <p className="small-empty">此队伍暂无共享事项。</p>
      )}
      {!error && detail.data && <Detail detail={detail.data} />}
    </div>
  );
}
