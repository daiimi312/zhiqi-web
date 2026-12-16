'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  GraduationCap,
  LoaderCircle,
  LogOut,
  RefreshCw,
  Shield,
  Users,
  X,
} from 'lucide-react';
import type { P1Workspace, TeamAdvisor, TeamDetail, WorkspaceMember } from './v2-types';

type Props = {
  workspace: P1Workspace;
  currentUserId: string;
  onMembersLoaded?: (members: WorkspaceMember[]) => void;
  onOpenTeams?: () => void;
  onLeftWorkspace: () => Promise<void>;
};

const roleLabel: Record<WorkspaceMember['role'], string> = {
  owner: '负责人 / 队长',
  leader: '队长',
  member: '队员',
};

function formatTime(iso: string) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function MembersPanel({
  workspace,
  currentUserId,
  onMembersLoaded,
  onOpenTeams,
  onLeftWorkspace,
}: Props) {
  const role = workspace.membershipRole ?? 'owner';
  const isOwner = role === 'owner' || role === 'leader';

  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [teachers, setTeachers] = useState<TeamAdvisor[]>([]);
  const [teamName, setTeamName] = useState(workspace.teamName || '');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);

  const loadMembers = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      setUnavailable(false);
      try {
        const res = await fetch(`/api/workspaces/${workspace.id}/members`, {
          signal,
        });
        if (res.status === 401) {
          window.dispatchEvent(new Event('zhiqi-session-expired'));
          return;
        }
        if (res.status === 404 || res.status === 501) {
          setMembers([]);
          setTeachers([]);
          setUnavailable(true);
          return;
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '加载团队成员失败');
        const list = Array.isArray(data.members) ? (data.members as WorkspaceMember[]) : [];
        setMembers(list);
        onMembersLoaded?.(list);

        if (typeof data.teamName === 'string' && data.teamName) {
          setTeamName(data.teamName);
        }
        if (Array.isArray(data.teachers)) {
          setTeachers(data.teachers as TeamAdvisor[]);
        } else if (workspace.teamId) {
          try {
            const teamRes = await fetch(`/api/teams/${encodeURIComponent(workspace.teamId)}`, {
              signal,
            });
            if (teamRes.ok) {
              const teamData = await teamRes.json();
              const detail = (teamData.team || teamData) as TeamDetail;
              if (detail.name) setTeamName(detail.name);
              setTeachers(Array.isArray(detail.teachers) ? detail.teachers : []);
            }
          } catch {
            /* 忽略额外拉取指导教师异常 */
          }
        } else {
          setTeachers([]);
        }
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : '加载团队成员失败');
      } finally {
        setLoading(false);
      }
    },
    [workspace.id, workspace.teamId, onMembersLoaded],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadMembers(controller.signal);
    return () => controller.abort();
  }, [loadMembers]);

  async function removeMember(member: WorkspaceMember) {
    const selfLeave = member.userId === currentUserId;
    setBusy(selfLeave ? '正在退出该事项…' : `正在移除 ${member.displayName}…`);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/members/${member.memberId}`, {
        method: 'DELETE',
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      if (!res.ok && res.status !== 204) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || '操作失败');
      }
      if (selfLeave) {
        await onLeftWorkspace();
        return;
      }
      await loadMembers();
      setNotice(`已移除成员「${member.displayName}」，该成员已立即失去本事项访问权。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败');
    } finally {
      setBusy('');
    }
  }

  const myMember = members.find((m) => m.userId === currentUserId);
  const isTeamShared = Boolean(workspace.teamId || workspace.sharedWithTeam);

  return (
    <div className="panel-body members-panel">
      <div className="task-toolbar">
        <div>
          <h3>团队成员与指导教师</h3>
          <p>
            {isTeamShared
              ? `本事项已自动与队伍${teamName ? `「${teamName}」` : ''}同步；队友加入队伍即可协作，移除或离队立即失权。`
              : '创建队伍并邀请队友入队后，队长名下事项将自动同步给全队成员，无需手动邀请单事项。'}
          </p>
        </div>
        <div className="materials-toolbar-actions">
          {onOpenTeams && (
            <button
              type="button"
              className="button primary small"
              onClick={onOpenTeams}
              disabled={!!busy}
            >
              <Users size={13} />
              管理我的队伍
            </button>
          )}
          <button
            type="button"
            className="button secondary small"
            onClick={() => void loadMembers()}
            disabled={loading || !!busy}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            刷新
          </button>
          {!isOwner && myMember && !workspace.teamId && (
            <button
              type="button"
              className="button danger small"
              onClick={() => void removeMember(myMember)}
              disabled={!!busy}
            >
              <LogOut size={14} />
              退出该事项
            </button>
          )}
        </div>
      </div>

      {!isOwner && (
        <div className="pack-boundary-bar" role="note">
          <Shield size={15} />
          <span>
            <strong>队员协作权限：</strong>
            你可查看事项与原文、认领并完成待办、上传材料附件与完善材料包草稿；不可修改队长导入的原文或删除事项。
          </span>
        </div>
      )}

      {error && (
        <div role="alert" className="alert error">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="alert success">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}

      {loading ? (
        <div className="small-empty" role="status">
          <LoaderCircle size={24} className="spin" />
          <p>正在加载队伍成员与指导教师…</p>
        </div>
      ) : unavailable ? (
        <div className="small-empty">
          <Users size={30} />
          <p>暂未获取到成员列表，请点击刷新重试。</p>
          <button
            type="button"
            className="button secondary small"
            onClick={() => void loadMembers()}
          >
            重新加载
          </button>
        </div>
      ) : (
        <>
          <div className="member-list">
            {members.map((member) => (
              <article key={member.memberId} className="member-row">
                <span className="avatar">{member.displayName.slice(0, 1).toUpperCase()}</span>
                <div className="member-info">
                  <div className="member-name-line">
                    <strong>{member.displayName}</strong>
                    <span className={`role-badge role-${member.role}`}>
                      {roleLabel[member.role] || member.role}
                    </span>
                    {member.userId === currentUserId && <span className="me-tag">当前账号</span>}
                  </div>
                  <small>同步于 {formatTime(member.joinedAt)}</small>
                </div>
                {isOwner && member.role !== 'owner' && !workspace.teamId && (
                  <button
                    type="button"
                    className="icon-button danger-icon"
                    title="移除成员"
                    aria-label={`移除成员${member.displayName}`}
                    disabled={!!busy}
                    onClick={() => void removeMember(member)}
                  >
                    <X size={15} />
                  </button>
                )}
              </article>
            ))}
          </div>

          {teachers.length > 0 && (
            <section className="members-advisors-box">
              <h4>
                <GraduationCap size={15} />
                本队指导教师（{teachers.length}）
              </h4>
              <div className="member-list">
                {teachers.map((teacher) => {
                  const display =
                    teacher.realName || teacher.username || teacher.userId.slice(0, 8);
                  return (
                    <article key={teacher.userId} className="member-row">
                      <span className="avatar">{display.slice(0, 1).toUpperCase()}</span>
                      <div className="member-info">
                        <div className="member-name-line">
                          <strong>{display}</strong>
                          <span className="role-badge role-leader">指导教师</span>
                        </div>
                        <small>
                          {teacher.username ? `@${teacher.username} · ` : ''}
                          加入于 {formatTime(teacher.addedAt)}
                        </small>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
