'use client';

import AvatarReviewPanel from './avatar-review-panel';
import UserAvatar from '../user-avatar';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  AlertCircle,
  Archive,
  BookOpen,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock3,
  Cpu,
  Edit3,
  GraduationCap,
  ImageIcon,
  KeyRound,
  LayoutDashboard,
  LoaderCircle,
  LogOut,
  Mail,
  Menu,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Trophy,
  UserCheck,
  UserCog,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AdminOverviewResponse,
  AdminTeacherApplication,
  AdminTeachersListResponse,
  AdminTeamRow,
  AdminTeamsListResponse,
  AdminUserRow,
  AdminUsersListResponse,
  ExtendedStatus,
  TeacherAuthStatus,
} from '../v2-types';
import { formatBeijingDate, formatBeijingDateTime } from '../v2-types';
import {
  EXISTING_PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_PLACEHOLDER,
} from '@/lib/password-policy';

const MailSettingsDialog = dynamic(() => import('../mail-settings-dialog'));
const ModelSettingsDialog = dynamic(() => import('../model-settings-dialog'));
import {
  AdminDeletionsArchivesPanel,
  AdminOrganizationsPanel,
  AdminUserIdentityModal,
} from './admin-account-panels';

export type AdminNavKey =
  'overview' | 'organizations' | 'users' | 'teachers' | 'avatars' | 'teams' | 'deletions';
type TeacherFilterStatus = 'pending' | 'verified' | 'rejected' | 'expired' | 'all';

const navItems: {
  key: AdminNavKey;
  label: string;
  desc: string;
  icon: typeof LayoutDashboard;
}[] = [
  {
    key: 'overview',
    label: '站点总览',
    desc: '全站用户、教师认证、参赛队伍、比赛与通知核心指标与近期注册动态',
    icon: LayoutDashboard,
  },
  {
    key: 'organizations',
    label: '组织架构',
    desc: '维护学校 → 系部 → 班级三级字典（支持增改停用与引用保护）',
    icon: Building2,
  },
  {
    key: 'users',
    label: '用户管理',
    desc: '检索全站账号，展示实名/学号/学校/系部/班级/性别，支持管理员更正资料与审计',
    icon: UserCog,
  },
  {
    key: 'teachers',
    label: '教师授权',
    desc: '审核学校邮箱认证申请（7 个工作日内处理），记录通过与驳回原因',
    icon: UserCheck,
  },
  {
    key: 'avatars',
    label: '头像审核',
    desc: '查看头像审核队列与私有预览，人工通过或驳回',
    icon: ImageIcon,
  },
  {
    key: 'teams',
    label: '队伍管理',
    desc: '查看全站参赛队伍、队长、队员构成、指导教师与关联赛事',
    icon: Users,
  },
  {
    key: 'deletions',
    label: '注销与归档',
    desc: '查看 72 小时冷静期待注销账号队列及教师注销/软归档比赛只读档案',
    icon: Archive,
  },
];

const teacherFilterTabs: { key: TeacherFilterStatus; label: string }[] = [
  { key: 'pending', label: '待审核' },
  { key: 'verified', label: '已通过' },
  { key: 'rejected', label: '已驳回' },
  { key: 'expired', label: '已过期' },
  { key: 'all', label: '全部申请' },
];

const statusLabelMap: Record<TeacherAuthStatus, string> = {
  pending: '待审核',
  verified: '已认证',
  rejected: '已驳回',
  expired: '已过期',
  none: '未申请',
};

function roleLabel(role: string, isAdmin?: boolean, teacherStatus?: TeacherAuthStatus) {
  if (isAdmin || role === 'admin') return '站点管理员';
  if (teacherStatus === 'verified' || role === 'teacher') return '认证教师';
  if (teacherStatus === 'pending') return '待审核教师';
  return '学生';
}

function statusPillClass(status: TeacherAuthStatus) {
  if (status === 'verified') return 'is-ok';
  if (status === 'rejected' || status === 'expired') return 'is-required';
  if (status === 'pending') return 'is-pending';
  return '';
}

