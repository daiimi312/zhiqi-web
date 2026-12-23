'use client';

import { useEffect, useRef, useState } from 'react';
import UserAvatar, {
  AVATAR_ALLOWED_MIMES,
  AVATAR_STATUS_LABELS,
  validateAvatarFileClient,
} from './user-avatar';
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Trash2,
  UserCheck,
  UserCog,
  X,
} from 'lucide-react';
import {
  formatBeijingDateTime,
  formatCooldownRemaining,
  type AccountDeletionInfoResponse,
  type AccountDeletionStatus,
  type AccountIdentityView,
  type AccountAvatarView,
  type OrganizationSchoolOption,
  type PublicOrganizationsResponse,
} from './v2-types';

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'X-Zhiqi-Identity': '1',
      ...(init?.headers || {}),
    },
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(data.error || `操作失败（HTTP ${response.status}）`);
  }
  return data;
}

/* ============================================================================
 * 1. 注销冷静期全屏拦截页面（仅显示剩余 X 天 X 小时 + 撤销注销 + 退出登录）
 * ============================================================================ */

type CooldownProps = {
  username: string;
  deletion: AccountDeletionStatus;
  onCanceled: () => Promise<unknown>;
  onLogout: () => Promise<unknown>;
};

export function AccountDeletionCooldownScreen({
  username,
  deletion,
  onCanceled,
  onLogout,
}: CooldownProps) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [confirmedAgain, setConfirmedAgain] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setTimeout(() => setCountdown((v) => v - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  const remainingMs = Math.max(0, deletion.deleteAt - nowTick);
  const remainingText = formatCooldownRemaining(
    Number.isFinite(remainingMs) ? remainingMs : deletion.remainingMs,
  );

  async function sendCancelCode() {
    setBusy('sending');
    setError('');
    setNotice('');
    try {
      const res = await apiJson<{ challengeId: string; message?: string }>(
        '/api/account/deletion/code',
        { method: 'POST', body: JSON.stringify({ action: 'cancel' }) },
      );
      setChallengeId(res.challengeId);
      setCountdown(60);
      setNotice(res.message || '撤销验证码已发送至当前账号邮箱，10 分钟内有效。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送验证码失败');
    } finally {
      setBusy('');
    }
  }

  async function handleCancel(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setNotice('');
    if (!challengeId) {
      setError('请先向账号邮箱获取 6 位验证码');
      return;
    }
    if (!confirmed || !confirmedAgain) {
      setError('请勾选两次确认后再撤销注销');
      return;
    }
    setBusy('canceling');
    try {
      await apiJson('/api/account/deletion/cancel', {
        method: 'POST',
        body: JSON.stringify({
          password,
          challengeId,
          code: code.trim(),
          confirmed: true,
          confirmedAgain: true,
        }),
      });
      setNotice('已撤销账号注销申请，正在恢复工作台…');
      await onCanceled();
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销注销失败');
    } finally {
      setBusy('');
    }
  }

  return (
    <main className="login-page">
      <div className="account-gate-shell">
        <div className="account-gate-card">
          <div className="account-gate-header">
            <span className="account-gate-badge danger">
              <Clock3 size={16} />
              注销冷静期
            </span>
            <button
              type="button"
              className="button secondary small"
              onClick={() => void onLogout()}
              disabled={!!busy}
            >
              <LogOut size={14} />
              退出登录
            </button>
          </div>

          <h1>账号 @{username} 处于注销冷静期</h1>
          <p className="account-gate-lead">
            注销冷静期还剩 <strong>{remainingText}</strong>（预计彻底清理时间：
            {formatBeijingDateTime(deletion.deleteAt)}
            ）。冷静期内不可使用业务功能；到期后将按规则自动清理个人数据并释放用户名、邮箱与学号。
          </p>

          <form className="account-gate-form" onSubmit={handleCancel}>
            <h2>撤销注销申请</h2>
            <p className="account-gate-muted">
              如果你希望继续使用该账号，请在到期前验证当前密码和账号邮箱验证码，并完成两次确认。
            </p>

            <label>
              当前密码
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入当前账号密码"
                required
                disabled={!!busy}
              />
            </label>

            <label>
              账号邮箱验证码
              <div className="auth-code-row">
                <input
                  inputMode="numeric"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="6 位数字验证码"
                  required
                  pattern="[0-9]{6}"
                  disabled={!!busy}
                />
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => void sendCancelCode()}
                  disabled={!!busy || countdown > 0}
                >
                  {countdown ? `${countdown} 秒后重发` : '获取验证码'}
                </button>
              </div>
            </label>

            <label className="account-check-row">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(e) => setConfirmed(e.target.checked)}
                disabled={!!busy}
              />
              <span>我确认撤销本次注销申请，恢复账号正常登录与使用。</span>
            </label>
            <label className="account-check-row">
              <input
                type="checkbox"
                checked={confirmedAgain}
                onChange={(e) => setConfirmedAgain(e.target.checked)}
                disabled={!!busy}
              />
              <span>再次确认：我了解撤销后账号状态将立即恢复正常。</span>
            </label>

            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            {notice && (
              <p role="status" className="auth-message">
                {notice}
              </p>
            )}

            <div className="account-gate-actions">
              <button type="submit" className="button primary" disabled={!!busy}>
                <CheckCircle2 size={15} />
                {busy === 'canceling' ? '正在撤销…' : '撤销注销并恢复账号'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </main>
  );
}

