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

// 四种账号操作共用表单，mode 决定字段、标题和提交接口。
type Mode = 'login' | 'register' | 'reset-password' | 'recover-username';
type Props = {
  delivery: { email: boolean };
  allowUnverified: boolean;
  onAuthenticated: () => Promise<void>;
};
// 标题与操作模式一一对应，切换时不单独维护第二份状态。
const titles: Record<Mode, string> = {
  login: '登录知期',
  register: '注册账号',
  'reset-password': '重置密码',
  'recover-username': '找回用户名',
};

// 账号请求统一发送 JSON，Cookie 由浏览器按同源规则携带。
async function auth(action: string, body: unknown) {
  // 操作名只来自表单固定模式，不使用用户输入拼接接口。
  const response = await fetch(`/api/auth/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // 读取服务器明确返回的结果或错误提示。
  const result = await response.json();
  // 非成功响应交给表单错误区展示，不继续进入工作台。
  if (!response.ok) throw new Error(result.error || '操作失败，请稍后重试');
  // 只把成功结果交给当前操作分支。
  return result;
}

/**
 * 复用登录、注册和邮箱找回表单。验证码渠道由服务器状态决定，界面不保存验证码或登录凭据。
 */
export default function AuthPanel({ delivery, allowUnverified, onAuthenticated }: Props) {
  // 首次进入显示登录，不自动注册或创建默认账号。
  const [mode, setMode] = useState<Mode>('login');
  // 登录标识可填写用户名或邮箱。
  const [identifier, setIdentifier] = useState('');
  // 注册用户名和登录标识分开保存。
  const [username, setUsername] = useState('');
  // 邮箱用于注册验证、重置密码和找回用户名。
  const [contact, setContact] = useState('');
  // 密码仅保存在当前组件内存，不写入浏览器存储。
  const [password, setPassword] = useState('');
  // 确认密码用于提交前检查两次输入一致。
  const [confirm, setConfirm] = useState('');
  // 默认隐藏密码，用户可主动切换可见状态。
  const [visible, setVisible] = useState(false);
  // 保存用户从邮箱收到并填写的验证码。
  const [code, setCode] = useState('');
  // 保存服务器签发的验证请求 ID，必须与邮箱和验证码一起提交。
  const [challengeId, setChallengeId] = useState('');
  // 非空时显示操作进度并禁用重复提交。
  const [busy, setBusy] = useState('');
  // 只显示当前操作错误，切换模式或重试前清除。
  const [error, setError] = useState('');
  // 保存验证码已发送、密码已重置等成功提示。
  const [message, setMessage] = useState('');
  // 只有邮箱证明通过后才显示找回的用户名。
  const [found, setFound] = useState('');
  // 控制验证码按钮六十秒倒计时，实际频率仍由服务器限制。
  const [countdown, setCountdown] = useState(0);
  // 邮箱渠道是否可用只依据服务器状态。
  const ready = delivery.email;
  // 找回用户名和重置密码共用邮箱验证流程。
  const recovery = mode === 'reset-password' || mode === 'recover-username';
  // 找回始终要求验证码，注册只在明确允许的开发模式下可跳过。
  const needsCode = recovery || (mode === 'register' && (ready || !allowUnverified));
  useEffect(() => {
    // 倒计时结束后不再创建定时器。
    if (countdown <= 0) return;
    // 每秒减少一次剩余等待时间。
    const timer = setTimeout(() => setCountdown((value) => value - 1), 1000);
    // 倒计时变化或组件卸载时移除旧定时器。
    return () => clearTimeout(timer);
  }, [countdown]);
  // 切换操作时清空密码和验证状态，防止不同用途混用。
  function changeMode(next: Mode) {
    // 更新当前表单模式。
    setMode(next);
    // 清除旧操作中输入的密码。
    setPassword('');
    // 清除确认密码，避免与新模式的密码混淆。
    setConfirm('');
    // 清除上一用途的验证码输入。
    setCode('');
    // 旧挑战不能用于新操作，必须重新申请验证码。
    setChallengeId('');
    // 开始新操作前清除旧错误。
    setError('');
    // 清除之前操作的成功提示。
    setMessage('');
    // 切换后不继续展示上次找回的用户名。
    setFound('');
    // 新模式重新隐藏密码。
    setVisible(false);
  }
  // 按当前邮箱和用途申请验证码，前端不会生成验证码。
  async function sendCode() {
    // 发送期间禁用按钮，避免连续点击。
    setBusy('正在发送验证码');
    // 开始新操作前清除旧错误。
    setError('');
    // 清除之前操作的成功提示。
    setMessage('');
    try {
      // 只提交邮箱及用途，验证码内容由服务器生成并发送。
      const result = await auth('code', {
        contact,
        purpose: mode === 'register' ? 'register' : 'recover',
      });
      // 保存本次挑战 ID，后续提交必须携带它。
      setChallengeId(result.challengeId);
      // 发送成功后开始本地重发倒计时。
      setCountdown(60);
      // 使用服务器统一提示，不根据前端猜测邮箱是否注册。
      setMessage(result.message);
    } catch (reason) {
      // 发信失败保留当前输入并显示可重试提示。
      setError(reason instanceof Error ? reason.message : '发送失败，请重试');
    } finally {
      // 无论成功失败都结束等待，恢复表单可操作状态。
      setBusy('');
    }
  }
  // 处理登录、注册和找回提交，接口权限校验仍由服务器完成。
  async function submit(event: React.FormEvent) {
    // 阻止浏览器整页提交，保持当前表单和错误状态。
    event.preventDefault();
    // 开始新操作前清除旧错误。
    setError('');
    // 清除之前操作的成功提示。
    setMessage('');
    // 设置新密码时两次输入必须完全一致，不能自动裁剪。
    if ((mode === 'register' || mode === 'reset-password') && password !== confirm) {
      // 输入不一致时直接提示，不发起请求。
      setError('两次输入的密码不一致');
      return;
    }
    // 需要邮箱验证时必须先取得服务器挑战记录。
    if (needsCode && !challengeId) {
      // 缺少挑战 ID 时引导先发送验证码。
      setError('请先获取验证码');
      return;
    }
    // 根据当前操作显示进度并阻止重复提交。
    setBusy(mode === 'login' ? '正在登录' : '正在提交');
    try {
      // 登录只发送标识和密码，其他操作按需带邮箱和验证码。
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
      // 登录或注册成功后由父组件重新读取真实会话。
      if (mode === 'login' || mode === 'register') await onAuthenticated();
      else if (mode === 'recover-username') {
        // 找回用户名成功才显示服务器验证后的账号名。
        setFound(result.username);
        // 使用服务器统一提示，不根据前端猜测邮箱是否注册。
        setMessage(result.message);
      } else {
        // 密码重置完成后回到登录，不自动沿用旧会话。
        changeMode('login');
        // 提示用户使用新密码完成登录。
        setMessage('密码已重置，请使用新密码登录。');
        // 预填刚验证的邮箱，减少重新输入。
        setIdentifier(contact);
      }
    } catch (reason) {
      // 请求失败保留输入，让用户按提示修正或重试。
      setError(reason instanceof Error ? reason.message : '操作失败，请稍后重试');
    } finally {
      // 无论成功失败都结束等待，恢复表单可操作状态。
      setBusy('');
    }
  }
  return (
    <main className="login-page">
      <div className="login-shell">
        {/* 左侧只介绍产品用途，账号操作统一在右侧表单完成。 */}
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
        {/* 浏览器先检查必填项和长度，服务器仍执行独立校验。 */}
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
                placeholder="输入用户名/邮箱"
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
                    // 旧挑战不能用于新操作，必须重新申请验证码。
                    setChallengeId('');
                    // 清除上一用途的验证码输入。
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
          {/* 找回用户名不需要密码，其他模式按当前操作显示密码字段。 */}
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
          {/* 设置新密码时要求再次输入，两次内容逐字符一致才允许提交。 */}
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
          {/* 错误信息只显示服务器允许公开的业务提示。 */}
          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}
          {/* 发送验证码和重置成功等消息单独展示，不代表已经登录。 */}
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
                // 密码重置完成后回到登录，不自动沿用旧会话。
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