export default function AdminConsole({ initialTab = 'overview' }: { initialTab?: AdminNavKey }) {
  const [status, setStatus] = useState<ExtendedStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeNav, setActiveNav] = useState<AdminNavKey>(initialTab);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // 总览
  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);

  // 用户管理
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [avatarRevision, setAvatarRevision] = useState(0);
  const [identityEditUser, setIdentityEditUser] = useState<AdminUserRow | null>(null);
  const [usersCursor, setUsersCursor] = useState<string | null>(null);
  const [usersLoading, setUsersLoading] = useState(false);
  const [userQuery, setUserQuery] = useState('');
  const [userRoleFilter, setUserRoleFilter] = useState('');
  const [userStatusFilter, setUserStatusFilter] = useState('');

  // 教师授权审核
  const [teacherFilter, setTeacherFilter] = useState<TeacherFilterStatus>('pending');
  const [applications, setApplications] = useState<AdminTeacherApplication[]>([]);
  const [appsCursor, setAppsCursor] = useState<string | null>(null);
  const [appsLoading, setAppsLoading] = useState(false);

  // 队伍管理
  const [teams, setTeams] = useState<AdminTeamRow[]>([]);
  const [teamsCursor, setTeamsCursor] = useState<string | null>(null);
  const [teamsLoading, setTeamsLoading] = useState(false);
  const [teamQuery, setTeamQuery] = useState('');
  const [expandedTeamIds, setExpandedTeamIds] = useState<Record<string, boolean>>({});

  // 弹窗：驳回申请 / 授权教师 / 撤销教师
  const [rejectTarget, setRejectTarget] = useState<AdminTeacherApplication | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const [grantTarget, setGrantTarget] = useState<{
    userId: string;
    label: string;
  } | null>(null);
  const [grantNote, setGrantNote] = useState('');

  const [revokeTarget, setRevokeTarget] = useState<{
    userId: string;
    label: string;
  } | null>(null);
  const [revokeReason, setRevokeReason] = useState('');

  const [busyUserId, setBusyUserId] = useState('');
  const [error, setError] = useState('');
  const [noticeMsg, setNoticeMsg] = useState('');
  const [settingsDialog, setSettingsDialog] = useState<'model' | 'mail' | 'password' | null>(null);

  const overviewReqSeqRef = useRef(0);
  const usersReqSeqRef = useRef(0);
  const appsReqSeqRef = useRef(0);
  const teamsReqSeqRef = useRef(0);

  const redirectAdminLogin = useCallback(() => {
    setStatus(null);
    setOverview(null);
    setUsers([]);
    setUsersCursor(null);
    setApplications([]);
    setAppsCursor(null);
    setTeams([]);
    setTeamsCursor(null);
  }, []);

  const handleAdminUnauthorized = useCallback(
    (res: Response, data: { code?: string; error?: string }) => {
      if (res.status === 401 || data?.code === 'ADMIN_AUTH_REQUIRED') {
        redirectAdminLogin();
        return true;
      }
      return false;
    },
    [redirectAdminLogin],
  );

  const loadSession = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/status');
      const data = (await res.json()) as ExtendedStatus;
      setStatus(data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '读取会话状态失败');
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  const loadOverview = useCallback(async () => {
    const seq = ++overviewReqSeqRef.current;
    setOverviewLoading(true);
    setError('');
    try {
      const res = await fetch('/api/admin/overview');
      const data = (await res.json().catch(() => ({}))) as Partial<AdminOverviewResponse> & {
        code?: string;
        error?: string;
      };
      if (seq !== overviewReqSeqRef.current) return;
      if (handleAdminUnauthorized(res, data)) return;
      if (!res.ok) throw new Error(data.error || `读取管理后台总览失败（HTTP ${res.status}）`);
      if (data.stats) {
        setOverview({
          stats: data.stats,
          recentUsers: Array.isArray(data.recentUsers) ? data.recentUsers : [],
        });
      }
    } catch (reason) {
      if (seq !== overviewReqSeqRef.current) return;
      setError(reason instanceof Error ? reason.message : '读取站点总览失败');
    } finally {
      if (seq === overviewReqSeqRef.current) {
        setOverviewLoading(false);
      }
    }
  }, [handleAdminUnauthorized]);

  const loadUsers = useCallback(
    async (cursor = '') => {
      const seq = ++usersReqSeqRef.current;
      setUsersLoading(true);
      setError('');
      if (!cursor) {
        setUsers([]);
        setUsersCursor(null);
      }
      try {
        const params = new URLSearchParams({ limit: '30' });
        if (userQuery.trim()) params.set('q', userQuery.trim());
        if (userRoleFilter) params.set('role', userRoleFilter);
        if (userStatusFilter) params.set('status', userStatusFilter);
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`/api/admin/users?${params.toString()}`);
        const data = (await res.json().catch(() => ({}))) as Partial<AdminUsersListResponse> & {
          code?: string;
          error?: string;
        };
        if (seq !== usersReqSeqRef.current) return;
        if (handleAdminUnauthorized(res, data)) return;
        if (!res.ok) throw new Error(data.error || `读取用户列表失败（HTTP ${res.status}）`);
        const rows = Array.isArray(data.users) ? data.users : [];
        setUsers((prev) => (cursor ? [...prev, ...rows] : rows));
        setUsersCursor(data.nextCursor || null);
      } catch (reason) {
        if (seq !== usersReqSeqRef.current) return;
        if (!cursor) {
          setUsers([]);
          setUsersCursor(null);
        }
        setError(reason instanceof Error ? reason.message : '读取用户列表失败');
      } finally {
        if (seq === usersReqSeqRef.current) {
          setUsersLoading(false);
        }
      }
    },
    [userQuery, userRoleFilter, userStatusFilter, handleAdminUnauthorized],
  );

  const loadApplications = useCallback(
    async (targetFilter: TeacherFilterStatus, cursor = '') => {
      const seq = ++appsReqSeqRef.current;
      setAppsLoading(true);
      setError('');
      if (!cursor) {
        setApplications([]);
        setAppsCursor(null);
      }
      try {
        const params = new URLSearchParams({
          status: targetFilter,
          limit: '30',
        });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`/api/admin/teachers?${params.toString()}`);
        const data = (await res.json().catch(() => ({}))) as Partial<AdminTeachersListResponse> & {
          code?: string;
          error?: string;
        };
        if (seq !== appsReqSeqRef.current) return;
        if (handleAdminUnauthorized(res, data)) return;
        if (!res.ok) throw new Error(data.error || `读取教师认证列表失败（HTTP ${res.status}）`);
        const items = Array.isArray(data.applications) ? data.applications : [];
        setApplications((prev) => (cursor ? [...prev, ...items] : items));
        setAppsCursor(data.nextCursor || null);
      } catch (reason) {
        if (seq !== appsReqSeqRef.current) return;
        if (!cursor) {
          setApplications([]);
          setAppsCursor(null);
        }
        setError(reason instanceof Error ? reason.message : '加载教师认证列表失败');
      } finally {
        if (seq === appsReqSeqRef.current) {
          setAppsLoading(false);
        }
      }
    },
    [handleAdminUnauthorized],
  );

  const loadTeams = useCallback(
    async (cursor = '') => {
      const seq = ++teamsReqSeqRef.current;
      setTeamsLoading(true);
      setError('');
      if (!cursor) {
        setTeams([]);
        setTeamsCursor(null);
      }
      try {
        const params = new URLSearchParams({ limit: '30' });
        if (teamQuery.trim()) params.set('q', teamQuery.trim());
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`/api/admin/teams?${params.toString()}`);
        const data = (await res.json().catch(() => ({}))) as Partial<AdminTeamsListResponse> & {
          code?: string;
          error?: string;
        };
        if (seq !== teamsReqSeqRef.current) return;
        if (handleAdminUnauthorized(res, data)) return;
        if (!res.ok) throw new Error(data.error || `读取队伍列表失败（HTTP ${res.status}）`);
        const rows = Array.isArray(data.teams) ? data.teams : [];
        setTeams((prev) => (cursor ? [...prev, ...rows] : rows));
        setTeamsCursor(data.nextCursor || null);
      } catch (reason) {
        if (seq !== teamsReqSeqRef.current) return;
        if (!cursor) {
          setTeams([]);
          setTeamsCursor(null);
        }
        setError(reason instanceof Error ? reason.message : '读取队伍列表失败');
      } finally {
        if (seq === teamsReqSeqRef.current) {
          setTeamsLoading(false);
        }
      }
    },
    [teamQuery, handleAdminUnauthorized],
  );

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const isAdminSessionValid = Boolean(
    !status?.auth && status?.user?.isAdmin && status?.adminAuthenticated === true,
  );

  useEffect(() => {
    if (loading || !isAdminSessionValid) return;
    if (activeNav === 'overview') void loadOverview();
    else if (activeNav === 'users') void loadUsers();
    else if (activeNav === 'teachers') void loadApplications(teacherFilter);
    else if (activeNav === 'teams') void loadTeams();
  }, [
    loading,
    isAdminSessionValid,
    activeNav,
    teacherFilter,
    loadOverview,
    loadUsers,
    loadApplications,
    loadTeams,
  ]);

  async function refreshCurrentTab() {
    if (activeNav === 'overview') await loadOverview();
    else if (activeNav === 'users') await loadUsers();
    else if (activeNav === 'teachers') await loadApplications(teacherFilter);
    else if (activeNav === 'teams') await loadTeams();
    else if (activeNav === 'avatars') setAvatarRevision((value) => value + 1);
  }

  async function handleApprove(app: AdminTeacherApplication) {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(
        `确认通过「${app.realName}（@${app.username} / ${app.schoolEmail}）」的教师身份认证吗？`,
      )
    ) {
      return;
    }
    setBusyUserId(app.userId);
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(`/api/admin/teachers/${encodeURIComponent(app.userId)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      });
      const data = await res.json().catch(() => ({}));
      if (handleAdminUnauthorized(res, data)) return;
      if (!res.ok) throw new Error(data.error || `审核通过失败（HTTP ${res.status}）`);
      setNoticeMsg(`已通过「${app.realName}」的教师认证。`);
      await Promise.all([loadApplications(teacherFilter), loadOverview()]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '审核通过失败');
      await loadApplications(teacherFilter);
    } finally {
      setBusyUserId('');
    }
  }

  async function handleRejectSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!rejectTarget) return;
    const reasonText = rejectReason.trim();
    if (!reasonText) {
      setError('驳回申请时必须填写明确的驳回原因。');
      return;
    }
    setBusyUserId(rejectTarget.userId);
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/admin/teachers/${encodeURIComponent(rejectTarget.userId)}/review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision: 'reject', reason: reasonText }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (handleAdminUnauthorized(res, data)) return;
      if (!res.ok) throw new Error(data.error || `驳回申请失败（HTTP ${res.status}）`);
      const name = rejectTarget.realName;
      setRejectTarget(null);
      setRejectReason('');
      setNoticeMsg(`已驳回「${name}」的教师认证申请，并记录驳回原因。`);
      await Promise.all([loadApplications(teacherFilter), loadOverview()]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '驳回操作失败');
    } finally {
      setBusyUserId('');
    }
  }

  async function handleGrantSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!grantTarget) return;
    setBusyUserId(grantTarget.userId);
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/admin/teachers/${encodeURIComponent(grantTarget.userId)}/grant`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: grantNote.trim() || undefined }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (handleAdminUnauthorized(res, data)) return;
      if (!res.ok) throw new Error(data.error || `重新授权教师失败（HTTP ${res.status}）`);
      const label = grantTarget.label;
      setGrantTarget(null);
      setGrantNote('');
      setNoticeMsg(`已为「${label}」重新恢复已认证教师权限。`);
      await Promise.all([refreshCurrentTab(), loadOverview()]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '重新授权教师失败');
    } finally {
      setBusyUserId('');
    }
  }

  async function handleRevokeSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!revokeTarget) return;
    setBusyUserId(revokeTarget.userId);
    setError('');
    setNoticeMsg('');
    try {
      const res = await fetch(
        `/api/admin/teachers/${encodeURIComponent(revokeTarget.userId)}/revoke`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reason: revokeReason.trim() || '管理员已撤销该账号的教师权限',
          }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (handleAdminUnauthorized(res, data)) return;
      if (!res.ok) throw new Error(data.error || `撤销教师权限失败（HTTP ${res.status}）`);
      const label = revokeTarget.label;
      setRevokeTarget(null);
      setRevokeReason('');
      setNoticeMsg(`已撤销「${label}」的教师权限。`);
      await Promise.all([refreshCurrentTab(), loadOverview()]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '撤销教师权限失败');
    } finally {
      setBusyUserId('');
    }
  }

  async function handleLogout() {
    await fetch('/api/admin/logout', { method: 'POST', body: '{}' }).catch(() => {});
    redirectAdminLogin();
  }

  const mustRedirectToAdminLogin = !loading && !isAdminSessionValid;

  useEffect(() => {
    if (mustRedirectToAdminLogin) {
      window.location.replace('/admin/login');
    }
  }, [mustRedirectToAdminLogin]);

  if (loading || mustRedirectToAdminLogin) {
    return (
      <main className="login-page">
        <div className="small-empty">
          <LoaderCircle size={24} className="spin" />
          <p>{mustRedirectToAdminLogin ? '正在前往管理员登录…' : '正在验证站点管理员独立会话…'}</p>
        </div>
      </main>
    );
  }

  const currentNavMeta = navItems.find((item) => item.key === activeNav) || navItems[0];
  const anyLoading = overviewLoading || usersLoading || appsLoading || teamsLoading;

  return (
    <div className="app-shell teacher-workspace-shell admin-console-shell">
      {mobileMenuOpen && (
        <div className="teacher-mobile-mask" onClick={() => setMobileMenuOpen(false)} />
      )}

      <aside className={`sidebar teacher-sidebar admin-sidebar ${mobileMenuOpen ? 'open' : ''}`}>
        <div className="brand teacher-sidebar-brand">
          <span className="brand-icon">
            <BookOpen size={20} />
          </span>
          <div>
            <strong>知期</strong>
            <small>管理后台</small>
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

        <nav className="teacher-nav" aria-label="管理后台导航">
          <div className="nav-label">站点控制台</div>
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeNav === item.key;
            const badge =
              item.key === 'teachers' && overview?.stats.teachersPending
                ? overview.stats.teachersPending
                : 0;
            return (
              <button
                key={item.key}
                type="button"
                className={`nav-item ${active ? 'active' : ''}`}
                onClick={() => {
                  setActiveNav(item.key);
                  setMobileMenuOpen(false);
                  setError('');
                  setNoticeMsg('');
                  if (typeof window !== 'undefined') {
                    const url = item.key === 'overview' ? '/admin' : `/admin?tab=${item.key}`;
                    window.history.replaceState(null, '', url);
                  }
                }}
              >
                <Icon size={17} />
                <span>{item.label}</span>
                {badge > 0 && <span className="teacher-nav-badge is-alert">{badge}</span>}
              </button>
            );
          })}
        </nav>

        <div className="teacher-sidebar-footer">
          <div className="profile teacher-profile-card">
            <div className="profile-header">
              <UserAvatar userId={status?.user?.id} username={status?.user?.username} size="lg" />
              <div className="profile-identity">
                <div className="profile-name-row">
                  <strong>{status?.user?.username}</strong>
                  <span className="profile-role-badge is-admin">管理员</span>
                </div>
                <span className="profile-sub">全站治理与授权</span>
              </div>
            </div>
            <div className="profile-actions admin-profile-actions">
              <button
                type="button"
                className="profile-action-btn"
                onClick={() => setSettingsDialog('model')}
              >
                <Cpu size={14} />
                模型设置
              </button>
              <button
                type="button"
                className="profile-action-btn"
                onClick={() => setSettingsDialog('mail')}
              >
                <Mail size={14} />
                邮箱设置
              </button>
              <button
                type="button"
                className="profile-action-btn"
                onClick={() => setSettingsDialog('password')}
              >
                <KeyRound size={14} />
                修改密码
              </button>
            </div>
            <div className="profile-logout-row">
              <button
                type="button"
                className="profile-logout-btn"
                onClick={() => void handleLogout()}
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
              aria-label="打开管理后台导航"
            >
              <Menu size={20} />
            </button>
            <div className="teacher-breadcrumb">
              <span>知期 · 管理后台</span>
              <span className="sep">/</span>
              <strong>{currentNavMeta.label}</strong>
            </div>
          </div>

          <div className="topbar-right">
            <button
              type="button"
              className="button secondary small"
              onClick={() => void refreshCurrentTab()}
              disabled={anyLoading}
            >
              <RefreshCw size={13} className={anyLoading ? 'spin' : ''} />
              刷新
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
            </div>

            <div className="teacher-pending-banner" role="note">
              <Clock3 size={16} />
              <span>
                治理提醒：教师认证申请需在 <strong>7 个工作日</strong>
                内完成审核，到期未通过将由系统自动取消待审核教师权限。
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

            {/* 栏目 1：站点总览 */}
            {activeNav === 'overview' && (
              <div className="teacher-section-stack">
                {overviewLoading && !overview ? (
                  <section className="teacher-card">
                    <div className="small-empty">
                      <LoaderCircle size={22} className="spin" />
                      <p>正在汇总全站统计指标…</p>
                    </div>
                  </section>
                ) : overview ? (
                  <>
                    <div className="admin-kpi-grid">
                      <article className="teacher-kpi">
                        <span>注册用户总数</span>
                        <strong>{overview.stats.users}</strong>
                        <em>
                          今日 +{overview.stats.registeredToday} · 近 7 日 +
                          {overview.stats.registered7d}
                        </em>
                      </article>
                      <article className="teacher-kpi">
                        <span>学生账号</span>
                        <strong>{overview.stats.students}</strong>
                        <em>仅统计学生角色，不含教师及管理账号</em>
                      </article>
                      <article
                        className={`teacher-kpi ${overview.stats.teachersPending > 0 ? 'warn' : 'accent'}`}
                      >
                        <span>教师认证总量</span>
                        <strong>{overview.stats.teachersTotal}</strong>
                        <em>
                          已认证 {overview.stats.teachersVerified} · 待审{' '}
                          {overview.stats.teachersPending} · 驳回 {overview.stats.teachersRejected}{' '}
                          · 过期 {overview.stats.teachersExpired}
                        </em>
                      </article>
                      <article className="teacher-kpi">
                        <span>参赛队伍</span>
                        <strong>{overview.stats.teams}</strong>
                        <em>按队伍共享通知与材料</em>
                      </article>
                      <article className="teacher-kpi">
                        <span>赛事与通知</span>
                        <strong>
                          {overview.stats.competitions}
                          <small> 场</small>
                        </strong>
                        <em>累计发布 {overview.stats.notices} 条比赛通知</em>
                      </article>
                    </div>

                    <section className="teacher-card">
                      <div className="teacher-card-head">
                        <div>
                          <h3>最近注册用户（{overview.recentUsers.length}）</h3>
                          <p className="subtle-note">按注册时间倒序展示，时间按北京时间显示。</p>
                        </div>
                        <button
                          type="button"
                          className="button secondary small"
                          onClick={() => setActiveNav('users')}
                        >
                          查看全部用户
                        </button>
                      </div>
                      {overview.recentUsers.length === 0 ? (
                        <p className="subtle-note">暂无用户注册记录。</p>
                      ) : (
                        <div className="teacher-table-wrap">
                          <table className="teacher-table">
                            <thead>
                              <tr>
                                <th>用户名</th>
                                <th>当前角色</th>
                                <th>教师认证状态</th>
                                <th>注册时间（北京时间）</th>
                              </tr>
                            </thead>
                            <tbody>
                              {overview.recentUsers.map((u) => (
                                <tr key={u.id}>
                                  <td>
                                    <span className="avatar-inline">
                                      <UserAvatar userId={u.id} username={u.username} size="sm" />
                                      <strong>@{u.username}</strong>
                                    </span>
                                  </td>
                                  <td>{roleLabel(u.role, u.isAdmin, u.teacherStatus)}</td>
                                  <td>
                                    <span
                                      className={`pill-soft ${statusPillClass(u.teacherStatus)}`}
                                    >
                                      {statusLabelMap[u.teacherStatus] || u.teacherStatus}
                                    </span>
                                  </td>
                                  <td>{formatBeijingDateTime(u.createdAt)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </section>
                  </>
                ) : (
                  <section className="teacher-card">
                    <div className="small-empty">
                      <p>暂未加载到总览数据，请点击右上角「刷新」重试。</p>
                    </div>
                  </section>
                )}
              </div>
            )}

            {/* 栏目 2：用户管理 */}
            {activeNav === 'users' && (
              <section className="teacher-card">
                <div className="teacher-card-head admin-filter-head">
                  <form
                    className="admin-search-bar"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void loadUsers();
                    }}
                  >
                    <label className="search-box admin-search-input">
                      <Search size={14} />
                      <input
                        placeholder="搜索用户名、姓名、邮箱或工号"
                        value={userQuery}
                        onChange={(e) => setUserQuery(e.target.value)}
                      />
                    </label>
                    <select
                      value={userRoleFilter}
                      onChange={(e) => setUserRoleFilter(e.target.value)}
                      aria-label="按角色筛选"
                    >
                      <option value="">全部角色</option>
                      <option value="student">学生</option>
                      <option value="teacher">教师</option>
                      <option value="admin">管理员</option>
                    </select>
                    <select
                      value={userStatusFilter}
                      onChange={(e) => setUserStatusFilter(e.target.value)}
                      aria-label="按教师认证状态筛选"
                    >
                      <option value="">全部教师状态</option>
                      <option value="verified">已认证</option>
                      <option value="pending">待审核</option>
                      <option value="rejected">已驳回</option>
                      <option value="expired">已过期</option>
                      <option value="none">未申请</option>
                    </select>
                    <button type="submit" className="button primary small" disabled={usersLoading}>
                      筛选
                    </button>
                  </form>
                  <span className="subtle-note">已加载 {users.length} 名用户</span>
                </div>

                {usersLoading && users.length === 0 ? (
                  <div className="small-empty">
                    <LoaderCircle size={20} className="spin" />
                    <p>正在加载用户列表…</p>
                  </div>
                ) : users.length === 0 ? (
                  <div className="small-empty">
                    <Users size={26} />
                    <p>当前筛选条件下暂无用户记录。</p>
                  </div>
                ) : (
                  <>
                    <div className="teacher-table-wrap">
                      <table className="teacher-table">
                        <thead>
                          <tr>
                            <th>账号 / UUID</th>
                            <th>角色 / 教师状态</th>
                            <th>实名与组织资料（姓名 · 学号/工号 · 学校/系部/班级 · 性别）</th>
                            <th>注册时间（北京时间）</th>
                            <th>权限与更正</th>
                          </tr>
                        </thead>
                        <tbody>
                          {users.map((u) => {
                            const rowBusy = busyUserId === u.id;
                            const canRegrant =
                              u.teacherStatus === 'rejected' || u.teacherStatus === 'expired';
                            const idProfile = u.identity?.profile;
                            const orgPath = [
                              idProfile?.schoolName,
                              idProfile?.departmentName || u.department,
                              idProfile?.className,
                            ]
                              .filter(Boolean)
                              .join(' / ');
                            return (
                              <tr key={u.id}>
                                <td>
                                  <div className="teacher-team-cell">
                                    <span className="avatar-inline">
                                      <UserAvatar
                                        userId={u.id}
                                        username={u.username}
                                        realName={u.realName}
                                        avatarUrl={u.avatarUrl}
                                        size="sm"
                                      />
                                      <strong>@{u.username}</strong>
                                    </span>
                                    <code className="admin-uuid-mini" title={u.id}>
                                      {u.id}
                                    </code>
                                  </div>
                                </td>
                                <td>
                                  <div className="teacher-team-cell">
                                    <span>{roleLabel(u.role, u.isAdmin, u.teacherStatus)}</span>
                                    <span
                                      className={`pill-soft ${statusPillClass(u.teacherStatus)}`}
                                      style={{ width: 'fit-content' }}
                                    >
                                      {statusLabelMap[u.teacherStatus] || u.teacherStatus}
                                    </span>
                                    {u.identity && !u.isAdmin && (
                                      <span
                                        className={`pill-soft ${u.identity.complete ? 'is-ok' : 'is-pending'}`}
                                        style={{ width: 'fit-content' }}
                                      >
                                        {u.identity.complete ? '资料已锁' : '待补全'}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td>
                                  <div className="teacher-team-cell">
                                    <span>
                                      {idProfile?.realName || u.realName || '—'}
                                      {idProfile?.gender ? `（${idProfile.gender}）` : ''}
                                      {idProfile?.studentNumber
                                        ? ` · 学号 ${idProfile.studentNumber}`
                                        : ''}
                                      {u.employeeNo ? ` · 工号 ${u.employeeNo}` : ''}
                                    </span>
                                    {orgPath && <small className="subtle-note">{orgPath}</small>}
                                    {u.schoolEmail && (
                                      <code className="admin-email-code">{u.schoolEmail}</code>
                                    )}
                                  </div>
                                </td>
                                <td>{formatBeijingDateTime(u.createdAt)}</td>
                                <td>
                                  {u.isAdmin ? (
                                    <span className="subtle-note">站点管理员</span>
                                  ) : (
                                    <div className="admin-row-actions">
                                      <button
                                        type="button"
                                        className="button secondary small"
                                        disabled={rowBusy}
                                        onClick={() => setIdentityEditUser(u)}
                                      >
                                        <Edit3 size={12} />
                                        更正资料
                                      </button>
                                      {u.teacherStatus === 'pending' && (
                                        <button
                                          type="button"
                                          className="button secondary small"
                                          onClick={() => {
                                            setTeacherFilter('pending');
                                            setActiveNav('teachers');
                                            if (typeof window !== 'undefined') {
                                              window.history.replaceState(
                                                null,
                                                '',
                                                '/admin?tab=teachers',
                                              );
                                            }
                                          }}
                                        >
                                          <UserCheck size={13} />
                                          去审核
                                        </button>
                                      )}
                                      {canRegrant && (
                                        <button
                                          type="button"
                                          className="button primary small"
                                          disabled={rowBusy}
                                          onClick={() => {
                                            setGrantTarget({
                                              userId: u.id,
                                              label: u.realName
                                                ? `${u.realName}（@${u.username}）`
                                                : `@${u.username}`,
                                            });
                                            setGrantNote('');
                                            setError('');
                                          }}
                                        >
                                          <ShieldCheck size={13} />
                                          重新授权教师
                                        </button>
                                      )}
                                      {u.teacherStatus === 'verified' && (
                                        <button
                                          type="button"
                                          className="button secondary small"
                                          disabled={rowBusy}
                                          onClick={() => {
                                            setRevokeTarget({
                                              userId: u.id,
                                              label: u.realName
                                                ? `${u.realName}（@${u.username}）`
                                                : `@${u.username}`,
                                            });
                                            setRevokeReason('');
                                            setError('');
                                          }}
                                        >
                                          <ShieldOff size={13} />
                                          撤销教师权限
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {usersCursor && (
                      <div className="teacher-load-more">
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={usersLoading}
                          onClick={() => void loadUsers(usersCursor)}
                        >
                          加载更多用户
                        </button>
                      </div>
                    )}
                  </>
                )}
              </section>
            )}

            {/* 栏目 3：教师授权审核 */}
            {activeNav === 'teachers' && (
              <section className="teacher-card">
                <div className="teacher-card-head">
                  <div className="teacher-seg-tabs" role="tablist" aria-label="教师认证状态筛选">
                    {teacherFilterTabs.map((t) => (
                      <button
                        key={t.key}
                        type="button"
                        role="tab"
                        aria-selected={teacherFilter === t.key}
                        className={teacherFilter === t.key ? 'active' : ''}
                        onClick={() => setTeacherFilter(t.key)}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                  <div className="admin-row-actions">
                    <span className="subtle-note">当前展示 {applications.length} 条记录</span>
                  </div>
                </div>

                {appsLoading && applications.length === 0 ? (
                  <div className="small-empty">
                    <LoaderCircle size={20} className="spin" />
                    <p>正在加载教师认证申请…</p>
                  </div>
                ) : applications.length === 0 ? (
                  <div className="small-empty">
                    <GraduationCap size={26} />
                    <p>当前筛选状态下暂无教师认证申请记录。</p>
                  </div>
                ) : (
                  <>
                    <div className="teacher-table-wrap">
                      <table className="teacher-table admin-teachers-table">
                        <thead>
                          <tr>
                            <th>教师姓名 / 用户名</th>
                            <th>院系 / 工号</th>
                            <th>学校邮箱</th>
                            <th>提交 / 审核截止（北京时间）</th>
                            <th>状态与审核记录</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {applications.map((app) => {
                            const rowBusy = busyUserId === app.userId;
                            return (
                              <tr key={app.userId}>
                                <td>
                                  <div className="teacher-team-cell">
                                    <strong>{app.realName || '—'}</strong>
                                    <span className="subtle-note">@{app.username}</span>
                                  </div>
                                </td>
                                <td>
                                  <div className="teacher-team-cell">
                                    <span>{app.department || '—'}</span>
                                    <span className="subtle-note">
                                      工号：{app.employeeNo || '—'}
                                    </span>
                                  </div>
                                </td>
                                <td>
                                  <code className="admin-email-code">{app.schoolEmail || '—'}</code>
                                </td>
                                <td>
                                  <div className="teacher-team-cell">
                                    <span>
                                      提交：
                                      {formatBeijingDateTime(app.submittedAt)}
                                    </span>
                                    <span className="subtle-note">
                                      截止：
                                      {formatBeijingDate(app.reviewDeadline)}
                                    </span>
                                  </div>
                                </td>
                                <td>
                                  <div className="teacher-team-cell">
                                    <span
                                      className={`pill-soft ${statusPillClass(app.teacherStatus)}`}
                                      style={{ width: 'fit-content' }}
                                    >
                                      {statusLabelMap[app.teacherStatus] || app.teacherStatus}
                                    </span>
                                    {app.rejectReason && (
                                      <span className="admin-reject-reason">
                                        驳回原因：{app.rejectReason}
                                      </span>
                                    )}
                                    {app.reviewedAt && (
                                      <span className="subtle-note">
                                        审核于 {formatBeijingDateTime(app.reviewedAt)}
                                        {app.reviewedBy ? ` · ${app.reviewedBy}` : ''}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td>
                                  {app.teacherStatus === 'pending' ? (
                                    <div className="admin-row-actions">
                                      <button
                                        type="button"
                                        className="button primary small"
                                        disabled={rowBusy}
                                        onClick={() => void handleApprove(app)}
                                      >
                                        {rowBusy ? (
                                          <LoaderCircle size={13} className="spin" />
                                        ) : (
                                          <ShieldCheck size={13} />
                                        )}
                                        通过
                                      </button>
                                      <button
                                        type="button"
                                        className="button secondary small"
                                        disabled={rowBusy}
                                        onClick={() => {
                                          setRejectTarget(app);
                                          setRejectReason('');
                                          setError('');
                                        }}
                                      >
                                        <XCircle size={13} />
                                        驳回
                                      </button>
                                    </div>
                                  ) : app.teacherStatus === 'verified' ? (
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      disabled={rowBusy}
                                      onClick={() => {
                                        setRevokeTarget({
                                          userId: app.userId,
                                          label: `${app.realName || app.username}（@${app.username}）`,
                                        });
                                        setRevokeReason('');
                                        setError('');
                                      }}
                                    >
                                      <ShieldOff size={13} />
                                      撤销权限
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      disabled={rowBusy}
                                      onClick={() => {
                                        setGrantTarget({
                                          userId: app.userId,
                                          label: `${app.realName || app.username}（@${app.username}）`,
                                        });
                                        setGrantNote('');
                                        setError('');
                                      }}
                                    >
                                      <ShieldCheck size={13} />
                                      直接授权
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {appsCursor && (
                      <div className="teacher-load-more">
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={appsLoading}
                          onClick={() => void loadApplications(teacherFilter, appsCursor)}
                        >
                          加载更多记录
                        </button>
                      </div>
                    )}
                  </>
                )}
              </section>
            )}

            {/* 栏目 4：队伍管理 */}
            {activeNav === 'teams' && (
              <section className="teacher-card">
                <div className="teacher-card-head admin-filter-head">
                  <form
                    className="admin-search-bar"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void loadTeams();
                    }}
                  >
                    <label className="search-box admin-search-input">
                      <Search size={14} />
                      <input
                        placeholder="搜索队伍名称、队长或指导教师"
                        value={teamQuery}
                        onChange={(e) => setTeamQuery(e.target.value)}
                      />
                    </label>
                    <button type="submit" className="button primary small" disabled={teamsLoading}>
                      搜索
                    </button>
                  </form>
                  <span className="subtle-note">已加载 {teams.length} 支队伍</span>
                </div>

                {teamsLoading && teams.length === 0 ? (
                  <div className="small-empty">
                    <LoaderCircle size={20} className="spin" />
                    <p>正在加载全站队伍列表…</p>
                  </div>
                ) : teams.length === 0 ? (
                  <div className="small-empty">
                    <Trophy size={26} />
                    <p>暂无符合条件的参赛队伍。</p>
                  </div>
                ) : (
                  <>
                    <div className="teacher-table-wrap">
                      <table className="teacher-table">
                        <thead>
                          <tr>
                            <th>队伍名称</th>
                            <th>队长</th>
                            <th>成员数</th>
                            <th>指导教师</th>
                            <th>关联比赛</th>
                            <th>创建时间 / 状态</th>
                            <th>明细</th>
                          </tr>
                        </thead>
                        <tbody>
                          {teams.map((team) => {
                            const expanded = Boolean(expandedTeamIds[team.id]);
                            const leaderText = team.leader
                              ? `${team.leader.realName || team.leader.username || '—'}${team.leader.studentNumber ? `（${team.leader.studentNumber}）` : ''}`
                              : '—';
                            return (
                              <Fragment key={team.id}>
                                <tr>
                                  <td>
                                    <strong>{team.name}</strong>
                                  </td>
                                  <td>
                                    <span className="avatar-inline">
                                      {team.leader && <UserAvatar {...team.leader} size="xs" />}
                                      {leaderText}
                                    </span>
                                  </td>
                                  <td>{team.memberCount} 人</td>
                                  <td>
                                    {team.teachers.length === 0 ? (
                                      <span className="subtle-note">未绑定</span>
                                    ) : (
                                      team.teachers
                                        .map(
                                          (t) => t.realName || t.username || t.userId.slice(0, 8),
                                        )
                                        .join('、')
                                    )}
                                  </td>
                                  <td>
                                    {team.competitions.length === 0 ? (
                                      <span className="subtle-note">未报名比赛</span>
                                    ) : (
                                      team.competitions.map((c) => c.name).join('、')
                                    )}
                                  </td>
                                  <td>
                                    <div className="teacher-team-cell">
                                      <span>{formatBeijingDateTime(team.createdAt)}</span>
                                      <span
                                        className={`pill-soft ${team.dissolvedAt ? 'is-required' : 'is-ok'}`}
                                        style={{ width: 'fit-content' }}
                                      >
                                        {team.dissolvedAt ? '已解散' : '正常'}
                                      </span>
                                    </div>
                                  </td>
                                  <td>
                                    <button
                                      type="button"
                                      className="button secondary small"
                                      onClick={() =>
                                        setExpandedTeamIds((prev) => ({
                                          ...prev,
                                          [team.id]: !prev[team.id],
                                        }))
                                      }
                                    >
                                      {expanded ? (
                                        <ChevronUp size={13} />
                                      ) : (
                                        <ChevronDown size={13} />
                                      )}
                                      {expanded ? '收起' : '展开'}
                                    </button>
                                  </td>
                                </tr>
                                {expanded && (
                                  <tr key={`${team.id}-detail`} className="admin-team-expand-row">
                                    <td colSpan={7}>
                                      <div className="admin-team-expand-grid">
                                        <div>
                                          <strong>队伍成员（{team.members.length}）</strong>
                                          <div className="teacher-roster-inline">
                                            {team.members.length === 0 ? (
                                              <span className="subtle-note">无成员记录</span>
                                            ) : (
                                              team.members.map((m, idx) => (
                                                <span
                                                  key={m.id || m.userId || idx}
                                                  className="pill-soft"
                                                >
                                                  {m.realName || m.username || '成员'}
                                                  {m.studentNumber ? ` · ${m.studentNumber}` : ''}
                                                  {m.role === 'leader' ? '（队长）' : ''}
                                                </span>
                                              ))
                                            )}
                                          </div>
                                        </div>
                                        <div>
                                          <strong>指导教师（{team.teachers.length}）</strong>
                                          <div className="teacher-roster-inline">
                                            {team.teachers.length === 0 ? (
                                              <span className="subtle-note">暂未添加指导教师</span>
                                            ) : (
                                              team.teachers.map((t) => (
                                                <span key={t.userId} className="pill-soft is-ok">
                                                  {t.realName || t.username || t.userId.slice(0, 8)}
                                                  {t.username ? ` (@${t.username})` : ''}
                                                </span>
                                              ))
                                            )}
                                          </div>
                                        </div>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {teamsCursor && (
                      <div className="teacher-load-more">
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={teamsLoading}
                          onClick={() => void loadTeams(teamsCursor)}
                        >
                          加载更多队伍
                        </button>
                      </div>
                    )}
                  </>
                )}
              </section>
            )}

            {activeNav === 'avatars' && (
              <AvatarReviewPanel
                revision={avatarRevision}
                onUnauthorized={redirectAdminLogin}
                onReviewed={(userId, item) => {
                  if (!item) {
                    void loadUsers();
                    return;
                  }
                  const avatarUrl = item.status === 'approved' ? `/api/avatars/${item.id}` : null;
                  setUsers((users) =>
                    users.map((user) => (user.id === userId ? { ...user, avatarUrl } : user)),
                  );
                  setIdentityEditUser((user) =>
                    user?.id === userId ? { ...user, avatarUrl } : user,
                  );
                }}
              />
            )}
            {activeNav === 'organizations' && <AdminOrganizationsPanel />}

            {activeNav === 'deletions' && <AdminDeletionsArchivesPanel />}
          </div>
        </main>
      </div>

      {identityEditUser && (
        <AdminUserIdentityModal
          user={identityEditUser}
          onClose={() => setIdentityEditUser(null)}
          onSaved={async () => {
            await loadUsers();
            setNoticeMsg(`已更正 @${identityEditUser.username} 的身份资料并记录审计日志。`);
          }}
        />
      )}

      {settingsDialog === 'model' && (
        <ModelSettingsDialog onClose={() => setSettingsDialog(null)} />
      )}
      {settingsDialog === 'mail' && (
        <MailSettingsDialog
          onClose={() => setSettingsDialog(null)}
          onSaved={() => loadSession(false)}
        />
      )}
      {settingsDialog === 'password' && (
        <AdminPasswordDialog
          onClose={() => setSettingsDialog(null)}
          onChanged={handleLogout}
          onExpired={redirectAdminLogin}
        />
      )}

      {/* 弹窗 1：驳回教师认证申请 */}
      {rejectTarget && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busyUserId) setRejectTarget(null);
          }}
        >
          <section
            className="modal admin-reject-modal"
            role="dialog"
            aria-modal="true"
            aria-label="填写驳回原因"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h2>驳回教师认证申请</h2>
                <p className="subtle-note">
                  对象：{rejectTarget.realName}（@{rejectTarget.username} ·{' '}
                  {rejectTarget.schoolEmail}）
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭驳回弹窗"
                disabled={!!busyUserId}
                onClick={() => setRejectTarget(null)}
              >
                <X size={20} />
              </button>
            </div>
            <form className="teacher-apply-form" onSubmit={handleRejectSubmit}>
              <label className="teacher-field">
                <span>驳回原因（必填，将展示给申请人）</span>
                <textarea
                  rows={4}
                  placeholder="例如：工号与院系信息核验不符，请核对后重新提交。"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  required
                  maxLength={500}
                  disabled={!!busyUserId}
                />
              </label>
              <div className="teacher-apply-actions">
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setRejectTarget(null)}
                  disabled={!!busyUserId}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="button primary"
                  disabled={!!busyUserId || !rejectReason.trim()}
                >
                  {busyUserId ? <LoaderCircle size={14} className="spin" /> : <XCircle size={14} />}
                  确认驳回
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* 弹窗 2：管理员重新授权已驳回/已过期教师 */}
      {grantTarget && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busyUserId) setGrantTarget(null);
          }}
        >
          <section
            className="modal admin-reject-modal"
            role="dialog"
            aria-modal="true"
            aria-label="重新授权教师"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h2>重新授权教师</h2>
                <p className="subtle-note">对象：{grantTarget.label}</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭重新授权弹窗"
                disabled={!!busyUserId}
                onClick={() => setGrantTarget(null)}
              >
                <X size={20} />
              </button>
            </div>
            <form className="teacher-apply-form" onSubmit={handleGrantSubmit}>
              <p className="subtle-note">
                确认后将恢复该已驳回或已过期的教师认证为「已认证教师」，其可重新使用教师工作台并接收队伍指导绑定。
              </p>
              <label className="teacher-field">
                <span>授权备注（可选）</span>
                <input
                  placeholder="例如：院系复核确认在职教师"
                  value={grantNote}
                  onChange={(e) => setGrantNote(e.target.value)}
                  maxLength={300}
                  disabled={!!busyUserId}
                />
              </label>
              <div className="teacher-apply-actions">
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setGrantTarget(null)}
                  disabled={!!busyUserId}
                >
                  取消
                </button>
                <button type="submit" className="button primary" disabled={!!busyUserId}>
                  {busyUserId ? (
                    <LoaderCircle size={14} className="spin" />
                  ) : (
                    <ShieldCheck size={14} />
                  )}
                  确认重新授权
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* 弹窗 3：管理员撤销教师权限 */}
      {revokeTarget && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busyUserId) setRevokeTarget(null);
          }}
        >
          <section
            className="modal admin-reject-modal"
            role="dialog"
            aria-modal="true"
            aria-label="撤销教师权限"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h2>撤销教师权限</h2>
                <p className="subtle-note">对象：{revokeTarget.label}</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭撤销弹窗"
                disabled={!!busyUserId}
                onClick={() => setRevokeTarget(null)}
              >
                <X size={20} />
              </button>
            </div>
            <form className="teacher-apply-form" onSubmit={handleRevokeSubmit}>
              <label className="teacher-field">
                <span>撤销原因（必填）</span>
                <textarea
                  rows={3}
                  placeholder="例如：教师身份已到期或误授权，需重新核验认证。"
                  value={revokeReason}
                  onChange={(e) => setRevokeReason(e.target.value)}
                  maxLength={500}
                  required
                  disabled={!!busyUserId}
                />
              </label>
              <div className="teacher-apply-actions">
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setRevokeTarget(null)}
                  disabled={!!busyUserId}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="button danger"
                  disabled={!!busyUserId || !revokeReason.trim()}
                >
                  {busyUserId ? (
                    <LoaderCircle size={14} className="spin" />
                  ) : (
                    <ShieldOff size={14} />
                  )}
                  确认撤销教师权限
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}

function AdminPasswordDialog({
  onClose,
  onChanged,
  onExpired,
}: {
  onClose: () => void;
  onChanged: () => Promise<void>;
  onExpired: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function changePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const input = new FormData(event.currentTarget);
    const password = String(input.get('password') ?? '');
    if (password !== input.get('confirmPassword')) {
      setError('两次输入的新密码不一致');
      return;
    }

    setError('');
    setBusy(true);
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: input.get('currentPassword'), password }),
      });
      if (res.status === 401) {
        onExpired();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '修改密码失败');
      await onChanged();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '修改密码失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) onClose();
      }}
    >
      <section className="modal compact" role="dialog" aria-modal="true" aria-label="修改密码">
        <div className="modal-header">
          <h2>修改密码</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭"
            onClick={onClose}
            disabled={busy}
          >
            <X size={20} />
          </button>
        </div>
        <form onSubmit={changePassword}>
          <p className="subtle-note">更新密码后，请重新登录管理后台。</p>
          <label>
            原密码
            <input
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              maxLength={EXISTING_PASSWORD_MAX_LENGTH}
              required
              autoFocus
            />
          </label>
          <label>
            新密码
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              placeholder={PASSWORD_PLACEHOLDER}
              minLength={PASSWORD_MIN_LENGTH}
              maxLength={PASSWORD_MAX_LENGTH}
              required
            />
          </label>
          <label>
            确认新密码
            <input
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              minLength={PASSWORD_MIN_LENGTH}
              maxLength={PASSWORD_MAX_LENGTH}
              required
            />
          </label>
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="button primary full" disabled={busy}>
            {busy ? '正在更新…' : '更新密码'}
          </button>
        </form>
      </section>
    </div>
  );
}
