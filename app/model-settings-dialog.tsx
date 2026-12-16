'use client';

// 设置页面只接收脱敏状态；API Key 和当前密码只在本次表单内存中存在。
import { useEffect, useState } from 'react';
import { Cpu, X, LoaderCircle } from 'lucide-react';
import ModelFields from './model-fields';
import { emptyModelForm, type ModelForm, type ModelSettingsView } from '@/lib/model-options';

export default function ModelSettingsDialog({ onClose }: { onClose: () => void }) {
  const [form, setForm] = useState<ModelForm>(emptyModelForm);
  const [saved, setSaved] = useState<ModelSettingsView>();
  const [currentPassword, setCurrentPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/settings/model', { signal: controller.signal })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '读取配置失败');
        if (controller.signal.aborted) return;
        setSaved(result);
        const { hasApiKey: _hasApiKey, ...visible } = result as ModelSettingsView;
        setForm({ ...visible, apiKey: '' });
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
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const response = await fetch('/api/settings/model', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: form, currentPassword }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '保存失败');
      setSaved(result.settings);
      setForm((value) => ({ ...value, apiKey: '' }));
      setCurrentPassword('');
      setMessage('已验证并保存');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }
  const keepKey = Boolean(
    saved?.hasApiKey &&
    saved.provider === form.provider &&
    saved.baseUrl.replace(/\/+$/, '') === form.baseUrl.replace(/\/+$/, ''),
  );
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="modal model-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="model-settings-title"
      >
        <div className="modal-header">
          <div>
            <span className="eyebrow">
              <Cpu size={14} />
              模型设置
            </span>
            <h2 id="model-settings-title">模型服务设置</h2>
          </div>
          <button
            className="icon-button"
            aria-label="关闭模型设置"
            disabled={busy}
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>
        {loading ? (
          <div className="small-empty" role="status">
            <LoaderCircle className="spin" />
            正在读取
          </div>
        ) : (
          <form onSubmit={submit}>
            <ModelFields
              value={form}
              onChange={(value) => {
                setForm(value);
                setError('');
                setMessage('');
              }}
              disabled={busy || !saved}
              keepKey={keepKey}
            />
            <label>
              当前账号密码
              <input
                type="password"
                autoComplete="current-password"
                required
                maxLength={128}
                disabled={busy}
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
            </label>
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
            <div className="modal-actions">
              <button className="button primary full" disabled={busy || !saved}>
                {busy ? (
                  <>
                    <LoaderCircle size={16} className="spin" />
                    正在验证并保存
                  </>
                ) : (
                  '验证并保存'
                )}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
