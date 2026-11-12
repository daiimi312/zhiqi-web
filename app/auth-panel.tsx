'use client';

import { useEffect, useState } from 'react';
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
  KeyRound,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';

type Mode = 'login' | 'register' | 'reset-password' | 'recover-username';
type Props = {
  delivery: { email: boolean };
  allowUnverified: boolean;
  onAuthenticated: () => Promise<void>;
};
const titles: Record<Mode, string> = {
  login: '登录知期',
  register: '注册账号',
  'reset-password': '重置密码',
  'recover-username': '找回用户名',
};

async function auth(action: string, body: unknown) {
  const response = await fetch(`/api/auth/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试');
  return result;
}

/**
 * 复用登录、注册和邮箱找回表单。验证码渠道由服务器状态决定，界面不保存验证码或登录凭据。
 */
export default function AuthPanel({ delivery, allowUnverified, onAuthenticated }: Props) {
  const [mode, setMode] = useState<Mode>('login');
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [contact, setContact] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [visible, setVisible] = useState(false);
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [found, setFound] = useState('');
  const [countdown, setCountdown] = useState(0);
  const ready = delivery.email;
  const recovery = mode === 'reset-password' || mode === 'recover-username';
  const needsCode = recovery || (mode === 'register' && (ready || !allowUnverified));
  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setTimeout(() => setCountdown((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);
  function changeMode(next: Mode) {
    setMode(next);
    setPassword('');
    setConfirm('');
    setCode('');
    setChallengeId('');
    setError('');
    setMessage('');
    setFound('');
    setVisible(false);
  }
  async function sendCode() {
    setBusy('正在发送验证码');
    setError('');
    setMessage('');
    try {
      const result = await auth('code', {
        contact,
        purpose: mode === 'register' ? 'register' : 'recover',
      });
      setChallengeId(result.challengeId);
      setCountdown(60);
      setMessage(result.message);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '发送失败，请重试');
    } finally {
      setBusy('');
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setMessage('');
    if ((mode === 'register' || mode === 'reset-password') && password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    if (needsCode && !challengeId) {
      setError('请先获取验证码');
      return;
    }
    setBusy(mode === 'login' ? '正在登录' : '正在提交');
    try {
      const result = await auth(
        mode,
        mode === 'login'
          ? { identifier, password }
          : {
              username,
              contact,
              password: mode === 'recover-username' ? undefined : password,
              ...(needsCode ? { challengeId, code } : {}),
            },
      );
      if (mode === 'login' || mode === 'register') await onAuthenticated();
      else if (mode === 'recover-username') {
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
  return (
    <main className="login-page">
      <div className="login-shell">
        <section className="login-intro">
          <div className="brand">
            <span className="brand-icon">
              <BookOpen size={22} />
            </span>
            <span>
              知期<small>ZHIQI</small>
            </span>
          </div>
          <h2>
            校园通知，
            <br />
            一处整理。
          </h2>
          <p>读通知，核对要求，安排待办。</p>
          <div className="login-feature">
            <FileText size={17} />
            通知归档
          </div>
          <div className="login-feature">
            <ShieldCheck size={17} />
            资料加密保存
          </div>
          <div className="login-feature">
            <CalendarDays size={17} />
            日历导出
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
          )}
          <span className="brand-icon">
            <KeyRound size={23} />
          </span>
          <h1>{titles[mode]}</h1>
          {mode === 'login' ? (
            <label>
              用户名 / 邮箱
              <input
                autoComplete="username"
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
                  <small>用户名不区分大小写，不可重复。</small>
                </label>
              )}
              <label>
                邮箱
                <input
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder="输入邮箱地址"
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
              </label>
              {!ready && contact && (
                <p className="auth-hint">
                  {recovery
                    ? '验证码服务暂未开通。'
                    : allowUnverified
                      ? '联系方式尚未验证。'
                      : '该验证码服务暂未开通，请稍后注册。'}
                </p>
              )}
              {needsCode && (
                <label>
                  验证码
                  <div className="auth-code-row">
                    <input
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      required
                      pattern="[0-9]{6}"
                      placeholder="6 位验证码"
                      disabled={!!busy}
                    />
                    <button
                      type="button"
                      className="button secondary"
                      onClick={sendCode}
                      disabled={!!busy || !contact.trim() || !ready || countdown > 0}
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
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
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
            <button className="button primary" disabled={!!busy || (needsCode && !ready)}>
              {busy ? <LoaderCircle size={15} className="spin" /> : null}
              {busy ||
                (mode === 'login'
                  ? '登录工作台'
                  : mode === 'register'
                    ? '创建账号'
                    : mode === 'reset-password'
                      ? '重置密码'
                      : '找回用户名')}
              <ArrowRight size={16} />
            </button>
          )}
          {mode === 'login' && (
            <div className="auth-links">
              <button type="button" onClick={() => changeMode('reset-password')}>
                忘记密码
              </button>
              <span>·</span>
              <button type="button" onClick={() => changeMode('recover-username')}>
                忘记用户名
              </button>
            </div>
          )}
        </form>
      </div>
    </main>
  );
}