/* ============================================================================
 * 2. 首次登录 / 缺失资料强制补全门禁（除退出登录/申请注销外不可跳过）
 * ============================================================================ */

type IdentityGateProps = {
  username: string;
  identity: AccountIdentityView;
  isAdmin?: boolean;
  onCompleted: () => Promise<unknown>;
  onLogout: () => Promise<unknown>;
  onOpenDeletion?: () => void;
};

export function IdentityCompletionModal({
  username,
  identity,
  isAdmin,
  onCompleted,
  onLogout,
  onOpenDeletion,
}: IdentityGateProps) {
  const isTeacher = identity.role === 'teacher';
  const [orgs, setOrgs] = useState<OrganizationSchoolOption[]>([]);
  const [configured, setConfigured] = useState(true);
  const [loadingOrgs, setLoadingOrgs] = useState(true);

  const [realName, setRealName] = useState(identity.profile.realName || '');
  const [studentNumber, setStudentNumber] = useState(identity.profile.studentNumber || '');
  const [gender, setGender] = useState<'男' | '女' | ''>(identity.profile.gender || '');
  const [schoolId, setSchoolId] = useState(identity.profile.schoolId || '');
  const [departmentId, setDepartmentId] = useState(identity.profile.departmentId || '');
  const [classId, setClassId] = useState(identity.profile.classId || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function loadOrganizations() {
    setLoadingOrgs(true);
    setError('');
    try {
      const data = await apiJson<PublicOrganizationsResponse>('/api/organizations', {
        method: 'GET',
      });
      setOrgs(data.schools || []);
      setConfigured(Boolean(data.configured));
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载学校与组织字典失败');
    } finally {
      setLoadingOrgs(false);
    }
  }

  useEffect(() => {
    void loadOrganizations();
  }, []);

  const selectedSchool = orgs.find((s) => s.id === schoolId) || null;
  const departments = selectedSchool?.departments || [];
  const selectedDepartment = departments.find((d) => d.id === departmentId) || null;
  const classes = selectedDepartment?.classes || [];

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    if (!configured) {
      setError('组织字典尚未配置，请联系站点管理员配置学校、系部与班级后再补全。');
      return;
    }
    if (!schoolId || !departmentId) {
      setError('请选择所属学校与系部');
      return;
    }
    if (!isTeacher) {
      const cleanedName = realName.trim().replace(/\s+/g, '');
      if (cleanedName.length < 2 || cleanedName.length > 12) {
        setError('真实姓名需为 2–12 个字');
        return;
      }
      if (!studentNumber.trim()) {
        setError('请输入学号');
        return;
      }
      if (!classId) {
        setError('请选择所属班级');
        return;
      }
      if (gender !== '男' && gender !== '女') {
        setError('请选择性别（男 / 女）');
        return;
      }
    }
    setBusy(true);
    try {
      const payload = isTeacher
        ? { schoolId, departmentId }
        : {
            realName: realName.trim(),
            studentNumber: studentNumber.trim(),
            schoolId,
            departmentId,
            classId,
            gender,
          };
      await apiJson('/api/account/identity', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      await onCompleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存身份资料失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-page">
      <div className="account-gate-shell">
        <div className="account-gate-card">
          <div className="account-gate-header">
            <span className="account-gate-badge">
              <UserCheck size={15} />
              实名与组织资料补全
            </span>
            <div className="account-gate-header-actions">
              {!isAdmin && onOpenDeletion && (
                <button
                  type="button"
                  className="button secondary small"
                  onClick={onOpenDeletion}
                  disabled={busy}
                >
                  <Trash2 size={13} />
                  注销账号
                </button>
              )}
              <button
                type="button"
                className="button secondary small"
                onClick={() => void onLogout()}
                disabled={busy}
              >
                <LogOut size={13} />
                退出登录
              </button>
            </div>
          </div>

          <h1>请先补全{isTeacher ? '教师所属学校与系部' : '学生实名与班级资料'}</h1>
          <p className="account-gate-lead">
            当前账号 <strong>@{username}</strong>{' '}
            尚缺必填实名/组织信息。提交后以下核心字段将自动锁定，如需更正需联系管理员处理并记录审计日志。
          </p>

          {loadingOrgs ? (
            <div className="account-gate-empty">正在加载学校与组织字典…</div>
          ) : !configured ? (
            <div className="account-gate-alert">
              <AlertTriangle size={18} />
              <div>
                <strong>站点尚未配置组织架构字典</strong>
                <p>
                  学生与教师所属学校、系部、班级需由管理员统一维护，暂不可手动填写。请联系站点管理员在「管理后台
                  → 组织架构」配置后点击刷新重试。
                </p>
                <button
                  type="button"
                  className="button secondary small"
                  onClick={() => void loadOrganizations()}
                >
                  <RefreshCw size={13} />
                  重新加载字典
                </button>
              </div>
            </div>
          ) : (
            <form className="account-gate-form" onSubmit={submit}>
              {isTeacher && identity.profile.realName && (
                <label>
                  真实姓名（已锁定）
                  <input value={identity.profile.realName} readOnly disabled />
                </label>
              )}

              {!isTeacher && (
                <>
                  <div className="auth-two-col">
                    <label>
                      真实姓名（2–12 字，提交后锁定）
                      <input
                        value={realName}
                        onChange={(e) => setRealName(e.target.value)}
                        placeholder="请输入真实姓名"
                        required
                        minLength={2}
                        maxLength={20}
                        disabled={busy}
                      />
                    </label>
                    <label>
                      学号（校内唯一，提交后锁定）
                      <input
                        value={studentNumber}
                        onChange={(e) => setStudentNumber(e.target.value)}
                        placeholder="请输入学号"
                        required
                        maxLength={60}
                        disabled={busy}
                      />
                    </label>
                  </div>

                  <label>
                    性别（仅男 / 女，提交后锁定）
                    <select
                      value={gender}
                      onChange={(e) => setGender(e.target.value as '男' | '女' | '')}
                      required
                      disabled={busy}
                    >
                      <option value="">请选择性别</option>
                      <option value="男">男</option>
                      <option value="女">女</option>
                    </select>
                  </label>
                </>
              )}

              <div className={isTeacher ? 'auth-two-col' : 'account-org-grid'}>
                <label>
                  学校
                  <select
                    value={schoolId}
                    onChange={(e) => {
                      setSchoolId(e.target.value);
                      setDepartmentId('');
                      setClassId('');
                    }}
                    required
                    disabled={busy}
                  >
                    <option value="">请选择学校</option>
                    {orgs.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  系部
                  <select
                    value={departmentId}
                    onChange={(e) => {
                      setDepartmentId(e.target.value);
                      setClassId('');
                    }}
                    required
                    disabled={busy || !schoolId}
                  >
                    <option value="">{schoolId ? '请选择系部' : '请先选学校'}</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>

                {!isTeacher && (
                  <label>
                    班级
                    <select
                      value={classId}
                      onChange={(e) => setClassId(e.target.value)}
                      required
                      disabled={busy || !departmentId}
                    >
                      <option value="">{departmentId ? '请选择班级' : '请先选系部'}</option>
                      {classes.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              {error && (
                <p role="alert" className="error-text">
                  {error}
                </p>
              )}

              <div className="account-gate-actions">
                <button type="submit" className="button primary" disabled={busy}>
                  <CheckCircle2 size={15} />
                  {busy ? '正在提交…' : '确认并锁定身份资料'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}

/* ============================================================================
 * 3. 账号与安全弹窗（只读锁定身份 + 修改用户名 30 天限制 + 申请注销账号）
 * ============================================================================ */

type SecurityDialogProps = {
  open: boolean;
  username: string;
  identity: AccountIdentityView | null | undefined;
  isAdmin?: boolean;
  initialTab?: 'profile' | 'username' | 'deletion';
  userId?: string;
  avatar?: AccountAvatarView | null;
  canUploadAvatar?: boolean;
  onAvatarChanged?: (avatar: AccountAvatarView) => void;
  onClose: () => void;
  onUpdated: () => Promise<unknown>;
};

const WARNING_LABELS: Record<string, string> = {
  competitions: '仍在负责中的比赛（到期仍未移交或删除时将自动归档，管理员可只读查看）',
  advisedTeams: '仍在指导中的队伍（到期将自动解除指导关系）',
  notices: '已发布的通知（公开通知将保留并去身份化显示「已注销教师」）',
  templates: '已保存的通知模板',
};

export function AccountSecurityDialog({
  open,
  username,
  identity,
  isAdmin,
  initialTab = 'profile',
  userId,
  avatar,
  canUploadAvatar = false,
  onAvatarChanged,
  onClose,
  onUpdated,
}: SecurityDialogProps) {
  const [tab, setTab] = useState<'profile' | 'username' | 'deletion'>(initialTab);
  const uploadingAvatar = useRef<AbortController | null>(null);
  const avatarRequest = useRef(0);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const [newUsername, setNewUsername] = useState(username);
  const [usernamePassword, setUsernamePassword] = useState('');
  const [usernameBusy, setUsernameBusy] = useState(false);
  const [usernameError, setUsernameError] = useState('');
  const [usernameNotice, setUsernameNotice] = useState('');

  // 注销账号
  const [deletionInfo, setDeletionInfo] = useState<AccountDeletionInfoResponse | null>(null);
  const [loadingDeletion, setLoadingDeletion] = useState(false);
  const [delPassword, setDelPassword] = useState('');
  const [delCode, setDelCode] = useState('');
  const [delChallengeId, setDelChallengeId] = useState('');
  const [delConfirmed, setDelConfirmed] = useState(false);
  const [delConfirmedAgain, setDelConfirmedAgain] = useState(false);
  const [delAckDocs, setDelAckDocs] = useState(false);
  const [delCountdown, setDelCountdown] = useState(0);
  const [delBusy, setDelBusy] = useState('');
  const [delError, setDelError] = useState('');
  const [delNotice, setDelNotice] = useState('');

  useEffect(() => {
    setAvatarBusy(false);
    setAvatarError('');
    return () => {
      uploadingAvatar.current?.abort();
      uploadingAvatar.current = null;
    };
  }, [userId]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setAvatarError('');
    setNewUsername(username);
    setUsernamePassword('');
    setUsernameError('');
    setUsernameNotice('');
    setDelError('');
    setDelNotice('');
  }, [open, initialTab, username]);

  useEffect(() => {
    if (!open || !userId || !onAvatarChanged || uploadingAvatar.current) return;
    const sequence = ++avatarRequest.current;
    const controller = new AbortController();
    fetch('/api/account/avatar', { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data = (await response.json()) as { avatar: AccountAvatarView };
        if (!controller.signal.aborted && sequence === avatarRequest.current)
          onAvatarChanged(data.avatar);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [open, userId, onAvatarChanged]);

  useEffect(() => {
    if (!open || tab !== 'deletion' || isAdmin) return;
    setLoadingDeletion(true);
    setDelError('');
    apiJson<AccountDeletionInfoResponse>('/api/account/deletion', { method: 'GET' })
      .then((res) => setDeletionInfo(res))
      .catch((err) => setDelError(err instanceof Error ? err.message : '读取注销状态失败'))
      .finally(() => setLoadingDeletion(false));
  }, [open, tab, isAdmin]);

  useEffect(() => {
    if (delCountdown <= 0) return;
    const timer = setTimeout(() => setDelCountdown((v) => v - 1), 1000);
    return () => clearTimeout(timer);
  }, [delCountdown]);

  if (!open) return null;

  async function uploadAvatar(file: File) {
    if (!canUploadAvatar || uploadingAvatar.current) return;
    const controller = new AbortController();
    uploadingAvatar.current = controller;
    avatarRequest.current++;
    setAvatarBusy(true);
    setAvatarError('');
    try {
      const checked = await validateAvatarFileClient(file);
      if (controller.signal.aborted) return;
      if (!checked.ok) throw new Error(checked.error);
      const body = new FormData();
      body.set('file', file);
      const response = await fetch('/api/account/avatar', {
        method: 'POST',
        cache: 'no-store',
        body,
        signal: controller.signal,
      });
      const data = (await response.json().catch(() => ({}))) as {
        avatar?: AccountAvatarView;
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
      if (!response.ok || !data.avatar) {
        const retry = Number(response.headers.get('Retry-After'));
        const message = data.error || '头像上传失败，请重试';
        throw new Error(
          response.status === 429 && retry > 0 ? `${message}（${retry} 秒后可重试）` : message,
        );
      }
      onAvatarChanged?.(data.avatar);
    } catch (reason) {
      if (controller.signal.aborted) return;
      setAvatarError(
        reason instanceof TypeError
          ? '连接失败，请检查网络后重试'
          : reason instanceof Error
            ? reason.message
            : '头像上传失败',
      );
    } finally {
      if (uploadingAvatar.current === controller) {
        uploadingAvatar.current = null;
        setAvatarBusy(false);
      }
    }
  }

  async function submitUsername(event: React.FormEvent) {
    event.preventDefault();
    setUsernameError('');
    setUsernameNotice('');
    const next = newUsername.trim();
    if (!/^[a-zA-Z0-9_]{3,40}$/.test(next)) {
      setUsernameError('用户名需为 3–40 位字母、数字或下划线');
      return;
    }
    setUsernameBusy(true);
    try {
      const res = await apiJson<{ username: string; nextChangeAt: number | null }>(
        '/api/account/username',
        {
          method: 'POST',
          body: JSON.stringify({ username: next, password: usernamePassword }),
        },
      );
      setUsernamePassword('');
      setUsernameNotice(
        `用户名已更新为 @${res.username}${
          res.nextChangeAt ? `，下次可修改时间：${formatBeijingDateTime(res.nextChangeAt)}` : ''
        }。`,
      );
      await onUpdated();
    } catch (err) {
      setUsernameError(err instanceof Error ? err.message : '修改用户名失败');
    } finally {
      setUsernameBusy(false);
    }
  }

  async function sendDeletionCode() {
    setDelBusy('code');
    setDelError('');
    setDelNotice('');
    try {
      const res = await apiJson<{ challengeId: string; message?: string }>(
        '/api/account/deletion/code',
        { method: 'POST', body: JSON.stringify({ action: 'apply' }) },
      );
      setDelChallengeId(res.challengeId);
      setDelCountdown(60);
      setDelNotice(res.message || '注销验证码已发送至当前账号邮箱，10 分钟内有效。');
    } catch (err) {
      setDelError(err instanceof Error ? err.message : '发送验证码失败');
    } finally {
      setDelBusy('');
    }
  }

  async function submitDeletion(event: React.FormEvent) {
    event.preventDefault();
    setDelError('');
    setDelNotice('');
    if (!delChallengeId) {
      setDelError('请先向当前账号邮箱获取 6 位验证码');
      return;
    }
    if (!delConfirmed || !delConfirmedAgain || !delAckDocs) {
      setDelError('请勾选全部确认项（含原始文档保留与匿名化说明）');
      return;
    }
    setDelBusy('apply');
    try {
      await apiJson('/api/account/deletion/apply', {
        method: 'POST',
        body: JSON.stringify({
          password: delPassword,
          challengeId: delChallengeId,
          code: delCode.trim(),
          confirmed: true,
          confirmedAgain: true,
          acknowledgeRetainedDocuments: true,
        }),
      });
      await onUpdated();
      onClose();
    } catch (err) {
      setDelError(err instanceof Error ? err.message : '提交注销申请失败');
    } finally {
      setDelBusy('');
    }
  }

  const profile = identity?.profile || {};
  const blockers = deletionInfo?.blockers || [];
  const teacherWarnings = deletionInfo?.teacherWarnings || [];

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="账号与安全">
      <div className="modal account-security-modal">
        <div className="modal-header">
          <div className="account-security-title">
            <UserCog size={18} />
            <h2>账号与安全</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="account-security-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'profile'}
            className={tab === 'profile' ? 'active' : ''}
            onClick={() => setTab('profile')}
          >
            <Lock size={14} />
            实名与组织资料
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'username'}
            className={tab === 'username' ? 'active' : ''}
            onClick={() => setTab('username')}
          >
            <KeyRound size={14} />
            修改用户名
          </button>
          {!isAdmin && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'deletion'}
              className={tab === 'deletion' ? 'active danger' : 'danger'}
              onClick={() => setTab('deletion')}
            >
              <ShieldAlert size={14} />
              注销账号
            </button>
          )}
        </div>

        <div className="account-security-body">
          {tab === 'profile' && (
            <div className="account-locked-grid">
              <section className="account-avatar-settings" aria-label="头像">
                <UserAvatar
                  userId={userId}
                  username={username}
                  realName={profile.realName}
                  avatarUrl={avatar?.url}
                  status={avatar?.status ?? 'none'}
                  size="lg"
                />
                <div className="account-avatar-controls">
                  <strong>头像</strong>
                  <div role="status">
                    {avatarBusy ? '正在提交头像…' : AVATAR_STATUS_LABELS[avatar?.status ?? 'none']}
                  </div>
                  {avatar?.status === 'rejected' && avatar.note && <p>驳回原因：{avatar.note}</p>}
                  {canUploadAvatar && (
                    <label>
                      {avatar?.status === 'rejected' ? '重新上传头像' : '选择头像图片'}
                      <input
                        type="file"
                        accept={AVATAR_ALLOWED_MIMES.join(',')}
                        disabled={avatarBusy}
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0];
                          event.currentTarget.value = '';
                          if (file) void uploadAvatar(file);
                        }}
                      />
                    </label>
                  )}
                  {avatarError && (
                    <p className="error" role="alert">
                      {avatarError}
                    </p>
                  )}
                </div>
              </section>
              <p className="account-gate-muted">
                以下核心身份字段在补全后自动锁定不可自行修改；如信息填写有误，请联系站点管理员核实更正（系统将记录审计日志）。
              </p>
              <label>
                当前用户名
                <input value={`@${username}`} readOnly disabled />
              </label>
              <div className="auth-two-col">
                <label>
                  真实姓名（锁定）
                  <input value={profile.realName || '未补全'} readOnly disabled />
                </label>
                {identity?.role !== 'teacher' && (
                  <label>
                    学号（锁定）
                    <input value={profile.studentNumber || '未补全'} readOnly disabled />
                  </label>
                )}
              </div>
              <div className="auth-two-col">
                <label>
                  学校（锁定）
                  <input value={profile.schoolName || '未配置'} readOnly disabled />
                </label>
                <label>
                  系部（锁定）
                  <input value={profile.departmentName || '未配置'} readOnly disabled />
                </label>
              </div>
              {identity?.role !== 'teacher' && (
                <div className="auth-two-col">
                  <label>
                    班级（锁定）
                    <input value={profile.className || '未配置'} readOnly disabled />
                  </label>
                  <label>
                    性别（锁定）
                    <input value={profile.gender || '未补全'} readOnly disabled />
                  </label>
                </div>
              )}
            </div>
          )}

          {tab === 'username' && (
            <form className="account-gate-form" onSubmit={submitUsername}>
              <p className="account-gate-muted">
                用户名全站唯一且不区分大小写，每 30 天可修改一次，修改需验证当前密码。
              </p>
              <label>
                新用户名
                <input
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="3–40 位字母、数字或下划线"
                  pattern="[A-Za-z0-9_]{3,40}"
                  minLength={3}
                  maxLength={40}
                  required
                  disabled={usernameBusy}
                />
              </label>
              <label>
                当前密码
                <input
                  type="password"
                  autoComplete="current-password"
                  value={usernamePassword}
                  onChange={(e) => setUsernamePassword(e.target.value)}
                  placeholder="输入当前账号密码以确认"
                  required
                  disabled={usernameBusy}
                />
              </label>
              {usernameError && (
                <p role="alert" className="error-text">
                  {usernameError}
                </p>
              )}
              {usernameNotice && (
                <p role="status" className="auth-message">
                  {usernameNotice}
                </p>
              )}
              <div className="account-gate-actions">
                <button type="submit" className="button primary" disabled={usernameBusy}>
                  {usernameBusy ? '正在保存…' : '保存新用户名'}
                </button>
              </div>
            </form>
          )}

          {tab === 'deletion' && !isAdmin && (
            <div className="account-deletion-box">
              <div className="account-gate-alert danger">
                <ShieldAlert size={18} />
                <div>
                  <strong>注销后进入 72 小时（3 天）冷静期，到期自动彻底清理</strong>
                  <p>
                    申请后将立即撤销其他设备会话；冷静期内可登录撤销。到期将删除个人事项、上传文件、录音、问答与资格档案并释放用户名/邮箱/学号；队伍共享内容、已提交材料包与合法审核批注将保留并匿名化处理。
                  </p>
                </div>
              </div>

              {loadingDeletion ? (
                <p className="account-gate-muted">正在检查账号关联与阻塞项…</p>
              ) : (
                <>
                  {blockers.length > 0 && (
                    <div className="account-blocker-box">
                      <strong>当前存在以下阻塞项，暂不可提交注销：</strong>
                      <ul>
                        {blockers.map((b, i) => (
                          <li key={`${b.code}-${i}`}>
                            {b.code === 'ACTIVE_TEAM_LEADER'
                              ? '你仍是活跃队伍的队长：请先在「比赛与队伍」中转让队长、退出或解散队伍。'
                              : b.code === 'PACK_SUBMISSION_PENDING'
                                ? '存在尚未审核完结的提交材料包且队伍无其他队长：请先处理队伍交接。'
                                : b.code}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {teacherWarnings.length > 0 && (
                    <div className="account-warning-box">
                      <strong>教师账号关联提醒（建议先手动移交或处理）：</strong>
                      <ul>
                        {teacherWarnings.map((w) => (
                          <li key={w.kind}>
                            {WARNING_LABELS[w.kind] || w.kind}：{w.count} 项
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <form className="account-gate-form" onSubmit={submitDeletion}>
                    <label>
                      当前密码
                      <input
                        type="password"
                        autoComplete="current-password"
                        value={delPassword}
                        onChange={(e) => setDelPassword(e.target.value)}
                        placeholder="输入当前账号密码"
                        required
                        disabled={!!delBusy || blockers.length > 0}
                      />
                    </label>
                    <label>
                      账号邮箱验证码
                      <div className="auth-code-row">
                        <input
                          inputMode="numeric"
                          value={delCode}
                          onChange={(e) =>
                            setDelCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                          }
                          placeholder="6 位数字验证码"
                          pattern="[0-9]{6}"
                          required
                          disabled={!!delBusy || blockers.length > 0}
                        />
                        <button
                          type="button"
                          className="button secondary"
                          onClick={() => void sendDeletionCode()}
                          disabled={!!delBusy || delCountdown > 0 || blockers.length > 0}
                        >
                          {delCountdown ? `${delCountdown} 秒后重发` : '获取验证码'}
                        </button>
                      </div>
                    </label>

                    <label className="account-check-row">
                      <input
                        type="checkbox"
                        checked={delConfirmed}
                        onChange={(e) => setDelConfirmed(e.target.checked)}
                        disabled={!!delBusy || blockers.length > 0}
                      />
                      <span>
                        我确认申请注销当前账号，并在 72 小时冷静期结束后永久清理个人数据。
                      </span>
                    </label>
                    <label className="account-check-row">
                      <input
                        type="checkbox"
                        checked={delConfirmedAgain}
                        onChange={(e) => setDelConfirmedAgain(e.target.checked)}
                        disabled={!!delBusy || blockers.length > 0}
                      />
                      <span>二次确认：我已备份所需资料，知晓到期后不可恢复。</span>
                    </label>
                    <label className="account-check-row">
                      <input
                        type="checkbox"
                        checked={delAckDocs}
                        onChange={(e) => setDelAckDocs(e.target.checked)}
                        disabled={!!delBusy || blockers.length > 0}
                      />
                      <span>
                        我已了解：队伍共享内容、已提交材料包与教师审核记录将匿名保留；若原始上传文档正文内本身包含个人姓名，系统无法自动抹除。
                      </span>
                    </label>

                    {delError && (
                      <p role="alert" className="error-text">
                        {delError}
                      </p>
                    )}
                    {delNotice && (
                      <p role="status" className="auth-message">
                        {delNotice}
                      </p>
                    )}

                    <div className="account-gate-actions">
                      <button
                        type="submit"
                        className="button danger"
                        disabled={!!delBusy || blockers.length > 0}
                      >
                        <Trash2 size={14} />
                        {delBusy === 'apply' ? '正在提交…' : '提交注销申请（进入 3 天冷静期）'}
                      </button>
                    </div>
                  </form>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
