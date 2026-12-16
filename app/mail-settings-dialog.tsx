'use client';

// 发信授权仅在本次表单输入中存在，读取已保存配置时只能看到脱敏标记。
import { useEffect, useState } from 'react';
import { LoaderCircle, Mail, X } from 'lucide-react';
import { mailProviderChoices, type MailForm, type MailSettingsView } from '@/lib/mail-options';

const empty: MailForm = {
  provider: 'qq',
  from: '',
  user: '',
  host: '',
  port: '465',
  authType: 'password',
  password: '',
  accessToken: '',
  clientId: '',
  clientSecret: '',
  refreshToken: '',
  tokenUrl: '',
};

// 只把可编辑字段放入提交状态，秘密存在标记不能混入严格校验的请求体。
function formFromView(view: MailSettingsView): MailForm {
  const { provider, from, user, host, port, authType, clientId, tokenUrl } = view;
  return {
    ...empty,
    provider,
    from,
    user,
    host,
    port,
    authType,
    clientId,
    tokenUrl,
  };
}

export default function MailSettingsDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  // 可编辑字段与已保存的脱敏状态分开，避免将状态标记一并提交。
  const [form, setForm] = useState<MailForm>(empty);
  const [saved, setSaved] = useState<MailSettingsView>();
  // 切换连接后立即取消“保留旧授权”的页面提示，最终仍由接口核对。
  const [canKeepSecrets, setCanKeepSecrets] = useState(true);
  // 当前密码只用于这一次修改确认，不保存在站点设置中。
  const [currentPassword, setCurrentPassword] = useState('');
  // 读取未完成时不允许提交默认空表单。
  const [loading, setLoading] = useState(true);
  // 区分连接测试和保存进度，同时禁用所有重复提交。
  const [busy, setBusy] = useState('');
  // 错误与成功提示独立保存，修改字段后清除旧提示。
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    // 关闭弹窗时取消未完成的读取，旧响应不能写入新一轮表单。
    const controller = new AbortController();
    fetch('/api/settings/mail', { signal: controller.signal })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '读取配置失败');
        if (controller.signal.aborted) return;
        setSaved(result);
        setForm(formFromView(result));
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : '读取配置失败');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);
  function update<Key extends keyof MailForm>(key: Key, value: MailForm[Key]) {
    setMessage('');
    setError('');
    // 更换服务或账号时清掉刚输入的授权，不能无意间提交给另一个服务商。
    if (['provider', 'user', 'host', 'port', 'authType'].includes(key)) {
      setCanKeepSecrets(false);
      setForm((previous) => ({
        ...previous,
        password: '',
        accessToken: '',
        clientSecret: '',
        refreshToken: '',
        [key]: value,
      }));
    } else {
      // 授权应用或刷新地址变化后，页面也不再提示可以沿用原有秘密。
      if (key === 'clientId' || key === 'tokenUrl') setCanKeepSecrets(false);
      setForm((previous) => ({ ...previous, [key]: value }));
    }
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // 两个按钮共用必填校验，测试连接不会保存配置。
    const action =
      (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test'
        ? 'test'
        : 'save';
    setBusy(action);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/settings/mail', {
        method: action === 'test' ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...form, currentPassword }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '操作失败');
      setMessage(result.message);
      if (result.saved) {
        // 保存后仅保留脱敏配置，密码和令牌从组件内存中清除。
        setSaved(result.settings);
        setForm(formFromView(result.settings));
        setCanKeepSecrets(true);
        setCurrentPassword('');
        await onSaved();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败');
    } finally {
      setBusy('');
    }
  }
  const disabled = loading || Boolean(busy);
  const secretHint = (exists?: boolean) =>
    exists && canKeepSecrets ? '已保存，留空保持' : '填写授权信息';
  return (
    <div
      className="modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="modal mail-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mail-settings-title"
      >
        <div className="modal-header">
          <div>
            <span className="eyebrow">
              <Mail size={15} />
              邮箱设置
            </span>
            <h2 id="mail-settings-title">发件邮箱</h2>
          </div>
          <button
            className="icon-button"
            aria-label="关闭邮箱设置"
            onClick={onClose}
            disabled={Boolean(busy)}
          >
            <X size={22} />
          </button>
        </div>
        {loading ? (
          <div className="small-empty">
            <LoaderCircle className="spin" />
            正在读取
          </div>
        ) : (
          <form onSubmit={submit}>
            <div className="mail-settings-grid">
              <label>
                邮箱服务
                <select
                  value={form.provider}
                  onChange={(event) => update('provider', event.target.value)}
                  disabled={disabled}
                >
                  {mailProviderChoices.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                发件地址
                <input
                  value={form.from}
                  onChange={(event) => update('from', event.target.value)}
                  type="email"
                  autoComplete="off"
                  required
                  disabled={disabled}
                />
              </label>
              <label>
                发件账号
                <input
                  value={form.user}
                  onChange={(event) => update('user', event.target.value)}
                  autoComplete="off"
                  required
                  disabled={disabled}
                />
              </label>
              <label>
                授权方式
                <select
                  value={form.authType}
                  onChange={(event) =>
                    update('authType', event.target.value as MailForm['authType'])
                  }
                  disabled={disabled}
                >
                  <option value="password">授权码 / 应用专用密码</option>
                  <option value="oauth2">OAuth2 授权</option>
                </select>
              </label>
              {form.provider === 'custom' && (
                <>
                  <label>
                    SMTP 服务器
                    <input
                      value={form.host}
                      onChange={(event) => update('host', event.target.value)}
                      required
                      disabled={disabled}
                    />
                  </label>
                  <label>
                    端口
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={form.port}
                      onChange={(event) => update('port', event.target.value)}
                      required
                      disabled={disabled}
                    />
                  </label>
                </>
              )}
              {form.authType === 'password' ? (
                <label className="mail-settings-wide">
                  SMTP 授权码
                  <input
                    type="password"
                    value={form.password}
                    onChange={(event) => update('password', event.target.value)}
                    autoComplete="new-password"
                    placeholder={secretHint(saved?.hasPassword)}
                    required={!(saved?.hasPassword && canKeepSecrets)}
                    disabled={disabled}
                  />
                </label>
              ) : (
                <>
                  <label>
                    应用 ID
                    <input
                      value={form.clientId}
                      onChange={(event) => update('clientId', event.target.value)}
                      autoComplete="off"
                      disabled={disabled}
                    />
                  </label>
                  <label>
                    令牌刷新地址
                    <input
                      type="url"
                      value={form.tokenUrl}
                      onChange={(event) => update('tokenUrl', event.target.value)}
                      placeholder="https://…"
                      disabled={disabled}
                    />
                  </label>
                  <label>
                    访问令牌
                    <input
                      type="password"
                      value={form.accessToken}
                      onChange={(event) => update('accessToken', event.target.value)}
                      autoComplete="new-password"
                      placeholder={secretHint(saved?.hasAccessToken)}
                      disabled={disabled}
                    />
                  </label>
                  <label>
                    应用密钥
                    <input
                      type="password"
                      value={form.clientSecret}
                      onChange={(event) => update('clientSecret', event.target.value)}
                      autoComplete="new-password"
                      placeholder={secretHint(saved?.hasClientSecret)}
                      disabled={disabled}
                    />
                  </label>
                  <label className="mail-settings-wide">
                    刷新令牌
                    <input
                      type="password"
                      value={form.refreshToken}
                      onChange={(event) => update('refreshToken', event.target.value)}
                      autoComplete="new-password"
                      placeholder={secretHint(saved?.hasRefreshToken)}
                      disabled={disabled}
                    />
                  </label>
                </>
              )}
              <label className="mail-settings-wide">
                当前账号密码
                <input
                  type="password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  autoComplete="current-password"
                  required
                  maxLength={128}
                  disabled={disabled}
                />
              </label>
            </div>
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            {message && (
              <p className="auth-message" role="status">
                {message}
              </p>
            )}
            <div className="mail-settings-actions">
              <button
                type="submit"
                name="action"
                value="test"
                className="button secondary"
                disabled={disabled}
              >
                {busy === 'test' && <LoaderCircle size={15} className="spin" />}
                测试连接
              </button>
              <button
                type="submit"
                name="action"
                value="save"
                className="button primary"
                disabled={disabled}
              >
                {busy === 'save' && <LoaderCircle size={15} className="spin" />}
                保存配置
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
