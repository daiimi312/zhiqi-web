'use client';

import UserAvatar from './user-avatar';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  Bell,
  BookOpenCheck,
  CheckCircle2,
  Copy,
  Crown,
  GraduationCap,
  KeyRound,
  LoaderCircle,
  LogOut,
  Plus,
  Trash2,
  Trophy,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  AccountIdentityView,
  AccountNotificationItem,
  CompetitionNoticeItem,
  CompetitionNoticeTeamState,
  InvitationCode,
  MyCompetitionSummary,
  P1Workspace,
  TeamDetail,
  TeamInvitationMeta,
  TeamSummary,
} from './v2-types';

type Mode = 'competitions' | 'teams';

type Props = {
  initialMode?: 'class' | 'team' | 'competitions' | 'teams';
  initialTeamId?: string;
  identity?: AccountIdentityView | null;
  notifications?: AccountNotificationItem[];
  onNotificationsChanged?: () => Promise<void>;
  onClose: () => void;
  onWorkspaceClaimed: (workspace: P1Workspace) => Promise<void>;
  onJoinedWorkspace: () => Promise<void>;
};

function formatDate(iso: string | null | undefined) {
  if (!iso) return '截止日期待确认';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function resolveNoticeTeamState(
  notice: CompetitionNoticeItem,
  teamId: string,
): CompetitionNoticeTeamState {
  const fromArray = notice.teams?.find((t) => t.teamId === teamId) || notice.teams?.[0];
  if (fromArray) return fromArray;
  return {
    teamId: notice.teamId || teamId,
    workspaceId: notice.workspaceId ?? null,
    claimedAt: notice.claimedAt ?? null,
    confirmedAt: notice.confirmedAt ?? null,
    canClaim: Boolean(notice.canClaim),
  };
}

export default function JoinDialog({
  initialMode = 'competitions',
  initialTeamId,
  identity,
  notifications = [],
  onNotificationsChanged,
  onClose,
  onWorkspaceClaimed,
  onJoinedWorkspace,
}: Props) {
  const normalizedInitial: Mode =
    initialMode === 'team' || initialMode === 'teams' ? 'teams' : 'competitions';
  const [mode, setMode] = useState<Mode>(normalizedInitial);

  // 我的比赛与通知
  const [competitions, setCompetitions] = useState<MyCompetitionSummary[]>([]);
  const [activeCompKey, setActiveCompKey] = useState('');
  const [notices, setNotices] = useState<CompetitionNoticeItem[]>([]);
  const [loadingComps, setLoadingComps] = useState(true);
  const [loadingNotices, setLoadingNotices] = useState(false);

  // 我的队伍与详情
  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [activeTeamId, setActiveTeamId] = useState(initialTeamId || '');
  const [teamDetail, setTeamDetail] = useState<TeamDetail | null>(null);
  const [loadingTeams, setLoadingTeams] = useState(true);
  const [loadingTeamDetail, setLoadingTeamDetail] = useState(false);
  const [teamInvite, setTeamInvite] = useState<InvitationCode | null>(null);
  const [teamInvitations, setTeamInvitations] = useState<TeamInvitationMeta[]>([]);
  const [inviteHours, setInviteHours] = useState('168');
  const [inviteMaxUses, setInviteMaxUses] = useState('10');
  const [renameTeamName, setRenameTeamName] = useState('');
  const [advisorUuid, setAdvisorUuid] = useState('');

  // 表单：建队 / 入队 / 率队入赛（已补全账号直接复用锁定身份，无需重复填写）
  const identityComplete = Boolean(identity?.complete && identity.role === 'student');
  const [newTeamName, setNewTeamName] = useState('');
  const [leaderRealName, setLeaderRealName] = useState(identity?.profile?.realName || '');
  const [leaderStudentNo, setLeaderStudentNo] = useState(identity?.profile?.studentNumber || '');

  const [joinTeamCode, setJoinTeamCode] = useState('');
  const [memberRealName, setMemberRealName] = useState(identity?.profile?.realName || '');
  const [memberStudentNo, setMemberStudentNo] = useState(identity?.profile?.studentNumber || '');

  const [compJoinCode, setCompJoinCode] = useState('');
  const [compJoinTeamId, setCompJoinTeamId] = useState('');

  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');

  const teamDetailSeqRef = useRef(0);
  const compNoticesSeqRef = useRef(0);

  const leaderTeams = useMemo(() => teams.filter((t) => t.myRole === 'leader'), [teams]);

  const activeComp = useMemo(
    () => competitions.find((c) => `${c.id}:${c.teamId}` === activeCompKey) || null,
    [competitions, activeCompKey],
  );

  const loadMyCompetitions = useCallback(async () => {
    setLoadingComps(true);
    try {
      const res = await fetch('/api/competitions/mine');
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      if (!res.ok) {
        setCompetitions([]);
        return;
      }
      const data = await res.json();
      const list = Array.isArray(data.competitions)
        ? (data.competitions as MyCompetitionSummary[])
        : [];
      setCompetitions(list);
      setActiveCompKey((prev) =>
        list.some((c) => `${c.id}:${c.teamId}` === prev)
          ? prev
          : list[0]
            ? `${list[0].id}:${list[0].teamId}`
            : '',
      );
    } catch {
      setCompetitions([]);
    } finally {
      setLoadingComps(false);
    }
  }, []);

  const loadMyTeams = useCallback(async () => {
    setLoadingTeams(true);
    try {
      const res = await fetch('/api/teams');
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      if (!res.ok) {
        setTeams([]);
        return;
      }
      const data = await res.json();
      const list = Array.isArray(data.teams) ? (data.teams as TeamSummary[]) : [];
      setTeams(list);
      setActiveTeamId((prev) => (list.some((t) => t.id === prev) ? prev : list[0]?.id || ''));
      const firstLeader = list.find((t) => t.myRole === 'leader');
      setCompJoinTeamId((prev) =>
        list.some((t) => t.id === prev && t.myRole === 'leader') ? prev : firstLeader?.id || '',
      );
    } catch {
      setTeams([]);
    } finally {
      setLoadingTeams(false);
    }
  }, []);

  const loadTeamInvitations = useCallback(async (teamId: string) => {
    if (!teamId) {
      setTeamInvitations([]);
      return;
    }
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(teamId)}/invitations`);
      if (res.ok) {
        const data = await res.json();
        setTeamInvitations(Array.isArray(data.invitations) ? data.invitations : []);
      } else {
        setTeamInvitations([]);
      }
    } catch {
      setTeamInvitations([]);
    }
  }, []);

  const loadTeamDetail = useCallback(
    async (teamId: string) => {
      const seq = ++teamDetailSeqRef.current;
      if (!teamId) {
        setTeamDetail(null);
        setTeamInvitations([]);
        setLoadingTeamDetail(false);
        return;
      }
      setLoadingTeamDetail(true);
      setTeamDetail(null);
      try {
        const res = await fetch(`/api/teams/${encodeURIComponent(teamId)}`);
        if (seq !== teamDetailSeqRef.current) return;
        if (res.ok) {
          const data = await res.json();
          if (seq !== teamDetailSeqRef.current) return;
          const detail = (data.team || data) as TeamDetail;
          setTeamDetail(detail);
          setRenameTeamName(detail.name || '');
          if (detail.myRole === 'leader') {
            void loadTeamInvitations(teamId);
          } else {
            setTeamInvitations([]);
          }
        } else {
          setTeamDetail(null);
          setTeamInvitations([]);
        }
      } catch {
        if (seq !== teamDetailSeqRef.current) return;
        setTeamDetail(null);
        setTeamInvitations([]);
      } finally {
        if (seq === teamDetailSeqRef.current) {
          setLoadingTeamDetail(false);
        }
      }
    },
    [loadTeamInvitations],
  );

  const loadCompetitionNotices = useCallback(async (competitionId: string, teamId: string) => {
    const seq = ++compNoticesSeqRef.current;
    if (!competitionId) {
      setNotices([]);
      setLoadingNotices(false);
      return;
    }
    setLoadingNotices(true);
    setNotices([]);
    setError('');
    try {
      const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(competitionId)}/notices${qs}`,
      );
      if (seq !== compNoticesSeqRef.current) return;
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (seq !== compNoticesSeqRef.current) return;
      if (!res.ok) throw new Error(data.error || '读取比赛通知失败');
      setNotices(Array.isArray(data.notices) ? (data.notices as CompetitionNoticeItem[]) : []);
    } catch (reason) {
      if (seq !== compNoticesSeqRef.current) return;
      setError(reason instanceof Error ? reason.message : '读取比赛通知失败');
    } finally {
      if (seq === compNoticesSeqRef.current) {
        setLoadingNotices(false);
      }
    }
  }, []);

  useEffect(() => {
    void Promise.all([loadMyCompetitions(), loadMyTeams()]);
  }, [loadMyCompetitions, loadMyTeams]);

  useEffect(() => {
    if (activeComp) {
      void loadCompetitionNotices(activeComp.id, activeComp.teamId);
    } else {
      setNotices([]);
    }
  }, [activeComp, loadCompetitionNotices]);

  useEffect(() => {
    setTeamInvite(null);
    setAdvisorUuid('');
    if (activeTeamId) void loadTeamDetail(activeTeamId);
    else setTeamDetail(null);
  }, [activeTeamId, loadTeamDetail]);

  async function openSharedWorkspace(workspaceId: string) {
    setBusy('正在打开队伍共享事项…');
    setError('');
    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`);
      if (res.ok) {
        const ws = (await res.json()) as P1Workspace;
        await onWorkspaceClaimed(ws);
        onClose();
        return;
      }
      await onJoinedWorkspace();
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '打开共享事项失败');
    } finally {
      setBusy('');
    }
  }

  async function handleClaimNotice(noticeId: string, teamId: string) {
    setBusy('队长正在为全队领取比赛通知…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/notices/${encodeURIComponent(noticeId)}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '领取通知失败');
      await onJoinedWorkspace();
      if (data.workspaceId) {
        await openSharedWorkspace(String(data.workspaceId));
      } else if (activeComp) {
        await loadCompetitionNotices(activeComp.id, activeComp.teamId);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '领取比赛通知失败');
    } finally {
      setBusy('');
    }
  }

  async function handleConfirmNotice(noticeId: string, teamId: string) {
    setBusy('正在提交本人已读确认回执…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/notices/${encodeURIComponent(noticeId)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '提交确认回执失败');
      setNoticeMsg('已提交本人确认回执，教师看板将同步更新。');
      if (activeComp) await loadCompetitionNotices(activeComp.id, activeComp.teamId);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '提交确认回执失败');
    } finally {
      setBusy('');
    }
  }

  async function handleJoinCompetition(event: React.FormEvent) {
    event.preventDefault();
    if (!compJoinCode.trim() || !compJoinTeamId) return;
    setBusy('正在率队加入比赛…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch('/api/competitions/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: compJoinCode.trim(),
          teamId: compJoinTeamId,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '加入比赛失败');
      setCompJoinCode('');
      await Promise.all([loadMyCompetitions(), loadMyTeams(), onJoinedWorkspace()]);
      if (data.competition?.id) {
        setActiveCompKey(`${data.competition.id}:${compJoinTeamId}`);
      }
      setNoticeMsg(
        `队伍已成功加入比赛「${data.competition?.name || ''}」，现可查看并领取比赛通知。`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '加入比赛失败');
    } finally {
      setBusy('');
    }
  }

  async function handleCreateTeam(event: React.FormEvent) {
    event.preventDefault();
    if (!newTeamName.trim()) return;
    if (!identityComplete && (!leaderRealName.trim() || !leaderStudentNo.trim())) return;
    setBusy('正在创建参赛队伍…');
    setError('');
    setNoticeMsg('');
    try {
      const payload: Record<string, string> = { name: newTeamName.trim() };
      if (!identityComplete) {
        payload.realName = leaderRealName.trim();
        payload.studentNumber = leaderStudentNo.trim();
      }
      const res = await fetch('/api/teams', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Zhiqi-Identity': '1' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '创建队伍失败');
      setNewTeamName('');
      await Promise.all([loadMyTeams(), onJoinedWorkspace()]);
      if (data.team?.id) {
        setActiveTeamId(data.team.id);
        setCompJoinTeamId(data.team.id);
      }
      setNoticeMsg(
        `已创建队伍「${data.team?.name || ''}」，你为队长；可生成入队码邀请队员、添加指导教师 UUID 或凭比赛邀请码率队入赛。`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '创建队伍失败');
    } finally {
      setBusy('');
    }
  }

  async function handleJoinTeam(event: React.FormEvent) {
    event.preventDefault();
    if (!joinTeamCode.trim()) return;
    if (!identityComplete && (!memberRealName.trim() || !memberStudentNo.trim())) return;
    setBusy('正在凭邀请码加入队伍并同步工作区…');
    setError('');
    setNoticeMsg('');
    try {
      const payload: Record<string, string> = { code: joinTeamCode.trim() };
      if (!identityComplete) {
        payload.realName = memberRealName.trim();
        payload.studentNumber = memberStudentNo.trim();
      }
      const res = await fetch('/api/teams/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Zhiqi-Identity': '1' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '加入队伍失败');
      setJoinTeamCode('');
      await Promise.all([loadMyTeams(), loadMyCompetitions(), onJoinedWorkspace()]);
      if (data.membership?.teamId) setActiveTeamId(data.membership.teamId);
      setNoticeMsg(
        `已加入队伍「${data.membership?.teamName || ''}」，队伍共享的通知、行动清单、重要时间与材料已自动同步到你的工作台。`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '加入队伍失败');
    } finally {
      setBusy('');
    }
  }

  async function handleApplyLeader() {
    if (!activeTeamId || !teamDetail) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确认申请成为「${teamDetail.name}」的队长吗？成为队长后将负责领取比赛通知、管理邀请码、提交材料包与管理共享事项。`,
      )
    ) {
      return;
    }
    setBusy('正在申请成为队长…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}/apply-leader`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Zhiqi-Identity': '1' },
        body: JSON.stringify({ confirmed: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        await Promise.all([loadMyTeams(), loadTeamDetail(activeTeamId)]);
        throw new Error(data.error || '申请队长失败');
      }
      await Promise.all([
        loadMyTeams(),
        loadTeamDetail(activeTeamId),
        loadMyCompetitions(),
        onJoinedWorkspace(),
        onNotificationsChanged?.(),
      ]);
      setNoticeMsg(`你已成为「${teamDetail.name}」的队长！`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '申请队长失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRevokeInvitation(invitationId: string) {
    if (!activeTeamId) return;
    setBusy('正在吊销邀请码…');
    setError('');
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(activeTeamId)}/invitations/${encodeURIComponent(invitationId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '吊销邀请码失败');
      await loadTeamInvitations(activeTeamId);
      setNoticeMsg('已吊销该队伍邀请码。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '吊销邀请码失败');
    } finally {
      setBusy('');
    }
  }

  async function handleMarkNotificationsRead(ids?: string[]) {
    try {
      await fetch('/api/account/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ids ? { ids } : {}),
      });
      await onNotificationsChanged?.();
    } catch {
      /* 忽略已读上报失败 */
    }
  }

  async function handleAddAdvisor(event: React.FormEvent) {
    event.preventDefault();
    if (!activeTeamId || !advisorUuid.trim()) return;
    setBusy('正在添加指导教师…');
    setError('');
    setNoticeMsg('');
    try {
      const targetUuid = advisorUuid.trim();
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}/teachers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teacherUuid: targetUuid }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '添加指导教师失败');
      setAdvisorUuid('');
      await loadTeamDetail(activeTeamId);
      const matched = Array.isArray(data.teachers)
        ? data.teachers.find((item: { userId?: string }) => item.userId === targetUuid)
        : data.teacher;
      const label = matched?.realName || matched?.username || '指导教师';
      setNoticeMsg(`已添加「${label}」为本队指导教师。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '添加指导教师失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRemoveAdvisor(teacherUserId: string, label: string) {
    if (!activeTeamId) return;
    if (typeof window !== 'undefined' && !window.confirm(`确定移除指导教师「${label}」吗？`)) {
      return;
    }
    setBusy('正在移除指导教师…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(activeTeamId)}/teachers/${encodeURIComponent(teacherUserId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '移除指导教师失败');
      await loadTeamDetail(activeTeamId);
      setNoticeMsg(`已移除指导教师「${label}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '移除指导教师失败');
    } finally {
      setBusy('');
    }
  }

  async function handleGenerateTeamInvite() {
    if (!activeTeamId) return;
    const hours = Math.max(1, Math.min(720, Number.parseInt(inviteHours, 10) || 168));
    const maxUses = Math.max(1, Math.min(100, Number.parseInt(inviteMaxUses, 10) || 10));
    setBusy('正在生成队员入队码…');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}/invitations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresInHours: hours, maxUses }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '生成队员入队码失败');
      setTeamInvite(data.invitation as InvitationCode);
      await loadTeamInvitations(activeTeamId);
      setNoticeMsg(
        '已生成队员入队码，请发给队友在「我的队伍」凭码加入，加入后将自动同步队伍工作区。',
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '生成入队码失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRenameTeam(event: React.FormEvent) {
    event.preventDefault();
    if (!activeTeamId || !renameTeamName.trim()) return;
    setBusy('正在修改队名…');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: renameTeamName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '修改队名失败');
      await Promise.all([
        loadMyTeams(),
        loadTeamDetail(activeTeamId),
        loadMyCompetitions(),
        onJoinedWorkspace(),
      ]);
      setNoticeMsg('队伍名称已更新。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '修改队名失败');
    } finally {
      setBusy('');
    }
  }

  async function handleTransferLeader(memberId: string, memberName: string) {
    if (!activeTeamId) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确定将队长转让给「${memberName}」吗？转让后你将变为队员，由新队长负责领取通知和提交材料包。`,
      )
    ) {
      return;
    }
    setBusy('正在转让队长…');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}/transfer-leader`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memberId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '转让队长失败');
      await Promise.all([
        loadMyTeams(),
        loadTeamDetail(activeTeamId),
        loadMyCompetitions(),
        onJoinedWorkspace(),
      ]);
      setNoticeMsg(`已将队长转让给「${memberName}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '转让队长失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRemoveMember(memberId: string, memberName: string) {
    if (!activeTeamId) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确定移除队员「${memberName}」吗？移除后该成员将立即失去队伍共享事项的访问权限。`,
      )
    ) {
      return;
    }
    setBusy('正在移除队员…');
    setError('');
    try {
      const res = await fetch(
        `/api/teams/${encodeURIComponent(activeTeamId)}/members/${encodeURIComponent(memberId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '移除队员失败');
      await Promise.all([loadMyTeams(), loadTeamDetail(activeTeamId), onJoinedWorkspace()]);
      setNoticeMsg(`已移除队员「${memberName}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '移除队员失败');
    } finally {
      setBusy('');
    }
  }

  async function handleLeaveTeam() {
    if (!activeTeamId || !teamDetail) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确定退出队伍「${teamDetail.name}」吗？退出后你将无法访问该队共享事项。`)
    ) {
      return;
    }
    setBusy('正在退出队伍…');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}/leave`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '退出队伍失败');
      setTeamDetail(null);
      await Promise.all([loadMyTeams(), loadMyCompetitions(), onJoinedWorkspace()]);
      setNoticeMsg('已退出该队伍。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '退出队伍失败');
    } finally {
      setBusy('');
    }
  }

  async function handleDissolveTeam() {
    if (!activeTeamId || !teamDetail) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确定解散队伍「${teamDetail.name}」吗？解散后全部队员的共享事项协作权限将立即失效。`,
      )
    ) {
      return;
    }
    setBusy('正在解散队伍…');
    setError('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(activeTeamId)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '解散队伍失败');
      setTeamDetail(null);
      await Promise.all([loadMyTeams(), loadMyCompetitions(), onJoinedWorkspace()]);
      setNoticeMsg(`已解散队伍「${teamDetail.name}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '解散队伍失败');
    } finally {
      setBusy('');
    }
  }

  async function copyCode(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNoticeMsg('邀请码已复制到剪贴板。');
    } catch {
      setError('请手动复制邀请码。');
    }
  }

  const teamTeachers = teamDetail?.teachers || [];
  const unreadNotifications = notifications.filter((item) => !item.readAt);
  const activeCompTeam = useMemo(
    () => (activeComp ? teams.find((t) => t.id === activeComp.teamId) || null : null),
    [activeComp, teams],
  );
  const activeTeamLeader =
    teamDetail?.leader || teamDetail?.members.find((m) => m.role === 'leader') || null;
  const activeTeamHasLeader =
    teamDetail?.hasLeader !== undefined ? teamDetail.hasLeader : Boolean(activeTeamLeader);

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <section
        className="modal join-competition-modal"
        role="dialog"
        aria-modal="true"
        aria-label="比赛通知与队伍管理"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2>比赛通知与队伍管理</h2>
            <p className="subtle-note">
              支持同一账号组建或加入多支队伍；入队后自动同步队长工作区通知、行动清单、重要时间与材料。
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭弹窗"
            disabled={!!busy}
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>

        <div className="segmented" aria-label="比赛与队伍栏目">
          <button
            type="button"
            className={mode === 'competitions' ? 'selected' : ''}
            onClick={() => {
              setMode('competitions');
              setError('');
            }}
          >
            <Trophy size={14} /> 比赛与通知
          </button>
          <button
            type="button"
            className={mode === 'teams' ? 'selected' : ''}
            onClick={() => {
              setMode('teams');
              setError('');
            }}
          >
            <Users size={14} /> 我的队伍（{teams.length}）
          </button>
        </div>

        {unreadNotifications.length > 0 && (
          <div className="account-notif-banner" role="region" aria-label="队伍与队长通知">
            <div className="account-notif-head">
              <strong>
                <Bell size={14} />
                未读队伍与队长通知（{unreadNotifications.length}）
              </strong>
              <button
                type="button"
                className="button secondary small"
                onClick={() => void handleMarkNotificationsRead()}
              >
                全部标为已读
              </button>
            </div>
            <ul className="account-notif-list">
              {unreadNotifications.slice(0, 5).map((item) => (
                <li key={item.id}>
                  <span>{item.message}</span>
                  <div className="account-notif-actions">
                    {item.teamId && (
                      <button
                        type="button"
                        className="button primary small"
                        onClick={() => {
                          setMode('teams');
                          setActiveTeamId(item.teamId);
                          void handleMarkNotificationsRead([item.id]);
                        }}
                      >
                        查看队伍
                      </button>
                    )}
                    <button
                      type="button"
                      className="button secondary small"
                      onClick={() => void handleMarkNotificationsRead([item.id])}
                    >
                      已读
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}

        {error && (
          <div role="alert" className="alert error">
            <AlertCircle size={15} />
            <span>{error}</span>
          </div>
        )}
        {noticeMsg && (
          <div role="status" className="alert success">
            <CheckCircle2 size={15} />
            <span>{noticeMsg}</span>
          </div>
        )}

        <div className="join-modal-scroll">
          {mode === 'competitions' && (
            <div className="join-class-body">
              {loadingComps ? (
                <p className="subtle-note">正在加载已加入的比赛…</p>
              ) : competitions.length > 0 ? (
                <div className="my-classes-box">
                  <div className="class-chip-strip">
                    {competitions.map((comp) => {
                      const key = `${comp.id}:${comp.teamId}`;
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`filter-pill ${key === activeCompKey ? 'active' : ''}`}
                          onClick={() => setActiveCompKey(key)}
                        >
                          {comp.name} · {comp.teamName}（
                          {comp.myRole === 'leader' ? '队长' : '队员'}）
                        </button>
                      );
                    })}
                  </div>

                  {loadingNotices ? (
                    <p className="subtle-note">正在读取比赛通知…</p>
                  ) : notices.length === 0 ? (
                    <p className="subtle-note">该比赛暂未发布通知。</p>
                  ) : (
                    <ul className="class-notice-list">
                      {notices.map((n) => {
                        const state = resolveNoticeTeamState(n, activeComp?.teamId || '');
                        const claimed = Boolean(state.workspaceId);
                        return (
                          <li key={n.id} className="class-notice-row">
                            <div>
                              <strong>{n.title}</strong>
                              <small>
                                截止：{formatDate(n.dueAt)}
                                {n.requirePack ? ' · 要求提交材料包' : ''}
                                {state.confirmedAt ? ` · 已确认回执` : ''}
                              </small>
                            </div>
                            <div className="join-notice-actions">
                              {claimed && state.workspaceId ? (
                                <>
                                  {!state.confirmedAt && (
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      disabled={!!busy}
                                      onClick={() => void handleConfirmNotice(n.id, state.teamId)}
                                    >
                                      <CheckCircle2 size={13} />
                                      确认已读
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="button primary small"
                                    disabled={!!busy}
                                    onClick={() => void openSharedWorkspace(state.workspaceId!)}
                                  >
                                    <BookOpenCheck size={13} />
                                    进入共享事项
                                  </button>
                                </>
                              ) : state.canClaim ? (
                                <button
                                  type="button"
                                  className="button primary small"
                                  disabled={!!busy}
                                  onClick={() => void handleClaimNotice(n.id, state.teamId)}
                                >
                                  <BookOpenCheck size={13} />
                                  队长领取通知
                                </button>
                              ) : activeCompTeam && activeCompTeam.hasLeader === false ? (
                                <button
                                  type="button"
                                  className="button secondary small"
                                  disabled={!!busy}
                                  onClick={() => {
                                    setMode('teams');
                                    setActiveTeamId(activeCompTeam.id);
                                  }}
                                >
                                  <Crown size={13} />
                                  暂无队长，去申请队长
                                </button>
                              ) : (
                                <span className="pill-soft">待队长领取</span>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              ) : (
                <div className="small-empty">
                  <p>
                    你的队伍尚未加入任何比赛。先在「我的队伍」建队，再凭教师签发的比赛邀请码率队入赛。
                  </p>
                </div>
              )}

              <form className="join-subform" onSubmit={handleJoinCompetition}>
                <h4>凭比赛邀请码率队加入比赛（队长操作）</h4>
                {leaderTeams.length === 0 ? (
                  <p className="subtle-note">
                    你目前还没有担任队长的队伍。请先切换到「我的队伍」创建队伍并填写实名与学号。
                  </p>
                ) : (
                  <>
                    <label>
                      选择参赛队伍
                      <select
                        value={compJoinTeamId}
                        onChange={(e) => setCompJoinTeamId(e.target.value)}
                        disabled={!!busy}
                      >
                        {leaderTeams.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}（{t.memberCount} 人）
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      比赛邀请码
                      <input
                        placeholder="粘贴指导教师提供的队伍入赛邀请码"
                        value={compJoinCode}
                        onChange={(e) => setCompJoinCode(e.target.value)}
                        disabled={!!busy}
                        required
                      />
                    </label>
                    <button
                      type="submit"
                      className="button primary"
                      disabled={!!busy || compJoinCode.trim().length < 24 || !compJoinTeamId}
                    >
                      {busy ? <LoaderCircle size={14} className="spin" /> : <Trophy size={14} />}
                      率队加入比赛
                    </button>
                  </>
                )}
              </form>
            </div>
          )}

          {mode === 'teams' && (
            <div className="join-class-body">
              {loadingTeams ? (
                <p className="subtle-note">正在加载我的队伍…</p>
              ) : teams.length > 0 ? (
                <div className="my-classes-box">
                  <div className="class-chip-strip" role="tablist" aria-label="我的全部队伍">
                    {teams.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        role="tab"
                        aria-selected={t.id === activeTeamId}
                        className={`filter-pill ${t.id === activeTeamId ? 'active' : ''}`}
                        onClick={() => setActiveTeamId(t.id)}
                      >
                        {t.name}（
                        {t.hasLeader === false
                          ? '暂无队长'
                          : t.myRole === 'leader'
                            ? '我是队长'
                            : '队员'}{' '}
                        · {t.memberCount}
                        {t.memberLimit ? `/${t.memberLimit}` : ''}人）
                      </button>
                    ))}
                  </div>

                  {loadingTeamDetail ? (
                    <p className="subtle-note">正在加载队伍成员与指导教师…</p>
                  ) : teamDetail ? (
                    <div className="team-detail-panel">
                      <div className="team-detail-head">
                        <div>
                          <strong>{teamDetail.name}</strong>
                          <span className="pill-soft avatar-inline">
                            {activeTeamLeader && (
                              <UserAvatar
                                userId={activeTeamLeader.userId}
                                username={activeTeamLeader.username}
                                realName={activeTeamLeader.realName}
                                avatarUrl={activeTeamLeader.avatarUrl}
                                size="xs"
                              />
                            )}
                            {teamDetail.myRole === 'leader'
                              ? '你是队长'
                              : activeTeamHasLeader && activeTeamLeader
                                ? `队长：${activeTeamLeader.realName}`
                                : '暂无队长'}
                          </span>
                          {teamDetail.memberLimit && (
                            <span className="pill-soft">
                              {teamDetail.members.length}/{teamDetail.memberLimit} 人
                            </span>
                          )}
                        </div>
                        <div className="team-detail-head-actions">
                          {!activeTeamHasLeader && teamDetail.canApplyLeader && (
                            <button
                              type="button"
                              className="button primary small"
                              disabled={!!busy}
                              onClick={() => void handleApplyLeader()}
                            >
                              <Crown size={13} />
                              申请队长
                            </button>
                          )}
                          {teamDetail.myRole === 'leader' ? (
                            <>
                              <button
                                type="button"
                                className="button primary small"
                                disabled={!!busy}
                                onClick={() => void handleGenerateTeamInvite()}
                              >
                                <KeyRound size={13} />
                                生成队员入队码
                              </button>
                              <button
                                type="button"
                                className="button secondary small"
                                disabled={!!busy}
                                onClick={() => void handleDissolveTeam()}
                              >
                                <Trash2 size={13} />
                                解散队伍
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="button secondary small"
                              disabled={!!busy}
                              onClick={() => void handleLeaveTeam()}
                            >
                              <LogOut size={13} />
                              退出队伍
                            </button>
                          )}
                        </div>
                      </div>

                      {!activeTeamHasLeader && (
                        <div className="alert warning" role="status">
                          <AlertCircle size={15} />
                          <span>
                            当前队伍暂无队长：领取比赛通知、生成入队码、提交材料包等管理操作需先申请队长；普通队员可继续查看共享事项与准备草稿。
                          </span>
                        </div>
                      )}

                      {teamDetail.myRole === 'leader' && (
                        <div className="team-invite-manager">
                          <div className="team-invite-controls">
                            <label>
                              有效期（小时）
                              <input
                                type="number"
                                min={1}
                                max={720}
                                value={inviteHours}
                                onChange={(e) => setInviteHours(e.target.value)}
                                disabled={!!busy}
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
                                disabled={!!busy}
                              />
                            </label>
                          </div>
                          {teamInvite && (
                            <div className="invite-code-row">
                              <code>{teamInvite.code}</code>
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() => void copyCode(teamInvite.code)}
                              >
                                <Copy size={12} />
                                复制入队码
                              </button>
                            </div>
                          )}
                          {teamInvitations.length > 0 && (
                            <ul className="team-invite-meta-list">
                              {teamInvitations.map((inv) => (
                                <li key={inv.id}>
                                  <span>
                                    已用 {inv.uses}/{inv.maxUses} 次 · 截止{' '}
                                    {formatDate(inv.expiresAt)}
                                  </span>
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() => void handleRevokeInvitation(inv.id)}
                                  >
                                    吊销
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}

                      {teamDetail.myRole === 'leader' && (
                        <form className="inline-create-form" onSubmit={handleRenameTeam}>
                          <input
                            value={renameTeamName}
                            onChange={(e) => setRenameTeamName(e.target.value)}
                            maxLength={120}
                            placeholder="修改队伍名称"
                            disabled={!!busy}
                          />
                          <button
                            type="submit"
                            className="button secondary small"
                            disabled={
                              !!busy ||
                              !renameTeamName.trim() ||
                              renameTeamName.trim() === teamDetail.name
                            }
                          >
                            保存队名
                          </button>
                        </form>
                      )}

                      <div className="team-sub-heading">
                        队伍成员（{teamDetail.members.length}）
                      </div>
                      <ul className="team-member-list">
                        {teamDetail.members.map((m) => {
                          const label =
                            m.displayName ||
                            (m.username ? `${m.realName}（@${m.username}）` : m.realName);
                          return (
                            <li key={m.id} className="team-member-row">
                              <div>
                                <strong className="avatar-inline">
                                  <UserAvatar
                                    userId={m.userId}
                                    username={m.username}
                                    realName={m.realName}
                                    avatarUrl={m.avatarUrl}
                                    size="sm"
                                  />
                                  {label}
                                  {m.role === 'leader' && (
                                    <Crown size={13} className="inline-crown" />
                                  )}
                                </strong>
                                <small>
                                  {m.className ? `${m.className} · ` : ''}
                                  {m.gender ? `${m.gender} · ` : ''}
                                  {m.studentNumber ? `学号：${m.studentNumber} · ` : ''}
                                  {m.role === 'leader' ? '队长' : '队员'}
                                </small>
                              </div>
                              {teamDetail.myRole === 'leader' && m.role !== 'leader' && (
                                <div className="team-member-actions">
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() => void handleTransferLeader(m.id, label)}
                                  >
                                    <ArrowRightLeft size={12} />
                                    转让队长
                                  </button>
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() => void handleRemoveMember(m.id, label)}
                                  >
                                    <UserMinus size={12} />
                                    移除
                                  </button>
                                </div>
                              )}
                            </li>
                          );
                        })}
                      </ul>

                      {/* 指导教师区域：队长输入教师 UUID 添加，全队可见 */}
                      <div className="team-advisor-section">
                        <div className="team-sub-heading">
                          <GraduationCap size={14} />
                          指导教师（{teamTeachers.length}）
                        </div>
                        {teamTeachers.length === 0 ? (
                          <p className="subtle-note">
                            {teamDetail.myRole === 'leader'
                              ? '暂未添加指导教师。请向指导教师索取「教师 UUID」并在下方直接添加。'
                              : '当前队伍暂未绑定指导教师。'}
                          </p>
                        ) : (
                          <ul className="team-member-list">
                            {teamTeachers.map((teacher) => {
                              const display =
                                teacher.realName || teacher.username || teacher.userId.slice(0, 8);
                              return (
                                <li key={teacher.userId} className="team-member-row">
                                  <div>
                                    <strong>{display}</strong>
                                    <small>
                                      {teacher.username ? `@${teacher.username} · ` : ''}
                                      指导教师
                                      {teacher.department ? ` · ${teacher.department}` : ''}
                                    </small>
                                  </div>
                                  {teamDetail.myRole === 'leader' && (
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      disabled={!!busy}
                                      onClick={() =>
                                        void handleRemoveAdvisor(teacher.userId, display)
                                      }
                                    >
                                      <UserMinus size={12} />
                                      移除
                                    </button>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}

                        {teamDetail.myRole === 'leader' && (
                          <form
                            className="inline-create-form team-advisor-form"
                            onSubmit={handleAddAdvisor}
                          >
                            <input
                              placeholder="输入指导教师唯一 UUID"
                              value={advisorUuid}
                              onChange={(e) => setAdvisorUuid(e.target.value)}
                              maxLength={120}
                              disabled={!!busy}
                              aria-label="指导教师唯一 UUID"
                            />
                            <button
                              type="submit"
                              className="button primary small"
                              disabled={!!busy || !advisorUuid.trim()}
                            >
                              <UserPlus size={13} />
                              添加指导教师
                            </button>
                          </form>
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="subtle-note">
                  尚未加入或创建任何参赛队伍，可在下方新建队伍或输入队长发来的入队码。
                </p>
              )}

              <div className="join-two-forms">
                <form className="join-subform" onSubmit={handleCreateTeam}>
                  <h4>
                    <Plus size={14} /> 创建新参赛队伍（支持多队）
                  </h4>
                  <p className="subtle-note">
                    同一账号可创建多支参赛队伍，各队成员与比赛通知互不串扰。
                  </p>
                  <label>
                    队伍名称
                    <input
                      placeholder="例如：星海智航小队"
                      value={newTeamName}
                      onChange={(e) => setNewTeamName(e.target.value)}
                      maxLength={120}
                      disabled={!!busy}
                      required
                    />
                  </label>
                  {identityComplete ? (
                    <p className="subtle-note">
                      将自动使用你已锁定的实名资料：{identity?.profile.realName}（学号：
                      {identity?.profile.studentNumber}）
                    </p>
                  ) : (
                    <>
                      <label>
                        队长真实姓名
                        <input
                          placeholder="仅对本比赛教师看板展示"
                          value={leaderRealName}
                          onChange={(e) => setLeaderRealName(e.target.value)}
                          maxLength={120}
                          disabled={!!busy}
                          required
                        />
                      </label>
                      <label>
                        队长学号
                        <input
                          placeholder="同队学号唯一，加密保存"
                          value={leaderStudentNo}
                          onChange={(e) => setLeaderStudentNo(e.target.value)}
                          maxLength={80}
                          disabled={!!busy}
                          required
                        />
                      </label>
                    </>
                  )}
                  <button type="submit" className="button primary" disabled={!!busy}>
                    创建队伍
                  </button>
                </form>

                <form className="join-subform" onSubmit={handleJoinTeam}>
                  <h4>
                    <Users size={14} /> 凭队员入队码加入已有队伍
                  </h4>
                  <p className="subtle-note">
                    入队后将自动同步该队共享的通知工作区、行动清单与重要时间。
                  </p>
                  <label>
                    队员入队码
                    <input
                      placeholder="粘贴队长或教师发来的队伍邀请码"
                      value={joinTeamCode}
                      onChange={(e) => setJoinTeamCode(e.target.value)}
                      disabled={!!busy}
                      required
                    />
                  </label>
                  {identityComplete ? (
                    <p className="subtle-note">
                      将自动使用你已锁定的实名资料：{identity?.profile.realName}（学号：
                      {identity?.profile.studentNumber}）
                    </p>
                  ) : (
                    <>
                      <label>
                        真实姓名
                        <input
                          placeholder="填写本人真实姓名"
                          value={memberRealName}
                          onChange={(e) => setMemberRealName(e.target.value)}
                          maxLength={120}
                          disabled={!!busy}
                          required
                        />
                      </label>
                      <label>
                        学号
                        <input
                          placeholder="填写本人学号"
                          value={memberStudentNo}
                          onChange={(e) => setMemberStudentNo(e.target.value)}
                          maxLength={80}
                          disabled={!!busy}
                          required
                        />
                      </label>
                    </>
                  )}
                  <button
                    type="submit"
                    className="button secondary"
                    disabled={!!busy || joinTeamCode.trim().length < 24}
                  >
                    加入队伍
                  </button>
                </form>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
