'use client';

// 初始化表单只保存当前输入，不将部署密钥或密码写入浏览器存储。
import { useState } from 'react';
import { BookOpen, LoaderCircle } from 'lucide-react';
import ModelFields from './model-fields';
import { emptyModelForm } from '@/lib/model-options';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_PLACEHOLDER,
} from '@/lib/password-policy';

export default function SetupPanel({ onCompleted }: { onCompleted: () => Promise<void> }) {
  // 部署密钥来自维护者的终端，只在提交时发送给本站。
  const [token, setToken] = useState('');
  // 用户名由部署人员指定，不填充预设账号。
  const [username, setUsername] = useState('');
  // 密码不裁剪空格，长度与服务端共用同一组常量。
  const [password, setPassword] = useState('');
  // 确认密码用于避免首次部署时输错后无法登录。
  const [confirmPassword, setConfirmPassword] = useState('');
  // 创建期间禁用输入和重复提交。
  const [busy, setBusy] = useState(false);
  // 错误只显示服务端公开提示，不展示内部异常或密钥。
  const [error, setError] = useState('');
  // 新部署必须明确提供自己的模型授权，不读取旧站配置或环境文件回填。
  const [model, setModel] = useState(emptyModelForm);
  async function submit(event: React.FormEvent) {
    // 由同源接口完成创建，页面不能自己写入账号或管理员身份。
    event.preventDefault();
    setError('');
    if (password !== confirmPassword) {
      setError('两次输入的密码不一致');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, username, password, confirmPassword, model }),
      });
      const result = await response.json();
      // 其他部署人员已经完成初始化时，重新读取站点状态进入正常登录。
      if (response.status === 409) {
        await onCompleted();
        return;
      }
      if (!response.ok) throw new Error(result.error || '初始化失败，请重试');
      // 创建成功后清空凭据，并读取服务器实际签发的会话。
      setToken('');
      setPassword('');
      setConfirmPassword('');
      setModel(emptyModelForm());
      await onCompleted();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '初始化失败，请重试');
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="login-page setup-page">
      <form className="login-card auth-card setup-card" onSubmit={submit}>
        <span className="brand-icon">
          <BookOpen size={24} />
        </span>
        <h1>初始化知期</h1>
        <p>创建管理员并配置模型服务，暂不需要邮箱。</p>
        <a href="/deploy.html" target="_blank" rel="noreferrer">
          查看完整部署说明 ↗
        </a>
        <label>
          部署密钥
          <input
            type="password"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            autoComplete="off"
            required
            minLength={24}
            maxLength={128}
            disabled={busy}
          />
          <small>在服务器运行 npm run setup:token 获取。</small>
        </label>
        <label>
          用户名
          <input
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            autoComplete="username"
            required
            pattern="[A-Za-z0-9_]{3,40}"
            title="3—40 位字母、数字或下划线"
            disabled={busy}
          />
        </label>
        <label>
          密码
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            placeholder={PASSWORD_PLACEHOLDER}
            disabled={busy}
          />
        </label>
        <label>
          确认密码
          <input
            type="password"
            value={confirmPassword}
            onChange={(event) => setConfirmPassword(event.target.value)}
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            disabled={busy}
          />
        </label>
        <ModelFields value={model} onChange={setModel} disabled={busy} />
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? (
            <>
              <LoaderCircle size={16} className="spin" />
              正在验证服务并创建账号
            </>
          ) : (
            '验证服务并完成初始化'
          )}
        </button>
      </form>
    </main>
  );
}
