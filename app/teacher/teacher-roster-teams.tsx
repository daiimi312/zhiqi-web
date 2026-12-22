'use client';

import UserAvatar from '../user-avatar';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  Bell,
  CheckCircle2,
  Copy,
  Crown,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  formatBeijingDateTime,
  formatConflictCode,
  type CompetitionSummary,
  type OrganizationClassOption,
  type RosterStudent,
  type TeacherAuthStatus,
  type TeacherCompetitionTeamRow,
  type TeamInvitationMeta,
  type TeamSelectionInput,
  type TeamSelectionPreviewResponse,
} from '../v2-types';

type Props = {
  competition: CompetitionSummary;
  teams: TeacherCompetitionTeamRow[];
  teacherStatus: TeacherAuthStatus;
  onChanged: () => Promise<void>;
};

type GroupDraft = {
  classId: string;
  studentNumbersText: string;
  preview: TeamSelectionPreviewResponse | null;
  previewing: boolean;
};

function parseStudentNumbers(text: string): string[] {
  return text
    .split(/[\s,，;；\n\r]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function buildSelection(classId: string, numbersText: string): TeamSelectionInput | null {
  const nums = parseStudentNumbers(numbersText);
  const sel: TeamSelectionInput = {};
  if (classId) sel.classId = classId;
  if (nums.length > 0) sel.studentNumbers = nums;
  if (!sel.classId && (!sel.studentNumbers || sel.studentNumbers.length === 0)) return null;
  return sel;
}

export default function TeacherRosterTeamsPanel({
  competition,
  teams,
  teacherStatus,
  onChanged,
}: Props) {
  const isVerified = teacherStatus === 'verified';
  const isAutomatic = Boolean(competition.automatic);

  // 1. 组织名册（仅 verified 教师可浏览同校同系班级与跨系精确学号）
  const [rosterClasses, setRosterClasses] = useState<OrganizationClassOption[]>([]);
  const [rosterStudents, setRosterStudents] = useState<RosterStudent[]>([]);
  const [rosterClassId, setRosterClassId] = useState('');
  const [rosterSearchNo, setRosterSearchNo] = useState('');
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterError, setRosterError] = useState('');

  // 2. 按班/学号批量建队表单
  const [teamCount, setTeamCount] = useState(1);
  const [memberLimit, setMemberLimit] = useState(5);
  const [groups, setGroups] = useState<GroupDraft[]>([
    { classId: '', studentNumbersText: '', preview: null, previewing: false },
  ]);

  // 3. 已有队伍行内操作状态（加人、调队、邀请码）
  const [addingTeamId, setAddingTeamId] = useState('');
  const [addClassId, setAddClassId] = useState('');
  const [addNumbersText, setAddNumbersText] = useState('');
  const [addPreview, setAddPreview] = useState<TeamSelectionPreviewResponse | null>(null);

  const [movingKey, setMovingKey] = useState('');
  const [moveTargetTeamId, setMoveTargetTeamId] = useState('');

  const [inviteTeamId, setInviteTeamId] = useState('');
  const [teamInvites, setTeamInvites] = useState<TeamInvitationMeta[]>([]);
  const [latestTeamInviteCode, setLatestTeamInviteCode] = useState('');
  const [inviteHours, setInviteHours] = useState('168');
  const [inviteMaxUses, setInviteMaxUses] = useState('10');

  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadRoster = useCallback(
    async (opts?: { classId?: string; studentNumber?: string }) => {
      if (!isVerified) return;
      setRosterLoading(true);
      setRosterError('');
      try {
        const params = new URLSearchParams();
        if (opts?.studentNumber?.trim()) {
          params.set('studentNumber', opts.studentNumber.trim());
        } else if (opts?.classId) {
          params.set('classId', opts.classId);
        }
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await fetch(`/api/teacher/roster${qs}`);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '加载组织名册失败');
        setRosterClasses(Array.isArray(data.classes) ? data.classes : []);
        setRosterStudents(Array.isArray(data.students) ? data.students : []);
      } catch (err) {
        setRosterError(err instanceof Error ? err.message : '加载组织名册失败');
      } finally {
        setRosterLoading(false);
      }
    },
    [isVerified],
  );

  useEffect(() => {
    if (isVerified) {
      void loadRoster();
    }
  }, [isVerified, loadRoster]);

  useEffect(() => {
    setGroups((prev) => {
      const next: GroupDraft[] = [];
      for (let i = 0; i < teamCount; i++) {
        next.push(
          prev[i] || { classId: '', studentNumbersText: '', preview: null, previewing: false },
        );
      }
      return next;
    });
  }, [teamCount]);

  const previewNames = useMemo(() => {
    const list: string[] = [];
    for (let i = 0; i < teamCount; i++) {
      list.push(`${competition.name}-${i + 1}队`);
    }
    return list;
  }, [competition.name, teamCount]);

  function appendStudentToGroup(index: number, studentNumber: string) {
    setGroups((prev) =>
      prev.map((g, idx) => {
        if (idx !== index) return g;
        const existing = parseStudentNumbers(g.studentNumbersText);
        if (existing.includes(studentNumber)) return g;
        return {
          ...g,
          studentNumbersText: [...existing, studentNumber].join(', '),
          preview: null,
        };
      }),
    );
  }

  async function runGroupPreview(index: number) {
    const draft = groups[index];
    if (!draft) return;
    const selection = buildSelection(draft.classId, draft.studentNumbersText);
    if (!selection) {
      setError(`第 ${index + 1} 队尚未选择班级或填写学号（留空则创建空队）`);
      return;
    }
    setError('');
    setGroups((prev) => prev.map((g, i) => (i === index ? { ...g, previewing: true } : g)));
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/preview`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ selection, memberLimit }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '名单预检失败');
      setGroups((prev) =>
        prev.map((g, i) =>
          i === index
            ? { ...g, preview: data as TeamSelectionPreviewResponse, previewing: false }
            : g,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '名单预检失败');
      setGroups((prev) => prev.map((g, i) => (i === index ? { ...g, previewing: false } : g)));
    }
  }

  async function handleCreateTeams(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setNotice('');
    setBusy('正在创建比赛队伍…');
    try {
      const groupPayloads = groups.map((g) => buildSelection(g.classId, g.studentNumbersText));
      const hasAnySelection = groupPayloads.some(Boolean);
      const res = await fetch(`/api/competitions/${encodeURIComponent(competition.id)}/teams`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          teamCount,
          memberLimit,
          ...(hasAnySelection ? { groups: groupPayloads } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.details && (data.details.notFound || data.details.conflicts)) {
          throw new Error(
            `${data.error || '建队名单存在冲突'}（未找到 ${data.details.notFound?.length || 0} 人，冲突 ${data.details.conflicts?.length || 0} 人，请先点预检查看明细）`,
          );
        }
        throw new Error(data.error || '创建队伍失败');
      }
      setGroups(
        Array.from({ length: teamCount }, () => ({
          classId: '',
          studentNumbersText: '',
          preview: null,
          previewing: false,
        })),
      );
      await onChanged();
      setNotice(
        `已成功创建 ${Array.isArray(data.teams) ? data.teams.length : teamCount} 支队伍，默认暂无队长并已通知入队学生。`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建队伍失败');
    } finally {
      setBusy('');
    }
  }

  async function handlePreviewAddMembers(teamId: string) {
    const selection = buildSelection(addClassId, addNumbersText);
    if (!selection) {
      setError('请选择班级或输入至少一个学号');
      return;
    }
    setBusy('正在预检待加入成员…');
    setError('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/preview`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ selection, teamId }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '预检失败');
      setAddPreview(data as TeamSelectionPreviewResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : '预检失败');
    } finally {
      setBusy('');
    }
  }

  async function handleAddMembers(teamId: string) {
    const selection = buildSelection(addClassId, addNumbersText);
    if (!selection) {
      setError('请选择班级或输入至少一个学号');
      return;
    }
    setBusy('正在拉入学生并发送队伍通知…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/${encodeURIComponent(teamId)}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ selection }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data.details) setAddPreview(data.details as TeamSelectionPreviewResponse);
        throw new Error(data.error || '拉入队员失败');
      }
      setAddingTeamId('');
      setAddClassId('');
      setAddNumbersText('');
      setAddPreview(null);
      await onChanged();
      setNotice('已成功将所选学生加入队伍并发送站内通知。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '拉入队员失败');
    } finally {
      setBusy('');
    }
  }

  async function handleSetLeader(teamId: string, memberId: string | null, memberLabel: string) {
    const confirmText = memberId
      ? `确认将「${memberLabel}」指定为该队队长吗？若已有队长，原队长将自动转为普通队员并收到通知。`
      : '确认清空该队当前队长吗？清空后队员可重新申请队长。';
    if (typeof window !== 'undefined' && !window.confirm(confirmText)) return;
    setBusy('正在更新队伍队长…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/${encodeURIComponent(teamId)}/leader`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberId }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '指定队长失败');
      await onChanged();
      setNotice(memberId ? `已指定「${memberLabel}」为队长并通知全队。` : '已清空该队队长。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '指定队长失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRemindLeader(teamId: string, teamName: string) {
    setBusy('正在提醒队员申请队长…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/${encodeURIComponent(teamId)}/remind-leader`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '发送提醒失败');
      setNotice(`已向「${teamName}」的 ${Number(data.notified || 0)} 名队员发送申请队长提醒。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送提醒失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRemoveMember(teamId: string, memberId: string, label: string) {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确定将「${label}」移出该队伍吗？若其为队长将自动清空队长，且该学生将立即失去共享事项访问权。`,
      )
    ) {
      return;
    }
    setBusy('正在移除队员…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(memberId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '移除队员失败');
      await onChanged();
      setNotice(`已移出队员「${label}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除队员失败');
    } finally {
      setBusy('');
    }
  }

  async function handleMoveMember(sourceTeamId: string, memberId: string, label: string) {
    if (!moveTargetTeamId) {
      setError('请选择调入的目标队伍');
      return;
    }
    setBusy('正在调队…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/${encodeURIComponent(sourceTeamId)}/move-member`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberId, targetTeamId: moveTargetTeamId }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '调队失败');
      setMovingKey('');
      setMoveTargetTeamId('');
      await onChanged();
      setNotice(`已将「${label}」调入目标队伍并发送通知。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '调队失败');
    } finally {
      setBusy('');
    }
  }

  async function handleDeleteTeam(team: TeacherCompetitionTeamRow) {
    const hasSubmitted = Boolean(team.latestSubmission || (team.packSubmissions?.length ?? 0) > 0);
    const tip = hasSubmitted
      ? `队伍「${team.teamName}」已有提交或审核记录：删除后将转为【软归档】保留历史提交与批注，原队员将立即失去权限。确认归档删除吗？`
      : `确认删除队伍「${team.teamName}」吗？若该队存在提交/审核记录会自动软归档保留历史，否则直接删除并移出比赛。`;
    if (typeof window !== 'undefined' && !window.confirm(tip)) return;
    setBusy('正在处理删除队伍…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competition.id)}/teams/${encodeURIComponent(team.teamId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '删除队伍失败');
      await onChanged();
      setNotice(
        data.archived
          ? `队伍「${team.teamName}」已软归档（历史提交与批注已保留，队员权限已回收）。`
          : `已删除队伍「${team.teamName}」。`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除队伍失败');
    } finally {
      setBusy('');
    }
  }

  async function openTeamInvites(teamId: string) {
    if (inviteTeamId === teamId) {
      setInviteTeamId('');
      return;
    }
    setInviteTeamId(teamId);
    setLatestTeamInviteCode('');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(teamId)}/invitations`);
      if (res.ok) {
        const data = await res.json();
        setTeamInvites(Array.isArray(data.invitations) ? data.invitations : []);
      } else {
        setTeamInvites([]);
      }
    } catch {
      setTeamInvites([]);
    }
  }

  async function handleGenerateTeamInvite(teamId: string) {
    setBusy('正在生成队伍邀请码…');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(teamId)}/invitations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expiresInHours: Math.max(1, Math.min(720, Number.parseInt(inviteHours, 10) || 168)),
          maxUses: Math.max(1, Math.min(100, Number.parseInt(inviteMaxUses, 10) || 10)),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '生成队伍邀请码失败');
      setLatestTeamInviteCode(String(data.invitation?.code || ''));
      const listRes = await fetch(`/api/teams/${encodeURIComponent(teamId)}/invitations`);
      if (listRes.ok) {
        const listData = await listRes.json();
        setTeamInvites(Array.isArray(listData.invitations) ? listData.invitations : []);
      }
      setNotice('已生成该队入队邀请码，学生凭码加入时仍校验人数上限、多队开关与同校规则。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成邀请码失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRevokeTeamInvite(teamId: string, invId: string) {
    setBusy('正在吊销邀请码…');
    setError('');
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(teamId)}/invitations/${encodeURIComponent(invId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '吊销失败');
      setTeamInvites((prev) => prev.filter((item) => item.id !== invId));
      setNotice('已吊销该队伍邀请码。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '吊销失败');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="teacher-roster-teams-wrap">
      {error && (
        <div role="alert" className="alert error">
          <AlertCircle size={15} />
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} aria-label="关闭错误">
            ×
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className="alert success">
          <CheckCircle2 size={15} />
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice('')} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}

      {/* 模块 A：本校同系组织名册 / 跨系精确学号查询 */}
      <section className="teacher-panel-card">
        <div className="teacher-panel-card-head">
          <div>
            <h3>
              <Users size={16} />
              本校学生名册（同系浏览 / 跨系精确学号）
            </h3>
            <p className="subtle-note">
              仅展示真实姓名、用户名、学号、班级、性别，不展示邮箱、个人条件或问答；严格禁止跨校查看或拉人。
            </p>
          </div>
          {isVerified && (
            <button
              type="button"
              className="button secondary small"
              disabled={rosterLoading}
              onClick={() =>
                void loadRoster({ classId: rosterClassId, studentNumber: rosterSearchNo })
              }
            >
              <RefreshCw size={13} className={rosterLoading ? 'spin' : ''} />
              刷新名册
            </button>
          )}
        </div>

        {!isVerified ? (
          <div className="alert warning" role="note">
            <AlertCircle size={15} />
            <span>
              当前账号为待审核教师：暂不可浏览系内班级与学生名册，仅可在自己创建的比赛下方通过输入精确学号拉人建队。
            </span>
          </div>
        ) : (
          <>
            <div className="roster-filter-bar">
              <label>
                本系班级筛选
                <select
                  value={rosterClassId}
                  onChange={(e) => {
                    const next = e.target.value;
                    setRosterClassId(next);
                    setRosterSearchNo('');
                    void loadRoster({ classId: next });
                  }}
                >
                  <option value="">本系全部班级（{rosterClasses.length}）</option>
                  {rosterClasses.map((cls) => (
                    <option key={cls.id} value={cls.id}>
                      {cls.name}
                    </option>
                  ))}
                </select>
              </label>

              <form
                className="roster-search-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  setRosterClassId('');
                  void loadRoster({ studentNumber: rosterSearchNo });
                }}
              >
                <input
                  placeholder="本校跨系精确学号查询（输入完整学号）"
                  value={rosterSearchNo}
                  onChange={(e) => setRosterSearchNo(e.target.value)}
                />
                <button type="submit" className="button secondary small" disabled={rosterLoading}>
                  <Search size={13} />
                  精确查询
                </button>
              </form>
            </div>

            {rosterError && <p className="error-text">{rosterError}</p>}

            {rosterLoading ? (
              <p className="subtle-note">正在读取名册…</p>
            ) : rosterStudents.length === 0 ? (
              <p className="subtle-note">当前筛选条件下暂无已补全实名资料的学生。</p>
            ) : (
              <div className="roster-table-wrap">
                <table className="teacher-data-table">
                  <thead>
                    <tr>
                      <th>真实姓名</th>
                      <th>用户名</th>
                      <th>学号</th>
                      <th>班级</th>
                      <th>性别</th>
                      {!isAutomatic && <th>快捷加入待建分组</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {rosterStudents.slice(0, 80).map((stu) => (
                      <tr key={stu.userId}>
                        <td>
                          <span className="avatar-inline">
                            <UserAvatar
                              userId={stu.userId}
                              username={stu.username}
                              realName={stu.realName}
                              avatarUrl={stu.avatarUrl}
                              size="xs"
                            />
                            <strong>{stu.displayName || stu.realName}</strong>
                          </span>
                        </td>
                        <td>@{stu.username}</td>
                        <td>
                          <code>{stu.studentNumber}</code>
                        </td>
                        <td>{stu.className || '—'}</td>
                        <td>{stu.gender || '—'}</td>
                        {!isAutomatic && (
                          <td>
                            <div className="roster-quick-btns">
                              {groups.slice(0, 6).map((_, idx) => (
                                <button
                                  key={idx}
                                  type="button"
                                  className="button secondary small"
                                  onClick={() => appendStudentToGroup(idx, stu.studentNumber)}
                                >
                                  +{idx + 1}队
                                </button>
                              ))}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>

      {/* 模块 B：教师按班 / 精确学号 / 批量粘贴学号建队（仅手动比赛可用） */}
      {!isAutomatic && (
        <section className="teacher-panel-card">
          <div className="teacher-panel-card-head">
            <div>
              <h3>
                <Plus size={16} />
                教师创建比赛队伍与分组（默认队名锁定）
              </h3>
              <p className="subtle-note">
                系统自动按「比赛名-1队、2队…」生成队名且不可改名；默认无队长，学生收到入队通知后可申请队长，教师也可随时直接指定/更换队长。
              </p>
            </div>
          </div>

          <form className="teacher-batch-team-form" onSubmit={handleCreateTeams}>
            <div className="auth-two-col">
              <label className="teacher-field">
                <span>创建队数（1–30）</span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={teamCount}
                  onChange={(e) =>
                    setTeamCount(
                      Math.max(1, Math.min(30, Number.parseInt(e.target.value, 10) || 1)),
                    )
                  }
                  disabled={!!busy}
                />
              </label>
              <label className="teacher-field">
                <span>每队人数上限（1–100）</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={memberLimit}
                  onChange={(e) =>
                    setMemberLimit(
                      Math.max(1, Math.min(100, Number.parseInt(e.target.value, 10) || 5)),
                    )
                  }
                  disabled={!!busy}
                />
              </label>
            </div>

            <div className="batch-group-list">
              {groups.map((draft, idx) => (
                <div key={idx} className="batch-group-card">
                  <div className="batch-group-head">
                    <strong>
                      第 {idx + 1} 队（只读默认队名：{previewNames[idx]}）
                    </strong>
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={draft.previewing || !!busy}
                      onClick={() => void runGroupPreview(idx)}
                    >
                      {draft.previewing ? (
                        <LoaderCircle size={13} className="spin" />
                      ) : (
                        <Search size={13} />
                      )}
                      预检名单（成功/未找到/冲突）
                    </button>
                  </div>

                  <div className="batch-group-inputs">
                    {isVerified && (
                      <label className="teacher-field">
                        <span>按本系班级整班拉入（可选）</span>
                        <select
                          value={draft.classId}
                          onChange={(e) => {
                            const val = e.target.value;
                            setGroups((prev) =>
                              prev.map((g, i) =>
                                i === idx ? { ...g, classId: val, preview: null } : g,
                              ),
                            );
                          }}
                          disabled={!!busy}
                        >
                          <option value="">不按整班拉入</option>
                          {rosterClasses.map((cls) => (
                            <option key={cls.id} value={cls.id}>
                              {cls.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <label className="teacher-field">
                      <span>精确学号 / 批量粘贴学号（逗号、空格或换行分隔，留空则创建空队）</span>
                      <textarea
                        rows={2}
                        placeholder="例如：20240101, 20240102（支持批量粘贴或点击上方名册 +队 按钮）"
                        value={draft.studentNumbersText}
                        onChange={(e) => {
                          const val = e.target.value;
                          setGroups((prev) =>
                            prev.map((g, i) =>
                              i === idx ? { ...g, studentNumbersText: val, preview: null } : g,
                            ),
                          );
                        }}
                        disabled={!!busy}
                      />
                    </label>
                  </div>

                  {draft.preview && (
                    <div className="batch-preview-box">
                      <div className="batch-preview-ok">
                        <strong>可加入（{draft.preview.students.length} 人）：</strong>
                        {draft.preview.students.length > 0
                          ? draft.preview.students
                              .map((s) => `${s.displayName || s.realName}（${s.studentNumber}）`)
                              .join('、')
                          : '无'}
                      </div>
                      {draft.preview.notFound.length > 0 && (
                        <div className="batch-preview-warn">
                          <strong>未找到学号（{draft.preview.notFound.length}）：</strong>
                          {draft.preview.notFound.join('、')}
                        </div>
                      )}
                      {draft.preview.conflicts.length > 0 && (
                        <div className="batch-preview-err">
                          <strong>冲突清单（{draft.preview.conflicts.length}）：</strong>
                          {draft.preview.conflicts
                            .map(
                              (c) => `${c.studentNumber || '学号'}：${formatConflictCode(c.code)}`,
                            )
                            .join('；')}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div className="account-gate-actions">
              <button type="submit" className="button primary" disabled={!!busy}>
                <Plus size={14} />
                {busy || `创建 ${teamCount} 支队伍`}
              </button>
            </div>
          </form>
        </section>
      )}

      {/* 模块 C：已有队伍详细管理（加人 / 移人 / 调队 / 指定或提醒队长 / 邀请码 / 删队软归档） */}
      <section className="teacher-panel-card">
        <div className="teacher-panel-card-head">
          <div>
            <h3>
              <Crown size={16} />
              队伍成员、队长与邀请码管理（{teams.length} 支队伍）
            </h3>
            <p className="subtle-note">
              无队长队伍会高亮提醒并支持一键催办；教师可随时指定/更换/清空队长、继续加人、移人、跨队调人、生成或吊销队伍邀请码，或删除/软归档队伍。
            </p>
          </div>
        </div>

        {teams.length === 0 ? (
          <p className="subtle-note">本比赛暂未创建或加入任何队伍。</p>
        ) : (
          <div className="teacher-managed-teams-grid">
            {teams.map((team) => {
              const hasLeader =
                team.hasLeader !== undefined ? team.hasLeader : Boolean(team.leaderName);
              const otherTeams = teams.filter((t) => t.teamId !== team.teamId);
              return (
                <article key={team.teamId} className="teacher-managed-team-card">
                  <div className="managed-team-head">
                    <div>
                      <strong>{team.teamName}</strong>
                      <span className={`pill-soft ${hasLeader ? '' : 'warn'}`}>
                        {hasLeader ? `队长：${team.leaderName}` : '暂无队长'}
                      </span>
                      <span className="pill-soft">
                        {team.members.length}
                        {team.memberLimit ? `/${team.memberLimit}` : ''} 人
                      </span>
                    </div>
                    <div className="managed-team-actions">
                      {!hasLeader && (
                        <button
                          type="button"
                          className="button primary small"
                          disabled={!!busy}
                          onClick={() => void handleRemindLeader(team.teamId, team.teamName)}
                        >
                          <Bell size={12} />
                          提醒申请队长
                        </button>
                      )}
                      {!isAutomatic && (
                        <>
                          <button
                            type="button"
                            className="button secondary small"
                            disabled={!!busy}
                            onClick={() => {
                              setAddingTeamId(addingTeamId === team.teamId ? '' : team.teamId);
                              setAddPreview(null);
                              setAddClassId('');
                              setAddNumbersText('');
                            }}
                          >
                            <UserPlus size={12} />
                            继续加人
                          </button>
                          <button
                            type="button"
                            className="button secondary small"
                            disabled={!!busy}
                            onClick={() => void openTeamInvites(team.teamId)}
                          >
                            <KeyRound size={12} />
                            队伍邀请码
                          </button>
                          <button
                            type="button"
                            className="button secondary small"
                            disabled={!!busy}
                            onClick={() => void handleDeleteTeam(team)}
                          >
                            <Trash2 size={12} />
                            删除/归档
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 展开：继续加人 */}
                  {addingTeamId === team.teamId && (
                    <div className="managed-team-subbox">
                      <div className="batch-group-inputs">
                        {isVerified && (
                          <select
                            value={addClassId}
                            onChange={(e) => {
                              setAddClassId(e.target.value);
                              setAddPreview(null);
                            }}
                          >
                            <option value="">按本系班级整班拉入（可选）</option>
                            {rosterClasses.map((cls) => (
                              <option key={cls.id} value={cls.id}>
                                {cls.name}
                              </option>
                            ))}
                          </select>
                        )}
                        <input
                          placeholder="输入精确学号或批量粘贴学号（逗号/空格分隔）"
                          value={addNumbersText}
                          onChange={(e) => {
                            setAddNumbersText(e.target.value);
                            setAddPreview(null);
                          }}
                        />
                        <div className="managed-team-actions">
                          <button
                            type="button"
                            className="button secondary small"
                            disabled={!!busy}
                            onClick={() => void handlePreviewAddMembers(team.teamId)}
                          >
                            预检名单
                          </button>
                          <button
                            type="button"
                            className="button primary small"
                            disabled={!!busy}
                            onClick={() => void handleAddMembers(team.teamId)}
                          >
                            确认拉入
                          </button>
                        </div>
                      </div>
                      {addPreview && (
                        <div className="batch-preview-box">
                          <div className="batch-preview-ok">
                            可加入（{addPreview.students.length}）：
                            {addPreview.students
                              .map((s) => `${s.displayName || s.realName}（${s.studentNumber}）`)
                              .join('、') || '无'}
                          </div>
                          {addPreview.notFound.length > 0 && (
                            <div className="batch-preview-warn">
                              未找到：{addPreview.notFound.join('、')}
                            </div>
                          )}
                          {addPreview.conflicts.length > 0 && (
                            <div className="batch-preview-err">
                              冲突：
                              {addPreview.conflicts
                                .map((c) => `${c.studentNumber}（${formatConflictCode(c.code)}）`)
                                .join('、')}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 展开：队伍邀请码管理 */}
                  {inviteTeamId === team.teamId && (
                    <div className="managed-team-subbox">
                      <div className="team-invite-controls">
                        <label>
                          有效期（小时）
                          <input
                            type="number"
                            min={1}
                            max={720}
                            value={inviteHours}
                            onChange={(e) => setInviteHours(e.target.value)}
                          />
                        </label>
                        <label>
                          可用次数
                          <input
                            type="number"
                            min={1}
                            max={100}
                            value={inviteMaxUses}
                            onChange={(e) => setInviteMaxUses(e.target.value)}
                          />
                        </label>
                        <button
                          type="button"
                          className="button primary small"
                          disabled={!!busy}
                          onClick={() => void handleGenerateTeamInvite(team.teamId)}
                        >
                          生成邀请码
                        </button>
                      </div>
                      {latestTeamInviteCode && (
                        <div className="invite-code-row">
                          <code>{latestTeamInviteCode}</code>
                          <button
                            type="button"
                            className="button secondary small"
                            onClick={() => {
                              void navigator.clipboard?.writeText(latestTeamInviteCode);
                              setNotice('邀请码已复制到剪贴板。');
                            }}
                          >
                            <Copy size={12} />
                            复制
                          </button>
                        </div>
                      )}
                      {teamInvites.length > 0 && (
                        <ul className="team-invite-meta-list">
                          {teamInvites.map((inv) => (
                            <li key={inv.id}>
                              <span>
                                已用 {inv.uses}/{inv.maxUses} · 截止{' '}
                                {formatBeijingDateTime(inv.expiresAt)}
                              </span>
                              <button
                                type="button"
                                className="button secondary small"
                                disabled={!!busy}
                                onClick={() => void handleRevokeTeamInvite(team.teamId, inv.id)}
                              >
                                吊销
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  {/* 队员列表 */}
                  {team.members.length === 0 ? (
                    <p className="subtle-note">
                      该队目前为空队，可点击「继续加人」或分享队伍邀请码。
                    </p>
                  ) : (
                    <ul className="managed-team-members">
                      {team.members.map((m) => {
                        const label = m.displayName || m.realName;
                        const rowKey = `${team.teamId}:${m.memberId}`;
                        return (
                          <li key={m.memberId} className="managed-team-member-row">
                            <div>
                              <strong className="avatar-inline">
                                <UserAvatar
                                  userId={m.userId}
                                  username={m.username}
                                  realName={m.realName}
                                  avatarUrl={m.avatarUrl}
                                  size="xs"
                                />
                                {label}
                                {m.role === 'leader' && (
                                  <Crown size={12} className="inline-crown" />
                                )}
                              </strong>
                              <small>
                                {m.className ? `${m.className} · ` : ''}
                                {m.gender ? `${m.gender} · ` : ''}
                                {m.studentNumber ? `学号 ${m.studentNumber} · ` : ''}
                                {m.role === 'leader' ? '队长' : '队员'}
                              </small>
                            </div>
                            {!isAutomatic && (
                              <div className="managed-team-actions">
                                {m.role === 'leader' ? (
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() => void handleSetLeader(team.teamId, null, label)}
                                  >
                                    清空队长
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() =>
                                      void handleSetLeader(team.teamId, m.memberId, label)
                                    }
                                  >
                                    <Crown size={12} />
                                    设为队长
                                  </button>
                                )}
                                {otherTeams.length > 0 && (
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() => {
                                      setMovingKey(movingKey === rowKey ? '' : rowKey);
                                      setMoveTargetTeamId(otherTeams[0]?.teamId || '');
                                    }}
                                  >
                                    <ArrowRightLeft size={12} />
                                    调队
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="button secondary small"
                                  disabled={!!busy}
                                  onClick={() =>
                                    void handleRemoveMember(team.teamId, m.memberId, label)
                                  }
                                >
                                  <UserMinus size={12} />
                                  移人
                                </button>
                              </div>
                            )}

                            {movingKey === rowKey && otherTeams.length > 0 && (
                              <div className="managed-move-inline">
                                <select
                                  value={moveTargetTeamId}
                                  onChange={(e) => setMoveTargetTeamId(e.target.value)}
                                >
                                  {otherTeams.map((target) => (
                                    <option key={target.teamId} value={target.teamId}>
                                      调入：{target.teamName}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  className="button primary small"
                                  disabled={!!busy}
                                  onClick={() =>
                                    void handleMoveMember(team.teamId, m.memberId, label)
                                  }
                                >
                                  确认调队
                                </button>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
