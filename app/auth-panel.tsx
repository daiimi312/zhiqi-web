'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_PLACEHOLDER,
  EXISTING_PASSWORD_MAX_LENGTH,
} from '@/lib/password-policy';
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CalendarDays,
  Eye,
  EyeOff,
  FileText,
  GraduationCap,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import type {
  ExtendedStatus,
  OrganizationSchoolOption,
  PublicOrganizationsResponse,
} from './v2-types';

// 四种账号操作共用表单，mode 决定字段、标题和提交接口。
type Mode = 'login' | 'register' | 'reset-password' | 'recover-username';
type Identity = 'student' | 'teacher';

type Props = {
  delivery: { email: boolean };
  allowUnverified: boolean;
  onAuthenticated: () => Promise<void>;
  initialIdentity?: Identity;
};

// 账号请求统一发送 JSON，Cookie 由浏览器按同源规则携带。
async function auth(action: string, body: unknown, extraHeaders?: Record<string, string>) {
  const response = await fetch(`/api/auth/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(result.error || `操作失败，请稍后重试（HTTP ${response.status}）`);
  return result;
}

/**
 * 复用登录、注册和邮箱找回表单；支持学生/教师身份切换。
 * 教师注册必须使用学校邮箱接收 6 位验证码，不做本地演示码兜底，所有域名与服务校验均以后端为准。
 */
export default function AuthPanel({
  delivery,
  allowUnverified,
  onAuthenticated,
  initialIdentity = 'student',
}: Props) {
  const [identity, setIdentity] = useState<Identity>(initialIdentity);
  const [mode, setMode] = useState<Mode>('login');

  // 登录标识：学生可用用户名/邮箱，教师主输入学校邮箱（后端兼容用户名）。
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [contact, setContact] = useState('');

  // 实名与组织字典字段（学生与教师共用学校/系部）
  const [realName, setRealName] = useState('');
  const [studentNumber, setStudentNumber] = useState('');
  const [gender, setGender] = useState<'男' | '女' | ''>('');
  const [schoolId, setSchoolId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [classId, setClassId] = useState('');
  const [employeeNo, setEmployeeNo] = useState('');
  const [orgs, setOrgs] = useState<OrganizationSchoolOption[]>([]);
  const [orgConfigured, setOrgConfigured] = useState(true);
  const [orgLoaded, setOrgLoaded] = useState(false);

  // 密码仅保存在当前组件内存，不写入浏览器存储。
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [visible, setVisible] = useState(false);

  // 验证码与挑战 ID
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [adminRedirectHint, setAdminRedirectHint] = useState(false);
  const [message, setMessage] = useState('');
  const [found, setFound] = useState('');
  const [countdown, setCountdown] = useState(0);

  // 支持从 /teacher 或 /admin/teachers 跳转 /?role=teacher 时自动选中教师身份。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('role') === 'teacher') {
      setIdentity('teacher');
      try {
        if (sessionStorage.getItem('zhiqi-teacher-password-changed') === '1') {
          sessionStorage.removeItem('zhiqi-teacher-password-changed');
          setMessage('密码已更新，请使用新密码重新登录。');
        }
      } catch {
        // 登录页面在浏览器禁用存储时仍然可用。
      }
    }
    if (params.get('mode') === 'register') {
      setMode('register');
    }
  }, []);

  useEffect(() => {
    if (mode !== 'register') return;
    let active = true;
    fetch('/api/organizations')
      .then((res) => res.json())
      .then((data: PublicOrganizationsResponse) => {
        if (!active) return;
        setOrgs(Array.isArray(data?.schools) ? data.schools : []);
        setOrgConfigured(Boolean(data?.configured));
        setOrgLoaded(true);
      })
      .catch(() => {
        if (!active) return;
        setOrgLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [mode]);

  const selectedSchool = orgs.find((item) => item.id === schoolId) || null;
  const orgDepartments = selectedSchool?.departments || [];
  const selectedDepartment = orgDepartments.find((item) => item.id === departmentId) || null;
  const orgClasses = selectedDepartment?.classes || [];

  const ready = delivery.email;
  const recovery = mode === 'reset-password' || mode === 'recover-username';
  const isTeacher = identity === 'teacher' && !recovery;
  // 教师注册强制走学校邮箱验证码，不允许未验证跳过。
  const needsCode = recovery || (mode === 'register' && (isTeacher || ready || !allowUnverified));

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setTimeout(() => setCountdown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  function resetSensitive() {
    setPassword('');
    setConfirm('');
    setCode('');
    setChallengeId('');
    setError('');
    setAdminRedirectHint(false);
    setMessage('');
    setFound('');
    setVisible(false);
  }

  function changeMode(next: Mode) {
    setMode(next);
    resetSensitive();
  }

  function changeIdentity(next: Identity) {
    if (next === identity) return;
    setIdentity(next);
    resetSensitive();
  }

  async function sendCode() {
    const email = contact.trim();
    if (!email) {
      setError(isTeacher ? '请先输入学校邮箱地址' : '请先输入邮箱地址');
      return;
    }
    setBusy('正在发送验证码');
    setError('');
    setMessage('');
    try {
      const purpose =
        mode === 'register' ? (isTeacher ? 'teacher-register' : 'register') : 'recover';
      const result = await auth('code', { contact: email, purpose });
      setChallengeId(String(result.challengeId || ''));
      setCountdown(60);
      setMessage(result.message || '6 位验证码已发送，10 分钟内有效。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '发送失败，请重试');
    } finally {
      setBusy('');
    }
  }

  async function routeAfterLogin() {
    try {
      const statusRes = await fetch('/api/status');
      const statusData = (await statusRes.json().catch(() => ({}))) as ExtendedStatus;
      if (statusData?.deletion?.status === 'pending') {
        await onAuthenticated();
        return;
      }
      const user = statusData?.user;
      if (!user) {
        await onAuthenticated();
        return;
      }
      // 站点管理员不使用学生/教师共用登录页：立即撤销会话并提示前往独立 /admin/login。
      if (user.isAdmin) {
        await fetch('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => {});
        setPassword('');
        setAdminRedirectHint(true);
        setError('站点管理员请使用独立的管理员登录入口。');
        return;
      }
      if (isTeacher) {
        const ts = user.teacherStatus;
        if (ts === 'verified' || ts === 'pending' || ts === 'rejected' || ts === 'expired') {
          window.location.href = '/teacher';
          return;
        }
      }
      // 普通学生账号（或以教师入口登录的普通学生）进入学生工作台。
      await onAuthenticated();
    } catch {
      await onAuthenticated();
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setAdminRedirectHint(false);
    setMessage('');
    if ((mode === 'register' || mode === 'reset-password') && password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    if (needsCode && !challengeId) {
      setError(isTeacher ? '请先向学校邮箱获取 6 位验证码' : '请先获取验证码');
      return;
    }
    if (mode === 'register' && orgConfigured) {
      if (!schoolId || !departmentId) {
        setError('请选择所属学校与系部');
        return;
      }
      if (!isTeacher) {
        const cleaned = realName.trim().replace(/\s+/g, '');
        if (cleaned.length < 2 || cleaned.length > 12) {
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
    }
    setBusy(mode === 'login' ? '正在登录' : '正在提交');
    try {
      if (mode === 'register' && isTeacher) {
        await auth(
          'register-teacher',
          {
            challengeId,
            code: code.trim(),
            contact: contact.trim(),
            username: username.trim(),
            password,
            realName: realName.trim(),
            employeeNo: employeeNo.trim(),
            ...(orgConfigured
              ? {
                  schoolId,
                  departmentId,
                  department: selectedDepartment?.name || '',
                }
              : { department: '待配置' }),
          },
          orgConfigured ? { 'X-Zhiqi-Identity': '1' } : undefined,
        );
        window.location.href = '/teacher';
        return;
      }

      const result = await auth(
        mode,
        mode === 'login'
          ? {
              identifier: identifier.trim(),
              password,
              role: isTeacher ? 'teacher' : 'student',
            }
          : mode === 'register'
            ? {
                username: username.trim(),
                contact: contact.trim(),
                password,
                ...(needsCode ? { challengeId, code: code.trim() } : {}),
                ...(orgConfigured
                  ? {
                      realName: realName.trim(),
                      studentNumber: studentNumber.trim(),
                      schoolId,
                      departmentId,
                      classId,
                      gender,
                    }
                  : {}),
              }
            : {
                username: username.trim(),
                contact: contact.trim(),
                password: mode === 'recover-username' ? undefined : password,
                ...(needsCode ? { challengeId, code: code.trim() } : {}),
              },
        mode === 'register' && orgConfigured ? { 'X-Zhiqi-Identity': '1' } : undefined,
      );

      if (mode === 'login') {
        await routeAfterLogin();
      } else if (mode === 'register') {
        await onAuthenticated();
      } else if (mode === 'recover-username') {
        setFound(result.username);
        setMessage(result.message);
      } else {
        changeMode('login');
        setMessage('密码已重置，请使用新密码登录。');
        setIdentifier(contact);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请稍后重试');
    } finally {
      setBusy('');
    }
  }

  const heading =
    mode === 'login'
      ? isTeacher
        ? '教师登录'
        : '登录知期'
      : mode === 'register'
        ? isTeacher
          ? '教师认证注册'
          : '注册学生账号'
        : mode === 'reset-password'
          ? '重置密码'
          : '找回用户名';

  return (
    <main className="login-page">
      <div className="login-shell">
        <section className="login-intro">
          <div className="brand">
            <span className="brand-icon">
              <BookOpen size={22} />
            </span>
            <span>
              知期<small>通知与比赛行动助手</small>
            </span>
          </div>
          <h2>
            比赛通知，
            <br />
            一处整理。
          </h2>
          <p>
            {isTeacher
              ? '面向高校指导教师：发布赛事通知、追踪参赛队伍进度与材料包批注。'
              : '读通知，核对要求，安排待办。'}
          </p>
          <div className="login-feature">
            <FileText size={17} />
            {isTeacher ? '直传解析与赛事下发' : '通知归档'}
          </div>
          <div className="login-feature">
            <ShieldCheck size={17} />
            {isTeacher ? '学校邮箱认证与隐私边界' : '资料加密保存'}
          </div>
          <div className="login-feature">
            <CalendarDays size={17} />
            {isTeacher ? '参赛队伍进度看板' : '日历导出'}
          </div>
        </section>

        <form className="login-card auth-card" onSubmit={submit}>
          {recovery ? (
            <button
              type="button"
              className="auth-back"
              onClick={() => changeMode('login')}
              disabled={!!busy}
            >
              <ArrowLeft size={14} />
              返回登录
            </button>
          ) : (
            <>
              <div className="auth-identity-switch" role="tablist" aria-label="登录身份选择">
                <button
                  type="button"
                  role="tab"
                  aria-selected={identity === 'student'}
                  className={identity === 'student' ? 'active' : ''}
                  onClick={() => changeIdentity('student')}
                  disabled={!!busy}
                >
                  <UserRound size={15} />
                  学生
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={identity === 'teacher'}
                  className={identity === 'teacher' ? 'active' : ''}
                  onClick={() => changeIdentity('teacher')}
                  disabled={!!busy}
                >
                  <GraduationCap size={15} />
                  教师
                </button>
              </div>
              <div className="segmented auth-tabs">
                <button
                  type="button"
                  aria-pressed={mode === 'login'}
                  className={mode === 'login' ? 'selected' : ''}
                  onClick={() => changeMode('login')}
                  disabled={!!busy}
                >
                  登录
                </button>
                <button
                  type="button"
                  aria-pressed={mode === 'register'}
                  className={mode === 'register' ? 'selected' : ''}
                  onClick={() => changeMode('register')}
                  disabled={!!busy}
                >
                  注册
                </button>
              </div>
            </>
          )}

          <span className="brand-icon">
            {isTeacher ? <GraduationCap size={23} /> : <KeyRound size={23} />}
          </span>
          <h1>{heading}</h1>

          {mode === 'login' ? (
            <label>
              {isTeacher ? '学校邮箱 / 用户名 / 真实姓名' : '用户名 / 邮箱 / 真实姓名'}
              <input
                autoComplete="username"
                placeholder={
                  isTeacher
                    ? '输入学校邮箱、用户名或认证时填写的真实姓名'
                    : '输入用户名、邮箱或真实姓名'
                }
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                required
                maxLength={254}
                disabled={!!busy}
              />
            </label>
          ) : (
            <>
              {mode === 'register' && (
                <label>
                  用户名
                  <input
                    autoComplete="username"
                    placeholder="3—40 位字母、数字或下划线"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    pattern="[A-Za-z0-9_]{3,40}"
                    minLength={3}
                    maxLength={40}
                    disabled={!!busy}
                  />
                  <small>用户名不区分大小写，全站唯一保留。</small>
                </label>
              )}

              {mode === 'register' && orgLoaded && !orgConfigured && (
                <p className="auth-hint">
                  站点尚未配置学校/系部/班级组织字典，请联系管理员先在管理后台配置组织架构后再补全实名资料。
                </p>
              )}

              {mode === 'register' && !isTeacher && orgConfigured && (
                <>
                  <div className="auth-two-col">
                    <label>
                      真实姓名（2–12 字，锁定）
                      <input
                        placeholder="输入真实姓名"
                        value={realName}
                        onChange={(e) => setRealName(e.target.value)}
                        required
                        minLength={2}
                        maxLength={20}
                        disabled={!!busy}
                      />
                    </label>
                    <label>
                      学号（提交后锁定）
                      <input
                        placeholder="输入学号"
                        value={studentNumber}
                        onChange={(e) => setStudentNumber(e.target.value)}
                        required
                        maxLength={60}
                        disabled={!!busy}
                      />
                    </label>
                  </div>
                  <div className="auth-two-col">
                    <label>
                      性别（提交后锁定）
                      <select
                        value={gender}
                        onChange={(e) => setGender(e.target.value as '男' | '女' | '')}
                        required
                        disabled={!!busy}
                      >
                        <option value="">请选择性别</option>
                        <option value="男">男</option>
                        <option value="女">女</option>
                      </select>
                    </label>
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
                        disabled={!!busy}
                      >
                        <option value="">请选择学校</option>
                        {orgs.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="auth-two-col">
                    <label>
                      系部
                      <select
                        value={departmentId}
                        onChange={(e) => {
                          setDepartmentId(e.target.value);
                          setClassId('');
                        }}
                        required
                        disabled={!!busy || !schoolId}
                      >
                        <option value="">{schoolId ? '请选择系部' : '请先选学校'}</option>
                        {orgDepartments.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      班级
                      <select
                        value={classId}
                        onChange={(e) => setClassId(e.target.value)}
                        required
                        disabled={!!busy || !departmentId}
                      >
                        <option value="">{departmentId ? '请选择班级' : '请先选系部'}</option>
                        {orgClasses.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </>
              )}

              {mode === 'register' && isTeacher && (
                <>
                  <div className="auth-two-col">
                    <label>
                      真实姓名
                      <input
                        placeholder="输入真实姓名"
                        value={realName}
                        onChange={(e) => setRealName(e.target.value)}
                        required
                        maxLength={60}
                        disabled={!!busy}
                      />
                    </label>
                    <label>
                      工号
                      <input
                        placeholder="输入教师工号"
                        value={employeeNo}
                        onChange={(e) => setEmployeeNo(e.target.value)}
                        required
                        maxLength={60}
                        disabled={!!busy}
                      />
                    </label>
                  </div>
                  {orgConfigured && (
                    <div className="auth-two-col">
                      <label>
                        学校
                        <select
                          value={schoolId}
                          onChange={(e) => {
                            setSchoolId(e.target.value);
                            setDepartmentId('');
                          }}
                          required
                          disabled={!!busy}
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
                          onChange={(e) => setDepartmentId(e.target.value)}
                          required
                          disabled={!!busy || !schoolId}
                        >
                          <option value="">{schoolId ? '请选择系部' : '请先选学校'}</option>
                          {orgDepartments.map((d) => (
                            <option key={d.id} value={d.id}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                  )}
                </>
              )}

              <label>
                {isTeacher ? '学校邮箱' : '邮箱'}
                <input
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder={
                    isTeacher ? '输入学校邮箱（如 name@university.edu）' : '输入邮箱地址'
                  }
                  value={contact}
                  onChange={(e) => {
                    setContact(e.target.value);
                    setChallengeId('');
                    setCode('');
                  }}
                  required
                  maxLength={254}
                  disabled={!!busy}
                />
                {isTeacher && (
                  <small>
                    请使用学校邮箱（支持常见教育域名，如 .edu / .edu.cn / .edu.hk / .ac.uk / .ac.jp
                    等，具体以后端校验为准）。
                  </small>
                )}
              </label>

              {!ready && contact && (
                <p className="auth-hint">
                  {isTeacher
                    ? '当前站点邮箱发信服务可能未配置，点击获取验证码后将以服务端返回提示为准。'
                    : recovery
                      ? '验证码服务暂未开通。'
                      : allowUnverified
                        ? '联系方式尚未验证。'
                        : '该验证码服务暂未开通，请稍后注册。'}
                </p>
              )}

              {needsCode && (
                <label>
                  {isTeacher ? '学校邮箱验证码' : '验证码'}
                  <div className="auth-code-row">
                    <input
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      required
                      pattern="[0-9]{6}"
                      placeholder="6 位验证码（10 分钟有效）"
                      disabled={!!busy}
                    />
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => void sendCode()}
                      disabled={
                        !!busy || !contact.trim() || (!isTeacher && !ready) || countdown > 0
                      }
                    >
                      {countdown ? `${countdown} 秒后重发` : '获取验证码'}
                    </button>
                  </div>
                </label>
              )}
            </>
          )}

          {mode !== 'recover-username' && (
            <label>
              {mode === 'reset-password' ? '新密码' : '密码'}
              <div className="password-input">
                <input
                  type={visible ? 'text' : 'password'}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={mode === 'login' ? EXISTING_PASSWORD_MAX_LENGTH : PASSWORD_MAX_LENGTH}
                  placeholder={mode === 'login' ? '输入密码' : PASSWORD_PLACEHOLDER}
                  disabled={!!busy}
                />
                <button
                  type="button"
                  aria-label={visible ? '隐藏密码' : '显示密码'}
                  onClick={() => setVisible(!visible)}
                >
                  {visible ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </label>
          )}

          {(mode === 'register' || mode === 'reset-password') && (
            <label>
              确认密码
              <input
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
                minLength={PASSWORD_MIN_LENGTH}
                maxLength={PASSWORD_MAX_LENGTH}
                placeholder="再输入一次密码"
                disabled={!!busy}
              />
            </label>
          )}

          {mode === 'register' && isTeacher && (
            <p className="auth-teacher-note">
              注册提交后即可先进入教师工作台开展赛事与通知管理；管理员将在 7
              个工作日内完成认证审核，到期未通过将自动取消教师权限。
            </p>
          )}

          {error && (
            <div role="alert" className="auth-error-block">
              <p className="error-text">{error}</p>
              {adminRedirectHint && (
                <Link href="/admin/login" className="button secondary small auth-admin-jump-btn">
                  <ShieldCheck size={13} />
                  前往管理员登录
                  <ArrowRight size={13} />
                </Link>
              )}
            </div>
          )}
          {message && (
            <p role="status" className="auth-message">
              {message}
            </p>
          )}

          {found ? (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                setIdentifier(found);
                changeMode('login');
              }}
            >
              返回登录
              <ArrowRight size={16} />
            </button>
          ) : (
            <button
              className="button primary"
              disabled={!!busy || (!isTeacher && needsCode && !ready)}
            >
              {busy ? <LoaderCircle size={15} className="spin" /> : null}
              {busy ||
                (mode === 'login'
                  ? isTeacher
                    ? '登录教师工作台'
                    : '登录工作台'
                  : mode === 'register'
                    ? isTeacher
                      ? '提交教师认证并注册'
                      : '创建账号'
                    : mode === 'reset-password'
                      ? '重置密码'
                      : '找回用户名')}
              <ArrowRight size={16} />
            </button>
          )}

          {mode === 'login' && (
            <>
              <div className="auth-links">
                <button type="button" onClick={() => changeMode('reset-password')}>
                  忘记密码
                </button>
                <span>·</span>
                <button type="button" onClick={() => changeMode('recover-username')}>
                  忘记用户名
                </button>
              </div>
              <div className="auth-admin-entry">
                <Link href="/admin/login">管理员登录 →</Link>
              </div>
            </>
          )}
        </form>
      </div>
    </main>
  );
}
