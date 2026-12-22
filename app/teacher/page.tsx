'use client';

import UserAvatar, { OwnAvatar } from '../user-avatar';
import type { AccountAvatarView } from '../v2-types';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowRight,
  ArrowRightLeft,
  BookOpen,
  CheckCircle2,
  ClipboardCheck,
  Clock3,
  Copy,
  Edit3,
  FileArchive,
  FileText,
  GraduationCap,
  KeyRound,
  LayoutDashboard,
  LoaderCircle,
  LogOut,
  Menu,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Trophy,
  UserCog,
  Users,
  X,
} from 'lucide-react';
import type {
  AdvisedTeamSummary,
  CompetitionSummary,
  CompetitionTeacher,
  ExtendedStatus,
  InvitationCode,
  P1Workspace,
  TeacherAuthStatus,
  TeacherCompetitionContext,
  TeacherCompetitionDashboard,
  TeacherCompetitionNotice,
  TeacherCompetitionTeamRow,
  TeacherReviewQueueSubmission,
  TeacherTemplate,
} from '../v2-types';
import { formatBeijingDate } from '../v2-types';
import TeacherPublishPanel from './teacher-publish';
import TeacherReviewDrawer, { type ReviewDrawerTarget } from './teacher-review-drawer';
import TeacherApplyModal from './teacher-apply-modal';
import TeacherPassword from './teacher-password';
import TeacherShared from './teacher-shared';
import TeacherAssistant from './teacher-assistant';
import TeacherRosterTeamsPanel from './teacher-roster-teams';
import {
  AccountDeletionCooldownScreen,
  AccountSecurityDialog,
  IdentityCompletionModal,
} from '../account-identity-gate';

type TeacherNavKey =
  'overview' | 'publish' | 'competitions' | 'reviews' | 'templates' | 'shared' | 'assistant';

const navItems: {
  key: TeacherNavKey;
  label: string;
  desc: string;
  icon: typeof LayoutDashboard;
}[] = [
  {
    key: 'overview',
    label: '概览看板',
    desc: '按比赛与队伍追踪阅读、回执、材料缺口与提交进度',
    icon: LayoutDashboard,
  },
  {
    key: 'publish',
    label: '发布通知',
    desc: '直接导入并解析比赛通知，预览确认后下发参赛队伍',
    icon: Send,
  },
  {
    key: 'competitions',
    label: '比赛与队伍管理',
    desc: '创建赛事、签发队伍入赛码与协管教师码、查看参赛队伍',
    icon: Trophy,
  },
  {
    key: 'shared',
    label: '队伍共享资料',
    desc: '查看队伍共享事项、通知原文、待办与材料。',
    icon: BookOpen,
  },
  {
    key: 'assistant',
    label: '教师 AI 助手',
    desc: '查询授权范围内的赛事与队伍进度，或提出通用问题。',
    icon: Sparkles,
  },
  {
    key: 'reviews',
    label: '审核批注',
    desc: '审阅队伍主动提交的材料包快照并发表版本绑定批注',
    icon: ClipboardCheck,
  },
  {
    key: 'templates',
    label: '通知模板',
    desc: '沉淀本比赛高频通知模板，一键套用发起新一轮通知',
    icon: FileText,
  },
];

const materialStatusLabel: Record<string, string> = {
  not_started: '未开始',
  preparing: '准备中',
  uploaded: '已上传',
  revisions_needed: '待补正',
};

const gapReasonLabel: Record<string, string> = {
  required_not_ready: '必交未齐',
  format_mismatch: '格式不符',
  filename_mismatch: '命名不符',
  overdue: '已超期',
  signature_missing: '缺签字盖章',
  copies_insufficient: '份数不足',
};

function pct(rate: number) {
  return `${Math.round((rate || 0) * 100)}%`;
}

