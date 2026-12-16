'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Eye,
  EyeOff,
  LoaderCircle,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { EXISTING_PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@/lib/password-policy';
import type { ExtendedStatus } from '@/app/v2-types';

export default function AdminLoginPage() {
  const [checking, setChecking] = useState(true);
  const [sessionNotice, setSessionNotice] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/status');
        const data = (await res.json().catch(() => ({}))) as ExtendedStatus;
        if (!active) return;
        // 仅当同时具备站点管理员身份与有效的管理员独立会话（adminAuthenticated === true）时才直接进入后台。
        if (!data.auth && data.user?.isAdmin && data.adminAuthenticated === true) {
          window.location.replace('/admin');
          return;
        }
        if (!data.auth && data.user?.isAdmin && data.adminAuthenticated !== true) {
          setSessionNotice(
            `当前浏览器仅持有普通会话（@${data.user.username}），尚未完成管理员独立认证，请重新输入管理员账号与密码登录管理后台。`,
          );
        } else if (!data.auth && data.user && !data.user.isAdmin) {
          setSessionNotice(
            `当前浏览器已登录普通账号「@${data.user.username}」，提交管理员账号后将自动切换并建立管理员独立会话。`,
          );
        }
      } catch {
        /* 保持登录表单可用 */
      } finally {
        if (active) setChecking(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const idText = identifier.trim();
    if (!idText || !password) return;
    setError('');
    setBusy('正在验证站点管理员身份…');
    try {
      const loginRes = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: idText, password }),
      });
      const loginData = (await loginRes.json().catch(() => ({}))) as {
        username?: string;
        adminExpiresAt?: number;
        error?: string;
      };
      if (!loginRes.ok) {
        setPassword('');
        setError(
          loginData.error ||
            (loginRes.status === 403
              ? '当前账号不是站点管理员，无法登录管理后台。'
              : '账号或密码不正确，请重试。'),
        );
        return;
      }

      // 后端已同时签发普通会话与 8 小时管理员独立会话 Cookie，直接进入管理后台。
      window.location.href = '/admin';
    } catch (reason) {
      setPassword('');
      setError(reason instanceof Error ? reason.message : '登录失败，请稍后重试');
    } finally {
      setBusy('');
    }
  }

  if (checking) {
    return (
      <main className="login-page">
        <div className="small-empty">
          <LoaderCircle size={22} className="spin" />
          <p>正在检查管理员会话…</p>
        </div>
      </main>
    );
  }

  return (
    <main className="login-page admin-login-page">
      <div className="login-shell admin-login-card">
        <section className="login-intro admin-login-intro">
          <div className="brand">
            <span className="brand-icon">
              <BookOpen size={22} />
            </span>
            <span>
              知期<small>管理后台</small>
            </span>
          </div>
          <span className="pill-soft admin-only-badge">
            <ShieldCheck size={13} />
            仅站点管理员可登录
          </span>
          <h2>
            站点治理，
            <br />
            独立授权。
          </h2>
          <p>统一查看全站运行指标、审核教师学校邮箱认证申请与管理参赛队伍。</p>
          <div className="login-feature">
            <ShieldCheck size={17} />
            独立管理员入口，与学生 / 教师工作台分离
          </div>
          <div className="login-feature">
            <Lock size={17} />
            严格校验站点管理员身份，非管理员自动拦截
          </div>
        </section>

        <form className="login-card auth-card admin-login-form" onSubmit={handleSubmit}>
          <div className="admin-login-icon">
            <ShieldCheck size={20} />
          </div>
          <h2>管理员登录</h2>
          <p className="subtle-note">仅站点管理员可登录，普通账号请使用常规登录入口。</p>

          {sessionNotice && (
            <div role="status" className="alert admin-switch-notice">
              <AlertCircle size={15} />
              <span>{sessionNotice}</span>
            </div>
          )}

          <label>
            管理员账号（用户名或邮箱）
            <input
              type="text"
              autoComplete="username"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="输入管理员用户名或邮箱"
              maxLength={120}
              required
              disabled={!!busy}
            />
          </label>

          <label>
            密码
            <div className="password-input">
              <input
                type={visible ? 'text' : 'password'}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入管理员密码"
                minLength={PASSWORD_MIN_LENGTH}
                maxLength={EXISTING_PASSWORD_MAX_LENGTH}
                required
                disabled={!!busy}
              />
              <button
                type="button"
                aria-label={visible ? '隐藏密码' : '显示密码'}
                onClick={() => setVisible((v) => !v)}
              >
                {visible ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </label>

          {error && (
            <div role="alert" className="alert error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            className="button primary admin-login-submit"
            disabled={!!busy || !identifier.trim() || !password}
          >
            {busy ? <LoaderCircle size={15} className="spin" /> : null}
            {busy || '登录管理后台'}
            <ArrowRight size={16} />
          </button>

          <div className="admin-login-footer">
            <Link href="/" className="admin-back-regular-link">
              <ArrowLeft size={13} />
              普通学生 / 教师请前往常规登录
            </Link>
          </div>
        </form>
      </div>
    </main>
  );
}