function formatTime(iso: string | null | undefined) {
  if (!iso) return '—';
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

export default function TeacherConsolePage() {
  const [status, setStatus] = useState<ExtendedStatus | null>(null);
  const avatarUserId = status?.user?.id;
  const updateAvatar = useCallback(
    (avatar: AccountAvatarView) => {
      setStatus((current) =>
        current?.user && current.user.id === avatarUserId
          ? { ...current, user: { ...current.user, avatar } }
          : current,
      );
    },
    [avatarUserId],
  );
  const [context, setContext] = useState<TeacherCompetitionContext | null>(null);
  const [workspaces, setWorkspaces] = useState<P1Workspace[]>([]);
  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);
  const [orgConfigured, setOrgConfigured] = useState(false);
  const [gateDeletionOpen, setGateDeletionOpen] = useState(false);
  const [sharedRevision, setSharedRevision] = useState(0);

  const [activeNav, setActiveNav] = useState<TeacherNavKey>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [selectedCompetitionId, setSelectedCompetitionId] = useState('');
  const [notices, setNotices] = useState<TeacherCompetitionNotice[]>([]);
  const [selectedNoticeId, setSelectedNoticeId] = useState('');
  const [templates, setTemplates] = useState<TeacherTemplate[]>([]);
  const [teachers, setTeachers] = useState<CompetitionTeacher[]>([]);
  const [preselectedTemplateId, setPreselectedTemplateId] = useState('');

  // 编辑比赛名称与描述
  const [editCompName, setEditCompName] = useState('');
  const [editCompDesc, setEditCompDesc] = useState('');
  const [editCompAllowMultiple, setEditCompAllowMultiple] = useState(false);
  const [editingComp, setEditingComp] = useState(false);

  const [dashboard, setDashboard] = useState<TeacherCompetitionDashboard | null>(null);
  const [teams, setTeams] = useState<TeacherCompetitionTeamRow[]>([]);
  const [teamsNextCursor, setTeamsNextCursor] = useState<string | null>(null);
  const [filterMaterialKey, setFilterMaterialKey] = useState('');
  const [filterTeamScope, setFilterTeamScope] = useState<
    'all' | 'claimed' | 'unclaimed' | 'gap' | 'submitted'
  >('all');

  const [reviewStatus, setReviewStatus] = useState<'pending' | 'reviewed' | 'all'>('pending');
  const [reviewQueue, setReviewQueue] = useState<TeacherReviewQueueSubmission[]>([]);
  const [reviewNextCursor, setReviewNextCursor] = useState<string | null>(null);
  const [reviewTarget, setReviewTarget] = useState<ReviewDrawerTarget | null>(null);

  // 比赛与邀请码表单状态
  const [newCompName, setNewCompName] = useState('');
  const [newCompDesc, setNewCompDesc] = useState('');
  const [newCompAllowMultiple, setNewCompAllowMultiple] = useState(false);
  const [collabJoinCode, setCollabJoinCode] = useState('');
  const [inviteRole, setInviteRole] = useState<'team' | 'teacher'>('team');
  const [inviteMaxUses, setInviteMaxUses] = useState(50);
  const [inviteExpiresHours, setInviteExpiresHours] = useState(168);
  const [generatedInvite, setGeneratedInvite] = useState<
    (InvitationCode & { role: 'team' | 'teacher' }) | null
  >(null);

  // 模板表单状态
  const [newTplName, setNewTplName] = useState('');
  const [newTplWorkspaceId, setNewTplWorkspaceId] = useState('');
  const [editingTplId, setEditingTplId] = useState('');
  const [editingTplName, setEditingTplName] = useState('');

  const [loading, setLoading] = useState(true);
  const [boardLoading, setBoardLoading] = useState(false);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');
  const [copiedUuid, setCopiedUuid] = useState(false);

  const metaReqSeqRef = useRef(0);
  const boardReqSeqRef = useRef(0);
  const reviewReqSeqRef = useRef(0);

  const filterPublishableWorkspaces = useCallback((wsList: P1Workspace[]) => {
    return wsList.filter(
      (w) =>
        (w.canUsePrivateWorkspace ?? (w.membershipRole ?? 'owner') === 'owner') &&
        !w.noticeId &&
        Array.isArray(w.documents) &&
        w.documents.length > 0 &&
        !w.documents.some((document) => document.sourceKind === 'meeting-note'),
    );
  }, []);

  const competitions = useMemo(() => context?.competitions || [], [context]);
  const advisedTeams: AdvisedTeamSummary[] = useMemo(
    () => (Array.isArray(context?.advisedTeams) ? context.advisedTeams : []),
    [context],
  );
  const selectedCompetition: CompetitionSummary | null = useMemo(
    () => competitions.find((c) => c.id === selectedCompetitionId) || null,
    [competitions, selectedCompetitionId],
  );
  const totalPendingReviews = useMemo(
    () => competitions.reduce((sum, c) => sum + (c.pendingReviewCount || 0), 0),
    [competitions],
  );

  const loadWorkspaces = useCallback(async () => {
    try {
      const wsRes = await fetch('/api/workspaces');
      if (wsRes.ok) {
        const wsList = (await wsRes.json()) as P1Workspace[];
        const owned = filterPublishableWorkspaces(wsList);
        setWorkspaces(owned);
        setNewTplWorkspaceId((prev) =>
          owned.some((w) => w.id === prev) ? prev : owned[0]?.id || '',
        );
      }
    } catch {
      /* 忽略源稿刷新异常 */
    }
  }, [filterPublishableWorkspaces]);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [statusRes, orgRes] = await Promise.all([
        fetch('/api/status'),
        fetch('/api/organizations').catch(() => null),
      ]);
      const statusData = (await statusRes.json()) as ExtendedStatus;
      const orgData = orgRes && orgRes.ok ? await orgRes.json().catch(() => null) : null;
      setOrgConfigured(Boolean(orgData?.configured));
      setStatus(statusData);
      if (statusData.deletion?.status === 'pending') return;
      if (statusData.auth || !statusData.user) return;
      if (
        orgData?.configured &&
        statusData.identity &&
        statusData.identity.required.length > 0 &&
        !statusData.identity.complete
      ) {
        return;
      }

      if (statusData.user.isAdmin) {
        window.location.replace('/admin');
        return;
      }
      const tStatus = statusData.user.teacherStatus;
      if (tStatus === 'none' || tStatus === 'rejected' || tStatus === 'expired') {
        setContext(null);
        setWorkspaces([]);
        return;
      }

      const [ctxRes, wsRes] = await Promise.all([
        fetch('/api/teacher/context'),
        fetch('/api/workspaces'),
      ]);
      if (ctxRes.ok) {
        const ctx = (await ctxRes.json()) as TeacherCompetitionContext;
        setContext(ctx);
        const list = Array.isArray(ctx.competitions) ? ctx.competitions : [];
        setSelectedCompetitionId((prev) =>
          list.some((c) => c.id === prev) ? prev : list[0]?.id || '',
        );
      } else {
        const errData = await ctxRes.json().catch(() => ({}));
        setError(errData.error || '加载教师比赛上下文失败');
      }
      if (wsRes.ok) {
        const wsList = (await wsRes.json()) as P1Workspace[];
        const owned = filterPublishableWorkspaces(wsList);
        setWorkspaces(owned);
        setNewTplWorkspaceId((prev) =>
          owned.some((w) => w.id === prev) ? prev : owned[0]?.id || '',
        );
      }
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '加载教师工作台失败');
    } finally {
      setLoading(false);
    }
  }, [filterPublishableWorkspaces]);

  const loadCompetitionMeta = useCallback(async (competitionId: string) => {
    const seq = ++metaReqSeqRef.current;
    if (!competitionId) {
      setNotices([]);
      setSelectedNoticeId('');
      setTemplates([]);
      setTeachers([]);
      return;
    }
    try {
      const [nRes, tRes, teacherRes] = await Promise.all([
        fetch(`/api/teacher/notices?competitionId=${encodeURIComponent(competitionId)}`),
        fetch(`/api/teacher/templates?competitionId=${encodeURIComponent(competitionId)}`),
        fetch(`/api/competitions/${encodeURIComponent(competitionId)}/teachers`),
      ]);
      if (seq !== metaReqSeqRef.current) return;
      if (nRes.ok) {
        const nData = await nRes.json();
        if (seq !== metaReqSeqRef.current) return;
        const list = Array.isArray(nData.notices)
          ? (nData.notices as TeacherCompetitionNotice[])
          : [];
        setNotices(list);
        setSelectedNoticeId((prev) => (list.some((n) => n.id === prev) ? prev : list[0]?.id || ''));
      } else {
        setNotices([]);
        setSelectedNoticeId('');
      }
      if (tRes.ok) {
        const tData = await tRes.json();
        if (seq !== metaReqSeqRef.current) return;
        setTemplates(Array.isArray(tData.templates) ? (tData.templates as TeacherTemplate[]) : []);
      } else {
        setTemplates([]);
      }
      if (teacherRes.ok) {
        const thData = await teacherRes.json();
        if (seq !== metaReqSeqRef.current) return;
        setTeachers(
          Array.isArray(thData.teachers) ? (thData.teachers as CompetitionTeacher[]) : [],
        );
      } else {
        setTeachers([]);
      }
    } catch {
      /* 单个比赛元数据请求失败时保留空态 */
    }
  }, []);

  const loadDashboardAndTeams = useCallback(
    async (
      competitionId: string,
      noticeId: string,
      materialKey: string,
      teamScope: 'all' | 'claimed' | 'unclaimed' | 'gap' | 'submitted',
    ) => {
      const seq = ++boardReqSeqRef.current;
      if (!competitionId) {
        setDashboard(null);
        setTeams([]);
        setTeamsNextCursor(null);
        setBoardLoading(false);
        return;
      }
      setBoardLoading(true);
      setTeams([]);
      setTeamsNextCursor(null);
      setError('');
      try {
        const dashParams = new URLSearchParams();
        if (noticeId) dashParams.set('noticeId', noticeId);

        const teamParams = new URLSearchParams({ limit: '50' });
        if (noticeId) teamParams.set('noticeId', noticeId);
        if (materialKey) teamParams.set('materialId', materialKey);
        if (teamScope && teamScope !== 'all') teamParams.set('status', teamScope);

        const [dashRes, teamRes] = await Promise.all([
          fetch(
            `/api/teacher/competitions/${encodeURIComponent(competitionId)}/dashboard${dashParams.toString() ? `?${dashParams.toString()}` : ''}`,
          ),
          fetch(
            `/api/teacher/competitions/${encodeURIComponent(competitionId)}/teams?${teamParams.toString()}`,
          ),
        ]);
        if (seq !== boardReqSeqRef.current) return;
        if (dashRes.ok) {
          const dashData = (await dashRes.json()) as TeacherCompetitionDashboard;
          if (seq !== boardReqSeqRef.current) return;
          setDashboard(dashData);
        } else {
          const dErr = await dashRes.json().catch(() => ({}));
          if (seq !== boardReqSeqRef.current) return;
          setError(dErr.error || '加载比赛看板失败');
        }
        if (teamRes.ok) {
          const tData = await teamRes.json();
          if (seq !== boardReqSeqRef.current) return;
          setTeams(Array.isArray(tData.teams) ? (tData.teams as TeacherCompetitionTeamRow[]) : []);
          setTeamsNextCursor(tData.nextCursor || null);
        } else {
          setTeams([]);
          setTeamsNextCursor(null);
        }
      } catch (reason) {
        if (seq !== boardReqSeqRef.current) return;
        setError(reason instanceof Error ? reason.message : '加载比赛看板与队伍下钻失败');
      } finally {
        if (seq === boardReqSeqRef.current) {
          setBoardLoading(false);
        }
      }
    },
    [],
  );

  const loadReviewQueue = useCallback(
    async (competitionId: string, statusFilter: 'pending' | 'reviewed' | 'all', cursor = '') => {
      const seq = ++reviewReqSeqRef.current;
      if (!competitionId) {
        setReviewQueue([]);
        setReviewNextCursor(null);
        setReviewLoading(false);
        return;
      }
      setReviewLoading(true);
      if (!cursor) {
        setReviewQueue([]);
        setReviewNextCursor(null);
      }
      try {
        const params = new URLSearchParams({
          status: statusFilter,
          limit: '50',
        });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(
          `/api/teacher/competitions/${encodeURIComponent(competitionId)}/review-queue?${params.toString()}`,
        );
        if (seq !== reviewReqSeqRef.current) return;
        if (res.ok) {
          const data = await res.json();
          if (seq !== reviewReqSeqRef.current) return;
          const list = Array.isArray(data.submissions)
            ? (data.submissions as TeacherReviewQueueSubmission[])
            : [];
          setReviewQueue((prev) => (cursor ? [...prev, ...list] : list));
          setReviewNextCursor(data.nextCursor || null);
        } else {
          if (!cursor) setReviewQueue([]);
          setReviewNextCursor(null);
        }
      } finally {
        if (seq === reviewReqSeqRef.current) {
          setReviewLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    setGeneratedInvite(null);
    setFilterMaterialKey('');
    setFilterTeamScope('all');
    void loadCompetitionMeta(selectedCompetitionId);
  }, [selectedCompetitionId, loadCompetitionMeta]);

  useEffect(() => {
    if (selectedCompetitionId) {
      void loadDashboardAndTeams(
        selectedCompetitionId,
        selectedNoticeId,
        filterMaterialKey,
        filterTeamScope,
      );
    } else {
      boardReqSeqRef.current++;
      setDashboard(null);
      setTeams([]);
      setTeamsNextCursor(null);
    }
  }, [
    selectedCompetitionId,
    selectedNoticeId,
    filterMaterialKey,
    filterTeamScope,
    loadDashboardAndTeams,
  ]);

  useEffect(() => {
    if (selectedCompetitionId) {
      void loadReviewQueue(selectedCompetitionId, reviewStatus);
    } else {
      setReviewQueue([]);
    }
  }, [selectedCompetitionId, reviewStatus, loadReviewQueue]);

  async function handleCreateCompetition(event: React.FormEvent) {
    event.preventDefault();
    if (!newCompName.trim()) return;
    setBusy('正在创建比赛…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch('/api/competitions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newCompName.trim(),
          description: newCompDesc.trim() || undefined,
          allowMultipleTeams: newCompAllowMultiple,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 403) void loadInitial();
        throw new Error(data.error || '创建比赛失败');
      }
      setNewCompName('');
      setNewCompDesc('');
      setNewCompAllowMultiple(false);
      await loadInitial();
      if (data.competition?.id) {
        setSelectedCompetitionId(data.competition.id);
        setActiveNav('competitions');
      }
      setNoticeMsg(
        `已创建比赛「${data.competition?.name || ''}」，现在可签发队伍入赛码或直接发布比赛通知。`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '创建比赛失败');
    } finally {
      setBusy('');
    }
  }

  async function handleUpdateCompetition(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedCompetitionId || !editCompName.trim()) return;
    setBusy('正在保存比赛信息…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/competitions/${encodeURIComponent(selectedCompetitionId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(selectedCompetition?.automatic ? {} : { name: editCompName.trim() }),
          description: editCompDesc.trim(),
          allowMultipleTeams: editCompAllowMultiple,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '更新比赛信息失败');
      setEditingComp(false);
      await loadInitial();
      setNoticeMsg('比赛信息与多队设置已更新。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '更新比赛信息失败');
    } finally {
      setBusy('');
    }
  }

  async function handleTransferCompetitionOwner(userId: string, label: string) {
    if (!selectedCompetitionId) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确定将比赛负责人移交给「${label}」吗？移交后对方成为负责人，你将转为协管教师。`,
      )
    ) {
      return;
    }
    setBusy('正在移交比赛负责人…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(selectedCompetitionId)}/transfer-owner`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '移交负责人失败');
      await loadInitial();
      await loadCompetitionMeta(selectedCompetitionId);
      setNoticeMsg(`已将比赛负责人移交给「${label}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '移交负责人失败');
    } finally {
      setBusy('');
    }
  }

  async function handleDeleteCompetition(comp: CompetitionSummary) {
    const confirmation = comp.automatic
      ? `确定删除同步比赛「${comp.name}」吗？相同标题和指导范围不会再次自动创建。`
      : `确定删除比赛「${comp.name}」吗？此操作不可撤销。`;
    if (typeof window !== 'undefined' && !window.confirm(confirmation)) {
      return;
    }
    setBusy('正在删除比赛…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/competitions/${encodeURIComponent(comp.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '删除比赛失败');
      setEditingComp(false);
      await loadInitial();
      setNoticeMsg(`已删除比赛「${comp.name}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '删除比赛失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRemoveCollaborator(userId: string) {
    if (!selectedCompetitionId) return;
    setBusy('正在移除协管教师…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(selectedCompetitionId)}/teachers/${encodeURIComponent(userId)}`,
        { method: 'DELETE' },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '移除协管教师失败');
      await loadCompetitionMeta(selectedCompetitionId);
      setNoticeMsg('已移除该协管教师权限。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '移除协管教师失败');
    } finally {
      setBusy('');
    }
  }

  async function handleJoinAsCollaborator(event: React.FormEvent) {
    event.preventDefault();
    if (!collabJoinCode.trim()) return;
    setBusy('正在验证协管教师邀请码…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch('/api/competitions/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: collabJoinCode.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '加入协作比赛失败');
      setCollabJoinCode('');
      await loadInitial();
      if (data.competition?.id) setSelectedCompetitionId(data.competition.id);
      setNoticeMsg(
        `已作为协管教师加入比赛「${data.competition?.name || ''}」，现在可签发队伍入赛码或发布比赛通知。`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '加入协作比赛失败');
    } finally {
      setBusy('');
    }
  }

  async function handleGenerateInvite() {
    if (!selectedCompetitionId) return;
    setBusy('正在生成比赛邀请码…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/competitions/${encodeURIComponent(selectedCompetitionId)}/invitations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            role: inviteRole,
            maxUses: inviteMaxUses,
            expiresInHours: inviteExpiresHours,
          }),
        },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '生成邀请码失败');
      setGeneratedInvite({
        ...(data.invitation as InvitationCode),
        role: inviteRole,
      });
      setNoticeMsg(
        inviteRole === 'team'
          ? '已生成队伍入赛码，请发给各参赛队伍队长使用。'
          : '已生成协管教师码，请发给需要共同管理本赛事的指导教师。',
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '生成邀请码失败');
    } finally {
      setBusy('');
    }
  }

  async function handleCreateTemplate(event: React.FormEvent) {
    event.preventDefault();
    if (!selectedCompetitionId || !newTplWorkspaceId || !newTplName.trim()) return;
    setBusy('正在保存通知模板…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch('/api/teacher/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          competitionId: selectedCompetitionId,
          workspaceId: newTplWorkspaceId,
          name: newTplName.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '保存模板失败');
      setNewTplName('');
      await loadCompetitionMeta(selectedCompetitionId);
      setNoticeMsg(`已保存模板「${data.template?.name || ''}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存模板失败');
    } finally {
      setBusy('');
    }
  }

  async function handleRenameTemplate(tplId: string) {
    if (!editingTplName.trim()) return;
    setBusy('正在更新模板名称…');
    setError('');
    try {
      const res = await fetch(`/api/teacher/templates/${encodeURIComponent(tplId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: editingTplName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '更新模板失败');
      setEditingTplId('');
      setEditingTplName('');
      await loadCompetitionMeta(selectedCompetitionId);
      setNoticeMsg('模板名称已更新。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '更新模板失败');
    } finally {
      setBusy('');
    }
  }

  async function handleDeleteTemplate(tpl: TeacherTemplate) {
    setBusy('正在删除模板…');
    setError('');
    try {
      const res = await fetch(`/api/teacher/templates/${encodeURIComponent(tpl.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '删除模板失败');
      await loadCompetitionMeta(selectedCompetitionId);
      setNoticeMsg(`已删除模板「${tpl.name}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '删除模板失败');
    } finally {
      setBusy('');
    }
  }

  async function loadMoreTeams() {
    if (!selectedCompetitionId || !teamsNextCursor) return;
    const seq = ++boardReqSeqRef.current;
    setBoardLoading(true);
    try {
      const params = new URLSearchParams({
        limit: '50',
        cursor: teamsNextCursor,
      });
      if (selectedNoticeId) params.set('noticeId', selectedNoticeId);
      if (filterMaterialKey) params.set('materialId', filterMaterialKey);
      if (filterTeamScope && filterTeamScope !== 'all') params.set('status', filterTeamScope);
      const res = await fetch(
        `/api/teacher/competitions/${encodeURIComponent(selectedCompetitionId)}/teams?${params.toString()}`,
      );
      if (seq !== boardReqSeqRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (seq !== boardReqSeqRef.current) return;
        const more = Array.isArray(data.teams) ? (data.teams as TeacherCompetitionTeamRow[]) : [];
        setTeams((prev) => [...prev, ...more]);
        setTeamsNextCursor(data.nextCursor || null);
      }
    } finally {
      if (seq === boardReqSeqRef.current) {
        setBoardLoading(false);
      }
    }
  }

  async function copyText(value: string, label = '邀请码') {
    try {
      await navigator.clipboard.writeText(value);
      setNoticeMsg(`${label}已复制到剪贴板。`);
    } catch {
      setError(`剪贴板不可用，请手动选中复制${label}。`);
    }
  }

  async function copyTeacherUuid(uuid: string) {
    try {
      await navigator.clipboard.writeText(uuid);
      setCopiedUuid(true);
      setNoticeMsg('我的教师 UUID 已复制到剪贴板，发给参赛队伍队长即可添加指导教师。');
      window.setTimeout(() => setCopiedUuid(false), 2200);
    } catch {
      setError('剪贴板不可用，请手动选中复制教师 UUID。');
    }
  }

  async function handleQuitAdvisedTeam(team: AdvisedTeamSummary) {
    const teamId = team.teamId || team.id || '';
    const teamName = team.teamName || team.name || '该队伍';
    if (!teamId) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确定退出对「${teamName}」的指导吗？退出后将不再作为该队指导教师。`)
    ) {
      return;
    }
    setBusy('正在退出队伍指导…');
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/teams/${encodeURIComponent(teamId)}/teachers/me`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '退出指导失败');
      await loadInitial();
      setNoticeMsg(`已退出对「${teamName}」的指导。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '退出指导失败');
    } finally {
      setBusy('');
    }
  }

  async function handleLogout() {
    setBusy('正在退出登录…');
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
      window.location.href = '/';
    } finally {
      setBusy('');
    }
  }

  const filteredTeams = teams;

  const currentNavMeta = navItems.find((item) => item.key === activeNav) || navItems[0];

  if (loading || status?.user?.isAdmin) {
    return (
      <main className="login-page">
        <div className="small-empty">
          <LoaderCircle size={24} className="spin" />
          <p>{status?.user?.isAdmin ? '正在进入管理后台…' : '正在进入知期教师工作台…'}</p>
        </div>
      </main>
    );
  }

  if (status?.deletion?.status === 'pending' && status.user) {
    return (
      <AccountDeletionCooldownScreen
        username={status.user.username}
        deletion={status.deletion}
        onCanceled={loadInitial}
        onLogout={handleLogout}
      />
    );
  }

  if (!status || status.auth || !status.user) {
    return (
      <main className="login-page">
        <div className="small-empty teacher-auth-gate">
          <span className="brand-icon">
            <GraduationCap size={26} />
          </span>
          <h2>请先登录知期教师账号</h2>
          <p className="subtle-note">
            请使用已认证的学校邮箱登录教师工作台，或切换到「教师」身份完成学校邮箱注册认证。
          </p>
          <div className="teacher-gate-actions">
            <Link href="/?role=teacher" className="button primary">
              前往教师登录
            </Link>
            <Link href="/?role=teacher&mode=register" className="button secondary">
              教师认证注册
            </Link>
          </div>
        </div>
      </main>
    );
  }

  const teacherStatus: TeacherAuthStatus | null | undefined = status.user.teacherStatus;
  const reviewDeadline = status.user.teacherReviewDeadline || null;
  const rejectReason = status.user.teacherRejectReason || null;
  const isBlockedTeacher =
    teacherStatus === 'none' || teacherStatus === 'rejected' || teacherStatus === 'expired';

  if (isBlockedTeacher) {
    const statusTitle =
      teacherStatus === 'rejected'
        ? '教师认证未通过'
        : teacherStatus === 'expired'
          ? '待审核教师权限已过期'
          : '尚未完成教师身份认证';
    const statusDesc =
      teacherStatus === 'rejected'
        ? '你的教师认证申请已被管理员驳回，请根据驳回原因修正资料后重新提交认证。'
        : teacherStatus === 'expired'
          ? '你的教师认证超过 7 个工作日未完成审核，待审核教师权限已由系统自动取消。重新提交学校邮箱认证后可再次申请。'
          : '当前登录账号尚未完成教师认证，暂无法使用教师工作台。请使用学校邮箱提交教师认证申请。';

    return (
      <main className="login-page">
        <section className="teacher-card teacher-status-gate">
          <div className="teacher-status-gate-head">
            <span className={`teacher-status-icon is-${teacherStatus}`}>
              {teacherStatus === 'rejected' ? (
                <ShieldAlert size={24} />
              ) : teacherStatus === 'expired' ? (
                <Clock3 size={24} />
              ) : (
                <GraduationCap size={24} />
              )}
            </span>
            <div>
              <span className={`pill-soft ${teacherStatus === 'none' ? '' : 'is-required'}`}>
                {teacherStatus === 'rejected'
                  ? '认证已驳回'
                  : teacherStatus === 'expired'
                    ? '待审核已过期'
                    : '未认证教师'}
              </span>
              <h1>{statusTitle}</h1>
            </div>
          </div>

          <p className="teacher-status-desc">{statusDesc}</p>

          {rejectReason && (
            <div className="teacher-reject-box" role="alert">
              <strong>管理员驳回原因</strong>
              <p>{rejectReason}</p>
            </div>
          )}

          {reviewDeadline && (
            <div className="teacher-deadline-meta">
              <Clock3 size={14} />
              <span>原审核截止日期：{formatBeijingDate(reviewDeadline)}（北京时间）</span>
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

          <div className="teacher-gate-actions">
            <button
              type="button"
              className="button primary"
              onClick={() => setApplyModalOpen(true)}
              disabled={!!busy}
            >
              <GraduationCap size={15} />
              {teacherStatus === 'none' ? '提交教师认证' : '重新提交教师认证'}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => void handleLogout()}
              disabled={!!busy}
            >
              <LogOut size={15} />
              退出登录
            </button>
          </div>
        </section>

        {applyModalOpen && (
          <TeacherApplyModal
            title={teacherStatus === 'none' ? '提交教师认证' : '重新提交教师认证'}
            onClose={() => setApplyModalOpen(false)}
            onSubmitted={async () => {
              setApplyModalOpen(false);
              setNoticeMsg('教师认证申请已重新提交，管理员将在 7 个工作日内完成审核。');
              await loadInitial();
            }}
          />
        )}
      </main>
    );
  }

  if (
    orgConfigured &&
    status.identity &&
    status.identity.required.length > 0 &&
    !status.identity.complete
  ) {
    return (
      <>
        <IdentityCompletionModal
          username={status.user.username}
          identity={status.identity}
          isAdmin={status.user.isAdmin}
          onCompleted={loadInitial}
          onOpenDeletion={() => setGateDeletionOpen(true)}
          onLogout={handleLogout}
        />
        <AccountSecurityDialog
          open={gateDeletionOpen}
          username={status.user.username}
          identity={status.identity}
          isAdmin={status.user.isAdmin}
          initialTab="deletion"
          onClose={() => setGateDeletionOpen(false)}
          onUpdated={loadInitial}
        />
      </>
    );
  }

  const username = context?.user?.username || status.user.username;
  const teacherRealName = status.identity?.profile?.realName || '';
  const teacherUuid = context?.user?.id || status.user.id || '';
  const isPendingTeacher = teacherStatus === 'pending';

  function openCompetitionManagement(competitionId?: string) {
    if (competitionId) setSelectedCompetitionId(competitionId);
    setActiveNav('competitions');
    document.querySelector('.teacher-scroll-body')?.scrollTo({ top: 0 });
  }

  function renderAdvisedTeamsCard() {
    return (
      <section className="teacher-card teacher-advised-card">
        <div className="teacher-card-head">
          <div>
            <h3>
              <GraduationCap size={17} />
              我指导的队伍（{advisedTeams.length}）
            </h3>
            <p className="subtle-note">
              {isPendingTeacher
                ? '当前处于待审核状态，通过管理员审核后可被队长添加为指导教师；审核通过后发给队长 UUID 即可直接绑定。'
                : '将你的教师 UUID 提供给参赛队伍队长即可直接加入指导关系，无需审批；可随时主动退出指导。'}
            </p>
          </div>
          {teacherUuid && (
            <div className="teacher-uuid-inline">
              <span className="subtle-note">我的教师 UUID</span>
              <code>{teacherUuid}</code>
              <button
                type="button"
                className="button secondary small"
                onClick={() => void copyTeacherUuid(teacherUuid)}
              >
                <Copy size={12} />
                {copiedUuid ? '已复制' : '复制 UUID'}
              </button>
            </div>
          )}
        </div>
        {advisedTeams.length === 0 ? (
          <p className="subtle-note">
            当前暂无被添加指导的参赛队伍。复制上方「我的教师
            UUID」发给队长，队长在「我的队伍」填入即可绑定。
          </p>
        ) : (
          <div className="teacher-table-wrap">
            <table className="teacher-table">
              <thead>
                <tr>
                  <th>队伍名称</th>
                  <th>队长</th>
                  <th>队员人数</th>
                  <th>关联比赛</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {advisedTeams.map((team) => {
                  const tid = team.teamId || team.id || '';
                  const tName = team.teamName || team.name || '未命名队伍';
                  const leaderDisplay =
                    team.leader?.realName || team.leader?.username || team.leaderName || '—';
                  const joined = team.competitions || [];
                  const manageable = joined.filter((entry) =>
                    competitions.some((competition) => competition.id === entry.id),
                  );
                  return (
                    <tr key={tid || tName}>
                      <td>
                        <strong>{tName}</strong>
                      </td>
                      <td>
                        {leaderDisplay !== '—' ? (
                          <span className="avatar-inline">
                            <UserAvatar
                              userId={team.leader?.userId}
                              realName={leaderDisplay}
                              avatarUrl={team.leader?.avatarUrl ?? team.leaderAvatarUrl}
                              size="xs"
                            />
                            {leaderDisplay}
                          </span>
                        ) : (
                          leaderDisplay
                        )}
                      </td>
                      <td>{team.memberCount ?? 0} 人</td>
                      <td>
                        {joined.length ? joined.map((c) => c.name).join('、') : '暂未入赛'}
                        {joined.length === 0 ? (
                          <p className="subtle-note">
                            共享事项同步后会在这里显示比赛。也可创建普通比赛并生成队伍入赛码，由队长在「队伍」中输入。
                          </p>
                        ) : (
                          manageable.length < joined.length && (
                            <p className="subtle-note">
                              指导教师可以指导队伍。管理相应比赛需要比赛负责人或协管权限，可向负责人索取协管教师码。
                            </p>
                          )
                        )}
                      </td>
                      <td>
                        {manageable.map((entry) => (
                          <button
                            key={entry.id}
                            type="button"
                            className="button secondary small"
                            onClick={() => openCompetitionManagement(entry.id)}
                          >
                            管理比赛{manageable.length > 1 ? ` · ${entry.name}` : ''}
                            {manageable.filter((other) => other.name === entry.name).length > 1 &&
                              (competitions.find((competition) => competition.id === entry.id)
                                ?.automatic
                                ? '（共享事项）'
                                : '（普通比赛）')}
                          </button>
                        ))}
                        {joined.length === 0 && (
                          <button
                            type="button"
                            className="button secondary small"
                            onClick={() => openCompetitionManagement()}
                          >
                            前往新建比赛
                          </button>
                        )}
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={!!busy}
                          onClick={() => void handleQuitAdvisedTeam(team)}
                        >
                          <LogOut size={12} />
                          退出指导
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    );
  }

  const content = (
    <div className="app-shell teacher-workspace-shell">
      {mobileMenuOpen && (
        <div className="teacher-mobile-mask" onClick={() => setMobileMenuOpen(false)} />
      )}

      <aside className={`sidebar teacher-sidebar ${mobileMenuOpen ? 'open' : ''}`}>
        <div className="brand teacher-sidebar-brand">
          <span className="brand-icon">
            <BookOpen size={20} />
          </span>
          <div>
            <strong>知期</strong>
            <small>教师工作台</small>
          </div>
          <button
            type="button"
            className="icon-button teacher-mobile-close"
            onClick={() => setMobileMenuOpen(false)}
            aria-label="关闭导航"
          >
            <X size={18} />
          </button>
        </div>

        <div className="teacher-comp-switcher">
          <label>
            <span>当前管理比赛</span>
            <select
              value={selectedCompetitionId}
              onChange={(e) => {
                setSelectedCompetitionId(e.target.value);
                setMobileMenuOpen(false);
              }}
              disabled={competitions.length === 0}
              aria-label="切换当前管理的比赛"
            >
              {competitions.length === 0 ? (
                <option value="">尚未创建比赛</option>
              ) : (
                competitions.map((comp) => (
                  <option key={comp.id} value={comp.id}>
                    {comp.name}（{comp.teamCount} 队）
                  </option>
                ))
              )}
            </select>
          </label>
        </div>

        <nav className="teacher-nav" aria-label="教师工作台栏目">
          <div className="nav-label">赛事管理</div>
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.key;
            const badge =
              item.key === 'reviews'
                ? (selectedCompetition?.pendingReviewCount ?? totalPendingReviews)
                : item.key === 'competitions'
                  ? competitions.length
                  : 0;
            return (
              <button
                key={item.key}
                type="button"
                className={`nav-item ${active ? 'active' : ''}`}
                onClick={() => {
                  setActiveNav(item.key);
                  setMobileMenuOpen(false);
                  const main = document.querySelector('.teacher-scroll-body');
                  if (main) main.scrollTo({ top: 0, behavior: 'smooth' });
                }}
              >
                <Icon size={17} />
                <span>{item.label}</span>
                {badge > 0 && (
                  <span className={`teacher-nav-badge ${item.key === 'reviews' ? 'is-alert' : ''}`}>
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="teacher-sidebar-footer">
          <div className="profile teacher-profile-card">
            <div className="profile-header">
              <UserAvatar
                userId={status.user.id}
                realName={teacherRealName}
                username={username}
                avatarUrl={status.user.avatar?.url}
                status={status.user.avatar?.status ?? 'none'}
                size="lg"
              />
              <div className="profile-identity">
                <div className="profile-name-row">
                  <strong>{teacherRealName || username}</strong>
                  <span className="profile-role-badge">
                    {isPendingTeacher ? '待审核教师' : '教师'}
                  </span>
                </div>
                <span className="profile-sub">
                  @{username} · {competitions.length} 场赛事
                </span>
              </div>
            </div>
            {teacherUuid && (
              <div className="teacher-uuid-sidebar-box">
                <div className="teacher-uuid-sidebar-head">
                  <span>我的教师 UUID</span>
                  <button
                    type="button"
                    className="teacher-uuid-copy-btn"
                    onClick={() => void copyTeacherUuid(teacherUuid)}
                  >
                    <Copy size={11} />
                    {copiedUuid ? '已复制' : '复制'}
                  </button>
                </div>
                <code title={teacherUuid}>{teacherUuid}</code>
                {isPendingTeacher && (
                  <small className="subtle-note">通过管理员审核后可被队长添加为指导教师</small>
                )}
              </div>
            )}
            <div className="profile-logout-row teacher-account-actions">
              <button
                type="button"
                className="profile-logout-btn"
                onClick={() => setSecurityOpen(true)}
                disabled={!!busy}
              >
                <UserCog size={14} />
                <span>账号安全</span>
              </button>
              <button
                type="button"
                className="profile-logout-btn"
                onClick={() => setPasswordOpen(true)}
                disabled={!!busy}
              >
                <KeyRound size={14} />
                <span>修改密码</span>
              </button>
              <button
                type="button"
                className="profile-logout-btn"
                onClick={() => void handleLogout()}
                disabled={!!busy}
              >
                <LogOut size={14} />
                <span>退出登录</span>
              </button>
            </div>
          </div>
        </div>
      </aside>

      <div className="teacher-stage">
        <header className="topbar teacher-topbar">
          <div className="teacher-topbar-left">
            <button
              type="button"
              className="icon-button teacher-mobile-trigger"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="打开导航"
            >
              <Menu size={20} />
            </button>
            <div className="teacher-breadcrumb">
              <span>知期 · 教师工作台</span>
              <span className="sep">/</span>
              <strong>{currentNavMeta.label}</strong>
              {selectedCompetition && activeNav !== 'shared' && activeNav !== 'assistant' && (
                <span className="teacher-comp-chip">
                  <Trophy size={12} />
                  {selectedCompetition.name}
                </span>
              )}
            </div>
          </div>
          <div className="topbar-right">
            <button
              type="button"
              className="button secondary small"
              onClick={async () => {
                if (activeNav === 'shared') {
                  setSharedRevision((current) => current + 1);
                  return;
                }
                if ((await loadInitial()) && selectedCompetitionId) {
                  void loadCompetitionMeta(selectedCompetitionId);
                  void loadDashboardAndTeams(
                    selectedCompetitionId,
                    selectedNoticeId,
                    filterMaterialKey,
                    filterTeamScope,
                  );
                  void loadReviewQueue(selectedCompetitionId, reviewStatus);
                }
              }}
              disabled={!!busy || boardLoading}
            >
              <RefreshCw size={13} className={boardLoading ? 'spin' : ''} />
              {activeNav === 'shared' ? '刷新共享资料' : '刷新'}
            </button>
          </div>
        </header>

        <main className="teacher-scroll-body">
          <div className="teacher-container">
            <div className="teacher-page-head">
              <div>
                <h1>{currentNavMeta.label}</h1>
                <p className="subtle-note">{currentNavMeta.desc}</p>
              </div>
              {selectedCompetition && activeNav === 'overview' && (
                <div className="teacher-head-actions">
                  <button
                    type="button"
                    className="button primary small"
                    onClick={() => setActiveNav('publish')}
                  >
                    <Send size={14} />
                    发布新通知
                  </button>
                </div>
              )}
            </div>

            {isPendingTeacher && (
              <div className="teacher-pending-banner" role="status">
                <Clock3 size={16} />
                <span>
                  教师认证审核中，管理员将在 7 个工作日内完成审核，截止{' '}
                  <strong>{formatBeijingDate(reviewDeadline)}</strong>
                  （北京时间）；到期未通过将自动取消教师权限。
                </span>
              </div>
            )}

            <div className="teacher-privacy-strip" role="note">
              <ShieldCheck size={15} />
              <span>
                可查看授权队伍的共享资料、成员与进度，以及队伍主动提交的材料包快照。学生个人条件、资格结论、问答记录和内部文件路径均受保护。
              </span>
            </div>

            {error && (
              <div role="alert" className="alert error">
                <AlertCircle size={16} />
                <span>{error}</span>
              </div>
            )}
            {noticeMsg && (
              <div role="status" className="alert success">
                <CheckCircle2 size={16} />
                <span>{noticeMsg}</span>
              </div>
            )}

            <div hidden={activeNav !== 'assistant'}>
              <TeacherAssistant />
            </div>

            {/* 首次使用三步引导空态（尚无任何比赛时，非“比赛管理”页也直接引导，或直接在空态建赛/加协作） */}
            {activeNav === 'shared' ? (
              <TeacherShared
                competitions={competitions}
                initialCompetitionId={selectedCompetitionId}
                revision={sharedRevision}
              />
            ) : activeNav === 'assistant' ? null : competitions.length === 0 &&
              activeNav !== 'competitions' ? (
              <div className="teacher-section-stack">
                {renderAdvisedTeamsCard()}
                <section className="teacher-card teacher-onboarding">
                  <div className="teacher-onboarding-hero">
                    <span className="teacher-onboarding-badge">
                      <Sparkles size={14} />
                      首次使用引导
                    </span>
                    <h2>三步开启赛事通知与队伍进度管理</h2>
                    <p className="subtle-note">
                      以「比赛 + 参赛队伍」为核心，告别群消息刷屏统计与逐人收材料的低效重复。
                    </p>
                  </div>

                  <div className="teacher-steps-grid">
                    <article className="teacher-step-card">
                      <span className="step-num">01</span>
                      <h3>创建比赛或加入协管</h3>
                      <p>建立赛事空间并明确责任人，支持邀请多位指导教师共同协管。</p>
                    </article>
                    <article className="teacher-step-card">
                      <span className="step-num">02</span>
                      <h3>签发队伍入赛码</h3>
                      <p>生成有时效的队伍入赛码，由参赛队伍队长凭码带领全队加入比赛。</p>
                    </article>
                    <article className="teacher-step-card">
                      <span className="step-num">03</span>
                      <h3>直传通知并追踪看板</h3>
                      <p>
                        在教师端直接导入解析通知并发布，实时查看各队已读、缺口与材料包审核队列。
                      </p>
                    </article>
                  </div>

                  <button
                    type="button"
                    className="button primary"
                    onClick={() => openCompetitionManagement()}
                  >
                    打开比赛与队伍管理
                  </button>
                </section>
              </div>
            ) : (
              <>
                {/* 栏目 1：概览看板 */}
                {activeNav === 'overview' && (
                  <div className="teacher-section-stack">
                    {renderAdvisedTeamsCard()}
                    <section className="teacher-card teacher-filter-bar">
                      <div className="teacher-filter-group">
                        <label className="teacher-inline-field">
                          <span>统计通知</span>
                          <select
                            value={selectedNoticeId}
                            onChange={(e) => {
                              setSelectedNoticeId(e.target.value);
                              setFilterMaterialKey('');
                            }}
                            disabled={notices.length === 0}
                          >
                            {notices.length === 0 ? (
                              <option value="">本比赛暂未发布通知</option>
                            ) : (
                              notices.map((n) => (
                                <option key={n.id} value={n.id}>
                                  {n.title}
                                  {n.dueAt ? `（截止 ${formatTime(n.dueAt)}）` : ''}
                                </option>
                              ))
                            )}
                          </select>
                        </label>
                        {filterMaterialKey && (
                          <button
                            type="button"
                            className="pill-filter-clear"
                            onClick={() => setFilterMaterialKey('')}
                          >
                            已筛选材料项
                            <X size={12} />
                          </button>
                        )}
                      </div>
                      {selectedCompetition && (
                        <div className="teacher-filter-meta">
                          <span>
                            参赛队伍 {dashboard?.summary.teamCount ?? selectedCompetition.teamCount}{' '}
                            支
                          </span>
                          <span>覆盖成员 {dashboard?.summary.memberCount ?? 0} 人</span>
                        </div>
                      )}
                    </section>

                    {dashboard && (
                      <>
                        <div className="teacher-kpi-grid five-cols">
                          <div className="teacher-kpi">
                            <span>参赛队伍 / 成员</span>
                            <strong>
                              {dashboard.summary.teamCount}
                              <small> 队</small>
                            </strong>
                            <em>
                              {dashboard.summary.memberCount} 人次
                              {typeof dashboard.summary.uniqueStudentCount === 'number'
                                ? `（去重 ${dashboard.summary.uniqueStudentCount} 人）`
                                : ''}
                            </em>
                          </div>
                          <div className="teacher-kpi">
                            <span>成员已读率</span>
                            <strong>{pct(dashboard.summary.readRate)}</strong>
                            <em>
                              {dashboard.summary.readCount} / {dashboard.summary.memberCount} 人已读
                            </em>
                          </div>
                          <div className="teacher-kpi">
                            <span>回执确认率</span>
                            <strong>{pct(dashboard.summary.confirmedRate)}</strong>
                            <em>
                              {dashboard.summary.confirmedCount} / {dashboard.summary.memberCount}{' '}
                              人已确认
                            </em>
                          </div>
                          <div
                            className={`teacher-kpi ${dashboard.summary.gapTeamCount > 0 ? 'warn' : ''}`}
                          >
                            <span>材料缺口队伍</span>
                            <strong>{pct(dashboard.summary.gapRate)}</strong>
                            <em>{dashboard.summary.gapTeamCount} 支队伍存在材料缺口</em>
                          </div>
                          <div className="teacher-kpi accent">
                            <span>材料包提交 / 待审</span>
                            <strong>
                              {dashboard.summary.packSubmissions.pending}
                              <small> 待审</small>
                            </strong>
                            <em>
                              共提交{' '}
                              {dashboard.summary.packSubmissions.submitted +
                                dashboard.summary.packSubmissions.reviewed}{' '}
                              份 · 已批注 {dashboard.summary.packSubmissions.reviewed} 份
                            </em>
                          </div>
                        </div>

                        {/* 堆叠进度条总览 */}
                        <section className="teacher-card teacher-progress-bars">
                          <div className="teacher-progress-row">
                            <div className="teacher-progress-label">
                              <span>成员通知触达与回执进度</span>
                              <strong>
                                已确认 {pct(dashboard.summary.confirmedRate)} · 已读{' '}
                                {pct(dashboard.summary.readRate)}
                              </strong>
                            </div>
                            <div className="stacked-bar" aria-label="已读与确认进度条">
                              <i
                                className="seg-confirmed"
                                style={{
                                  width: pct(dashboard.summary.confirmedRate),
                                }}
                                title={`已确认 ${pct(dashboard.summary.confirmedRate)}`}
                              />
                              <i
                                className="seg-read"
                                style={{
                                  width: pct(
                                    Math.max(
                                      0,
                                      dashboard.summary.readRate - dashboard.summary.confirmedRate,
                                    ),
                                  ),
                                }}
                                title="已读未确认"
                              />
                            </div>
                          </div>
                        </section>

                        {/* 材料聚合矩阵 */}
                        <section className="teacher-card">
                          <div className="teacher-card-head">
                            <div>
                              <h3>材料聚合矩阵（以队伍为单位）</h3>
                              <p className="subtle-note">
                                点击任意材料行即可按该材料项筛选下方参赛队伍下钻明细。
                              </p>
                            </div>
                          </div>
                          {dashboard.materialsMatrix.length === 0 ? (
                            <p className="subtle-note">
                              {notices.length === 0
                                ? '本比赛尚未发布通知，请前往「发布通知」导入解析并发布。'
                                : '尚无队伍领取当前通知，或当前通知未提取材料项。'}
                            </p>
                          ) : (
                            <div className="teacher-table-wrap">
                              <table className="teacher-table">
                                <thead>
                                  <tr>
                                    <th>材料名称</th>
                                    <th>要求</th>
                                    <th>已上传队伍</th>
                                    <th>存在缺口队伍</th>
                                    <th>待补正队伍</th>
                                    <th>快捷下钻</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {dashboard.materialsMatrix.map((mat) => {
                                    const active = filterMaterialKey === mat.materialKey;
                                    return (
                                      <tr
                                        key={mat.materialKey}
                                        className={active ? 'is-selected' : ''}
                                      >
                                        <td>
                                          <strong>{mat.label}</strong>
                                        </td>
                                        <td>
                                          <span
                                            className={`pill-soft ${mat.required ? 'is-required' : ''}`}
                                          >
                                            {mat.required ? '必交' : '选交'}
                                          </span>
                                        </td>
                                        <td>{mat.uploadedTeams} 队</td>
                                        <td className={mat.gapTeams > 0 ? 'text-danger' : ''}>
                                          {mat.gapTeams} 队
                                        </td>
                                        <td>{mat.revisionsNeededTeams} 队</td>
                                        <td>
                                          <button
                                            type="button"
                                            className="button secondary small"
                                            onClick={() =>
                                              setFilterMaterialKey(active ? '' : mat.materialKey)
                                            }
                                          >
                                            {active ? '取消筛选' : '按此项下钻'}
                                          </button>
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </section>
                      </>
                    )}

                    {/* 参赛队伍与成员白名单下钻表 */}
                    <section className="teacher-card">
                      <div className="teacher-card-head">
                        <div>
                          <h3>
                            <Users size={17} />
                            参赛队伍与成员下钻（{filteredTeams.length} 支队伍）
                          </h3>
                          <p className="subtle-note">
                            仅展示本比赛队伍与实名学号、阅读回执、材料四态及主动提交后的材料包版本。
                          </p>
                        </div>
                        <div className="teacher-seg-tabs" role="tablist" aria-label="队伍状态筛选">
                          {(
                            [
                              ['all', '全部队伍'],
                              ['claimed', '已领取'],
                              ['unclaimed', '未领取'],
                              ['gap', '有缺口'],
                              ['submitted', '已交包'],
                            ] as const
                          ).map(([key, label]) => (
                            <button
                              key={key}
                              type="button"
                              role="tab"
                              aria-selected={filterTeamScope === key}
                              className={filterTeamScope === key ? 'active' : ''}
                              onClick={() => setFilterTeamScope(key)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {boardLoading && teams.length === 0 ? (
                        <div className="small-empty">
                          <LoaderCircle size={20} className="spin" />
                          <p>正在加载队伍下钻数据…</p>
                        </div>
                      ) : filteredTeams.length === 0 ? (
                        <div className="small-empty">
                          <p>暂无符合筛选条件的参赛队伍。</p>
                        </div>
                      ) : (
                        <>
                          <div className="teacher-table-wrap">
                            <table className="teacher-table">
                              <thead>
                                <tr>
                                  <th>参赛队伍 / 队长</th>
                                  <th>成员回执（实名 · 学号）</th>
                                  <th>领取状态</th>
                                  <th>材料四态与缺口</th>
                                  <th>已提交材料包</th>
                                </tr>
                              </thead>
                              <tbody>
                                {filteredTeams.map((team) => {
                                  const subs =
                                    team.packSubmissions && team.packSubmissions.length > 0
                                      ? team.packSubmissions
                                      : team.latestSubmission
                                        ? [team.latestSubmission]
                                        : [];
                                  return (
                                    <tr key={team.teamId}>
                                      <td>
                                        <div className="teacher-team-cell">
                                          <strong>{team.teamName}</strong>
                                          <span className="subtle-note avatar-inline">
                                            {team.leader && (
                                              <UserAvatar
                                                userId={team.leader.userId}
                                                realName={team.leader.realName}
                                                avatarUrl={team.leader.avatarUrl}
                                                size="xs"
                                              />
                                            )}
                                            {team.hasLeader === false || !team.leaderName
                                              ? '暂无队长'
                                              : `队长：${team.leaderName}${
                                                  team.leaderStudentNumber
                                                    ? ` · ${team.leaderStudentNumber}`
                                                    : ''
                                                }`}
                                          </span>
                                        </div>
                                      </td>
                                      <td>
                                        <div className="teacher-member-pills">
                                          {team.members.map((m) => (
                                            <div key={m.memberId} className="teacher-member-line">
                                              <span className="avatar-inline">
                                                <UserAvatar
                                                  userId={m.userId}
                                                  username={m.username}
                                                  realName={m.realName}
                                                  avatarUrl={m.avatarUrl}
                                                  size="xs"
                                                />
                                                {m.displayName || m.realName}
                                                {m.studentNumber ? `(${m.studentNumber})` : ''}
                                                {m.role === 'leader' ? '·队长' : ''}
                                              </span>
                                              <span
                                                className={`pill-mini ${m.confirmedAt ? 'ok' : m.readAt ? 'info' : ''}`}
                                              >
                                                {m.confirmedAt
                                                  ? '已确认'
                                                  : m.readAt
                                                    ? '已读'
                                                    : '未读'}
                                              </span>
                                            </div>
                                          ))}
                                        </div>
                                      </td>
                                      <td>
                                        <span
                                          className={`pill-soft ${team.claimStatus === 'claimed' ? 'is-ok' : ''}`}
                                        >
                                          {team.claimStatus === 'claimed' ? '已领取' : '待队长领取'}
                                        </span>
                                      </td>
                                      <td>
                                        {team.materials.length === 0 ? (
                                          <span className="subtle-note">—</span>
                                        ) : (
                                          <div className="teacher-mat-chips">
                                            {team.materials.map((mat) => (
                                              <span
                                                key={mat.materialId}
                                                className={`mat-chip status-${mat.status}`}
                                              >
                                                {mat.label}：
                                                {materialStatusLabel[mat.status] || mat.status}
                                                {mat.gapReasons.length > 0 &&
                                                  `（${mat.gapReasons.map((g) => gapReasonLabel[g] || g).join('、')}）`}
                                              </span>
                                            ))}
                                          </div>
                                        )}
                                      </td>
                                      <td>
                                        {subs.length === 0 ? (
                                          <span className="subtle-note">未提交</span>
                                        ) : (
                                          <div className="teacher-sub-actions">
                                            {subs.map((sub) => (
                                              <button
                                                key={`${sub.packId}-${sub.version}`}
                                                type="button"
                                                className="button secondary small"
                                                onClick={() =>
                                                  setReviewTarget({
                                                    teamName: team.teamName,
                                                    leaderName: team.leaderName,
                                                    leaderStudentNumber: team.leaderStudentNumber,
                                                    noticeTitle:
                                                      notices.find((n) => n.id === selectedNoticeId)
                                                        ?.title || '',
                                                    workspaceId: sub.workspaceId,
                                                    packId: sub.packId,
                                                    version: sub.version,
                                                    submittedAt: sub.submittedAt,
                                                  })
                                                }
                                              >
                                                <FileArchive size={13} />v{sub.version} 审阅批注
                                              </button>
                                            ))}
                                          </div>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          {teamsNextCursor && (
                            <div className="teacher-load-more">
                              <button
                                type="button"
                                className="button secondary small"
                                disabled={boardLoading}
                                onClick={() => void loadMoreTeams()}
                              >
                                加载更多队伍
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </section>
                  </div>
                )}

                {/* 栏目 2：发布通知 */}
                {activeNav === 'publish' && (
                  <div className="teacher-section-stack">
                    <TeacherPublishPanel
                      competitions={competitions}
                      selectedCompetitionId={selectedCompetitionId}
                      onSelectCompetition={setSelectedCompetitionId}
                      workspaces={workspaces}
                      templates={templates}
                      preselectedTemplateId={preselectedTemplateId}
                      onClearPreselectedTemplate={() => setPreselectedTemplateId('')}
                      onWorkspacesChanged={loadWorkspaces}
                      onTemplatesChanged={() => loadCompetitionMeta(selectedCompetitionId)}
                      onPublished={async (created) => {
                        await loadInitial();
                        await loadCompetitionMeta(selectedCompetitionId);
                        if (created?.id) setSelectedNoticeId(created.id);
                      }}
                      onMessage={(msg) => setNoticeMsg(msg)}
                      onError={(msg) => setError(msg)}
                    />

                    <section className="teacher-card">
                      <div className="teacher-card-head">
                        <h3>本比赛已发布通知（{notices.length}）</h3>
                      </div>
                      {notices.length === 0 ? (
                        <p className="subtle-note">
                          当前比赛尚未发布通知，完成上方两步即可向全部参赛队伍下发。
                        </p>
                      ) : (
                        <div className="teacher-notice-list">
                          {notices.map((item) => (
                            <div key={item.id} className="teacher-notice-row">
                              <div>
                                <strong>{item.title}</strong>
                                <div className="teacher-notice-meta">
                                  <span>发布于 {formatTime(item.createdAt)}</span>
                                  <span>
                                    截止：
                                    {item.dueAt ? formatTime(item.dueAt) : '未设统一截止'}
                                  </span>
                                  <span>
                                    {item.requirePack ? '要求提交材料包' : '不强制材料包'}
                                  </span>
                                </div>
                              </div>
                              <button
                                type="button"
                                className="button secondary small"
                                onClick={() => {
                                  setSelectedNoticeId(item.id);
                                  setActiveNav('overview');
                                }}
                              >
                                查看看板
                                <ArrowRight size={13} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                )}

                {/* 栏目 3：比赛与队伍管理 */}
                {activeNav === 'competitions' && (
                  <div className="teacher-section-stack">
                    <div className="teacher-two-col">
                      <section className="teacher-card">
                        <div className="teacher-card-head">
                          <h3>
                            <Trophy size={17} />
                            我管理的比赛（{competitions.length}）
                          </h3>
                        </div>
                        <div className="teacher-comp-list">
                          {competitions.length === 0 && (
                            <p className="subtle-note">
                              暂无管理的比赛。可在下方创建比赛，或凭协管教师码加入。
                            </p>
                          )}
                          {competitions.map((comp) => (
                            <button
                              key={comp.id}
                              type="button"
                              className={`teacher-comp-item ${comp.id === selectedCompetitionId ? 'selected' : ''}`}
                              onClick={() => setSelectedCompetitionId(comp.id)}
                            >
                              <div className="teacher-comp-item-head">
                                <strong>{comp.name}</strong>
                                <span className="pill-soft">
                                  {comp.role === 'owner' ? '负责人' : '协管教师'}
                                </span>
                              </div>
                              {comp.description && <p>{comp.description}</p>}
                              <div className="teacher-comp-item-stats">
                                <span>{comp.teamCount} 支队伍</span>
                                <span>{comp.noticeCount} 条通知</span>
                                {comp.pendingReviewCount > 0 && (
                                  <span className="text-accent">
                                    {comp.pendingReviewCount} 份待审
                                  </span>
                                )}
                              </div>
                            </button>
                          ))}
                        </div>

                        <form
                          className="teacher-create-comp-form"
                          onSubmit={handleCreateCompetition}
                        >
                          <h4>新建比赛</h4>
                          <input
                            aria-label="比赛名称"
                            required
                            placeholder="比赛名称，如：第十届传智杯校内选拔赛"
                            value={newCompName}
                            onChange={(e) => setNewCompName(e.target.value)}
                            maxLength={120}
                            disabled={!!busy}
                          />
                          <input
                            aria-label="赛事简介（可选）"
                            placeholder="赛事简介（可选）"
                            value={newCompDesc}
                            onChange={(e) => setNewCompDesc(e.target.value)}
                            maxLength={2000}
                            disabled={!!busy}
                          />
                          <label className="account-check-row">
                            <input
                              type="checkbox"
                              checked={newCompAllowMultiple}
                              onChange={(e) => setNewCompAllowMultiple(e.target.checked)}
                              disabled={!!busy}
                            />
                            <span>允许同一学生参加本比赛多支队伍（默认关闭）</span>
                          </label>
                          <button
                            type="submit"
                            className="button primary small"
                            disabled={!!busy || !newCompName.trim()}
                          >
                            <Plus size={14} />
                            创建比赛
                          </button>
                        </form>
                      </section>

                      <div className="teacher-section-stack">
                        {selectedCompetition && (
                          <section className="teacher-card">
                            <div className="teacher-card-head">
                              <div>
                                <h3>
                                  <Edit3 size={16} />
                                  比赛设置与协管教师 · {selectedCompetition.name}
                                </h3>
                                <p className="subtle-note">
                                  {selectedCompetition.automatic
                                    ? '比赛名称来自共享事项，参赛队伍和协管教师随指导关系同步。'
                                    : '赛事负责人可修改比赛信息、移除协管教师或删除比赛。'}
                                </p>
                              </div>
                              <div className="teacher-template-actions">
                                {!editingComp && (
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    onClick={() => {
                                      setEditCompName(selectedCompetition.name);
                                      setEditCompDesc(selectedCompetition.description || '');
                                      setEditCompAllowMultiple(
                                        Boolean(selectedCompetition.allowMultipleTeams),
                                      );
                                      setEditingComp(true);
                                    }}
                                  >
                                    <Edit3 size={13} />
                                    编辑比赛
                                  </button>
                                )}
                                {selectedCompetition.role === 'owner' && (
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() =>
                                      void handleDeleteCompetition(selectedCompetition)
                                    }
                                  >
                                    <Trash2 size={13} />
                                    删除比赛
                                  </button>
                                )}
                              </div>
                            </div>

                            {editingComp && (
                              <form
                                className="teacher-create-comp-form"
                                onSubmit={handleUpdateCompetition}
                              >
                                {!selectedCompetition.automatic && (
                                  <input
                                    value={editCompName}
                                    onChange={(e) => setEditCompName(e.target.value)}
                                    maxLength={120}
                                    placeholder="比赛名称"
                                    disabled={!!busy}
                                  />
                                )}
                                <input
                                  value={editCompDesc}
                                  onChange={(e) => setEditCompDesc(e.target.value)}
                                  maxLength={2000}
                                  placeholder="赛事说明（可选）"
                                  disabled={!!busy}
                                />
                                <label className="account-check-row">
                                  <input
                                    type="checkbox"
                                    checked={editCompAllowMultiple}
                                    onChange={(e) => setEditCompAllowMultiple(e.target.checked)}
                                    disabled={!!busy}
                                  />
                                  <span>
                                    允许同一学生参加本比赛多支队伍（当前：
                                    {editCompAllowMultiple ? '已开启' : '已关闭'}）
                                  </span>
                                </label>
                                <div className="teacher-template-actions">
                                  <button
                                    type="submit"
                                    className="button primary small"
                                    disabled={!!busy || !editCompName.trim()}
                                  >
                                    保存修改
                                  </button>
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    onClick={() => setEditingComp(false)}
                                  >
                                    取消
                                  </button>
                                </div>
                              </form>
                            )}

                            <div className="teacher-roster-inline" style={{ marginTop: 12 }}>
                              {teachers.length === 0 ? (
                                <span className="subtle-note">
                                  {selectedCompetition.automatic
                                    ? '当前没有其他指导教师协管。'
                                    : '当前仅赛事负责人本人管理，可签发协管教师码邀请其他指导教师。'}
                                </span>
                              ) : (
                                teachers.map((t) => (
                                  <span key={t.userId} className="pill-soft">
                                    {t.username || t.userId.slice(0, 8)}（
                                    {t.role === 'owner' ? '负责人' : '协管教师'}）
                                    {!selectedCompetition.automatic &&
                                      selectedCompetition.role === 'owner' &&
                                      t.role !== 'owner' && (
                                        <>
                                          <button
                                            type="button"
                                            className="icon-button"
                                            style={{
                                              marginLeft: 4,
                                              width: 18,
                                              height: 18,
                                            }}
                                            title="移交比赛负责人"
                                            aria-label="移交比赛负责人"
                                            disabled={!!busy}
                                            onClick={() =>
                                              void handleTransferCompetitionOwner(
                                                t.userId,
                                                t.username || t.userId.slice(0, 8),
                                              )
                                            }
                                          >
                                            <ArrowRightLeft size={11} />
                                          </button>
                                          <button
                                            type="button"
                                            className="icon-button"
                                            style={{
                                              marginLeft: 2,
                                              width: 18,
                                              height: 18,
                                            }}
                                            aria-label="移除协管教师"
                                            disabled={!!busy}
                                            onClick={() => void handleRemoveCollaborator(t.userId)}
                                          >
                                            <X size={12} />
                                          </button>
                                        </>
                                      )}
                                  </span>
                                ))
                              )}
                            </div>
                          </section>
                        )}

                        {selectedCompetition && !selectedCompetition.automatic && (
                          <section className="teacher-card">
                            <div className="teacher-card-head">
                              <div>
                                <h3>
                                  <KeyRound size={17} />
                                  签发比赛邀请码 · {selectedCompetition.name}
                                </h3>
                                <p className="subtle-note">
                                  角色由后端签发码严格绑定：队伍码仅限队长凭码率队入赛，协管码用于添加指导教师。
                                </p>
                              </div>
                            </div>
                            <div className="teacher-invite-controls">
                              <label className="teacher-field">
                                <span>邀请码类型</span>
                                <select
                                  value={inviteRole}
                                  onChange={(e) =>
                                    setInviteRole(e.target.value as 'team' | 'teacher')
                                  }
                                  disabled={!!busy}
                                >
                                  <option value="team">队伍入赛码（发给参赛队伍队长）</option>
                                  <option value="teacher">协管教师码（发给协作指导教师）</option>
                                </select>
                              </label>
                              <div className="teacher-invite-nums">
                                <label className="teacher-field">
                                  <span>最多使用次数</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={100}
                                    value={inviteMaxUses}
                                    onChange={(e) =>
                                      setInviteMaxUses(
                                        Math.max(1, Math.min(100, Number(e.target.value) || 1)),
                                      )
                                    }
                                    disabled={!!busy}
                                  />
                                </label>
                                <label className="teacher-field">
                                  <span>有效期（小时）</span>
                                  <input
                                    type="number"
                                    min={1}
                                    max={720}
                                    value={inviteExpiresHours}
                                    onChange={(e) =>
                                      setInviteExpiresHours(
                                        Math.max(1, Math.min(720, Number(e.target.value) || 72)),
                                      )
                                    }
                                    disabled={!!busy}
                                  />
                                </label>
                              </div>
                              <button
                                type="button"
                                className="button primary small"
                                onClick={() => void handleGenerateInvite()}
                                disabled={!!busy}
                              >
                                <KeyRound size={14} />
                                生成
                                {inviteRole === 'team' ? '队伍入赛码' : '协管教师码'}
                              </button>
                            </div>

                            {generatedInvite && (
                              <div className="teacher-generated-code">
                                <div className="teacher-generated-meta">
                                  <span className="pill-soft">
                                    {generatedInvite.role === 'team' ? '队伍入赛码' : '协管教师码'}
                                  </span>
                                  <span>
                                    上限 {generatedInvite.maxUses} 次 · 有效期至{' '}
                                    {formatTime(generatedInvite.expiresAt)}
                                  </span>
                                </div>
                                <div className="invite-code-row">
                                  <code>{generatedInvite.code}</code>
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    onClick={() => void copyText(generatedInvite.code)}
                                  >
                                    <Copy size={13} />
                                    复制
                                  </button>
                                </div>
                              </div>
                            )}
                          </section>
                        )}

                        <section className="teacher-card">
                          <div className="teacher-card-head">
                            <h3>凭协管教师码加入比赛</h3>
                          </div>
                          <form className="inline-create-form" onSubmit={handleJoinAsCollaborator}>
                            <input
                              aria-label="协管教师邀请码"
                              placeholder="粘贴其他教师发来的协管教师邀请码"
                              value={collabJoinCode}
                              onChange={(e) => setCollabJoinCode(e.target.value)}
                              disabled={!!busy}
                            />
                            <button
                              type="submit"
                              className="button secondary small"
                              disabled={!!busy || collabJoinCode.trim().length < 24}
                            >
                              加入协管
                            </button>
                          </form>
                        </section>
                      </div>
                    </div>

                    {selectedCompetition && (
                      <TeacherRosterTeamsPanel
                        competition={selectedCompetition}
                        teams={teams}
                        teacherStatus={teacherStatus || 'verified'}
                        onChanged={async () => {
                          await loadInitial();
                          if (selectedCompetitionId) {
                            await Promise.all([
                              loadCompetitionMeta(selectedCompetitionId),
                              loadDashboardAndTeams(
                                selectedCompetitionId,
                                selectedNoticeId,
                                filterMaterialKey,
                                filterTeamScope,
                              ),
                            ]);
                          }
                        }}
                      />
                    )}
                  </div>
                )}

                {/* 栏目 4：审核批注队列 */}
                {activeNav === 'reviews' && (
                  <section className="teacher-card">
                    <div className="teacher-card-head">
                      <div>
                        <h3>
                          <ClipboardCheck size={17} />
                          材料包审核队列
                        </h3>
                        <p className="subtle-note">
                          仅展示各参赛队伍主动提交审核的材料包快照，草稿未提交前对教师不可见。
                        </p>
                      </div>
                      <div className="teacher-seg-tabs" role="tablist" aria-label="审核状态筛选">
                        {(
                          [
                            ['pending', '待审核'],
                            ['reviewed', '已批注'],
                            ['all', '全部提交'],
                          ] as const
                        ).map(([key, label]) => (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={reviewStatus === key}
                            className={reviewStatus === key ? 'active' : ''}
                            onClick={() => setReviewStatus(key)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {reviewLoading && reviewQueue.length === 0 ? (
                      <div className="small-empty">
                        <LoaderCircle size={20} className="spin" />
                        <p>正在加载审核队列…</p>
                      </div>
                    ) : reviewQueue.length === 0 ? (
                      <div className="small-empty">
                        <FileArchive size={26} />
                        <p>当前筛选下暂无已提交的材料包。</p>
                      </div>
                    ) : (
                      <>
                        <div className="teacher-review-list">
                          {reviewQueue.map((item) => (
                            <article
                              key={`${item.packId}-${item.version}`}
                              className="teacher-review-card"
                            >
                              <div className="teacher-review-card-main">
                                <div className="teacher-review-card-top">
                                  <strong>{item.teamName}</strong>
                                  <span
                                    className={`pill-soft ${item.status === 'pending' ? 'is-required' : 'is-ok'}`}
                                  >
                                    {item.status === 'pending' ? '待审核' : '已批注'}
                                  </span>
                                  <span className="pill-soft">v{item.version}</span>
                                </div>
                                <div className="teacher-review-card-meta">
                                  <span className="avatar-inline">
                                    {item.leaderName && (
                                      <UserAvatar
                                        realName={item.leaderName}
                                        avatarUrl={item.leaderAvatarUrl}
                                        size="xs"
                                      />
                                    )}
                                    队长：{item.leaderName || '—'}
                                  </span>
                                  <span>所属通知：{item.noticeTitle}</span>
                                  <span>提交时间：{formatTime(item.submittedAt)}</span>
                                  <span>批注：{item.annotationCount} 条</span>
                                </div>
                              </div>
                              <button
                                type="button"
                                className="button primary small"
                                onClick={() =>
                                  setReviewTarget({
                                    teamName: item.teamName,
                                    leaderName: item.leaderName,
                                    noticeTitle: item.noticeTitle,
                                    workspaceId: item.workspaceId,
                                    packId: item.packId,
                                    version: item.version,
                                    submittedAt: item.submittedAt,
                                  })
                                }
                              >
                                打开审阅与批注
                              </button>
                            </article>
                          ))}
                        </div>
                        {reviewNextCursor && (
                          <div className="teacher-load-more">
                            <button
                              type="button"
                              className="button secondary small"
                              disabled={reviewLoading}
                              onClick={() =>
                                void loadReviewQueue(
                                  selectedCompetitionId,
                                  reviewStatus,
                                  reviewNextCursor,
                                )
                              }
                            >
                              加载更多记录
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </section>
                )}

                {/* 栏目 5：通知模板 */}
                {activeNav === 'templates' && (
                  <div className="teacher-section-stack">
                    <section className="teacher-card">
                      <div className="teacher-card-head">
                        <div>
                          <h3>
                            <Plus size={16} />
                            沉淀新通知模板
                          </h3>
                          <p className="subtle-note">
                            选择一份已解析的比赛通知源稿保存为当前比赛的结构化模板，后续发新通知可直接套用。
                          </p>
                        </div>
                      </div>
                      <form className="teacher-template-create" onSubmit={handleCreateTemplate}>
                        <input
                          placeholder="模板名称，例如：省赛终审材料提交通知模板"
                          value={newTplName}
                          onChange={(e) => setNewTplName(e.target.value)}
                          maxLength={160}
                          disabled={!!busy}
                        />
                        <select
                          value={newTplWorkspaceId}
                          onChange={(e) => setNewTplWorkspaceId(e.target.value)}
                          disabled={!!busy || workspaces.length === 0}
                        >
                          {workspaces.length === 0 ? (
                            <option value="">暂无已解析源稿（请先在「发布通知」导入解析）</option>
                          ) : (
                            workspaces.map((ws) => (
                              <option key={ws.id} value={ws.id}>
                                {ws.title}（{ws.fields.length} 条要求）
                              </option>
                            ))
                          )}
                        </select>
                        <button
                          type="submit"
                          className="button primary small"
                          disabled={!!busy || !newTplName.trim() || !newTplWorkspaceId}
                        >
                          保存模板
                        </button>
                      </form>
                    </section>

                    <section className="teacher-card">
                      <div className="teacher-card-head">
                        <h3>
                          <FileText size={16} />
                          本比赛通知模板（{templates.length}）
                        </h3>
                      </div>
                      {templates.length === 0 ? (
                        <p className="subtle-note">
                          本比赛暂无通知模板，可在上方或发布通知时勾选保存。
                        </p>
                      ) : (
                        <div className="teacher-template-list">
                          {templates.map((tpl) => (
                            <div key={tpl.id} className="teacher-template-row">
                              {editingTplId === tpl.id ? (
                                <div className="teacher-template-edit">
                                  <input
                                    value={editingTplName}
                                    onChange={(e) => setEditingTplName(e.target.value)}
                                    maxLength={160}
                                    disabled={!!busy}
                                  />
                                  <button
                                    type="button"
                                    className="button primary small"
                                    onClick={() => void handleRenameTemplate(tpl.id)}
                                    disabled={!!busy || !editingTplName.trim()}
                                  >
                                    保存
                                  </button>
                                  <button
                                    type="button"
                                    className="button secondary small"
                                    onClick={() => {
                                      setEditingTplId('');
                                      setEditingTplName('');
                                    }}
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <>
                                  <div>
                                    <strong>{tpl.name}</strong>
                                    <span className="subtle-note">
                                      创建于 {formatTime(tpl.createdAt)}
                                    </span>
                                  </div>
                                  <div className="teacher-template-actions">
                                    <button
                                      type="button"
                                      className="button primary small"
                                      onClick={() => {
                                        setPreselectedTemplateId(tpl.id);
                                        setActiveNav('publish');
                                      }}
                                    >
                                      使用模板发布
                                    </button>
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      onClick={() => {
                                        setEditingTplId(tpl.id);
                                        setEditingTplName(tpl.name);
                                      }}
                                      aria-label="重命名模板"
                                    >
                                      <Edit3 size={13} />
                                      重命名
                                    </button>
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      onClick={() => void handleDeleteTemplate(tpl)}
                                      disabled={!!busy}
                                      aria-label="删除模板"
                                    >
                                      <Trash2 size={13} />
                                      删除
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                )}
              </>
            )}
          </div>
        </main>
      </div>

      {passwordOpen && <TeacherPassword onClose={() => setPasswordOpen(false)} />}
      <AccountSecurityDialog
        open={securityOpen}
        userId={status.user.id}
        avatar={status.user.avatar}
        canUploadAvatar={teacherStatus === 'verified' && !status.user.isAdmin}
        onAvatarChanged={updateAvatar}
        username={username}
        identity={status.identity}
        isAdmin={status.user.isAdmin}
        onClose={() => setSecurityOpen(false)}
        onUpdated={loadInitial}
      />
      <TeacherReviewDrawer
        target={reviewTarget}
        onClose={() => setReviewTarget(null)}
        onAnnotated={async () => {
          await loadInitial();
          if (selectedCompetitionId) {
            await loadDashboardAndTeams(
              selectedCompetitionId,
              selectedNoticeId,
              filterMaterialKey,
              filterTeamScope,
            );
            await loadReviewQueue(selectedCompetitionId, reviewStatus);
          }
        }}
      />
    </div>
  );
  return (
    <OwnAvatar.Provider value={{ userId: status.user.id, avatar: status.user.avatar }}>
      {content}
    </OwnAvatar.Provider>
  );
}
