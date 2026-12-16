'use client';

// 设置页面只接收脱敏状态；API Key 和当前密码只在本次表单内存中存在。
import { useEffect, useState } from 'react';
import { Cpu, X, LoaderCircle } from 'lucide-react';
import ModelFields from './model-fields';
import {
  asrPresets,
  asrUploadLimits,
  defaultAsrProtocol,
  emptyModelForm,
  type AsrProtocol,
  type ModelForm,
  type ModelSettingsView,
} from '@/lib/model-options';

const protocolLabels = {
  'openai-transcriptions': 'OpenAI 音频转写（multipart）',
  'qwen-chat': 'Qwen3-ASR-Flash（OpenAI 兼容）',
  'dashscope-native': 'Qwen3-ASR-Flash（DashScope 原生）',
} satisfies Record<AsrProtocol, string>;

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
        const {
          hasApiKey: _hasApiKey,
          hasAsrApiKey: _hasAsrApiKey,
          ...visible
        } = result as ModelSettingsView;
        setForm({ ...visible, apiKey: '', asrApiKey: '' });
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
      setForm((value) => ({ ...value, apiKey: '', asrApiKey: '' }));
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
  const protocol = form.asrProtocol ?? defaultAsrProtocol;
  const keepAsrKey = Boolean(
    saved?.hasAsrApiKey &&
    (saved.asrProtocol ?? defaultAsrProtocol) === protocol &&
    (saved.asrBaseUrl ?? '').replace(/\/+$/, '') ===
      (form.asrBaseUrl ?? '').trim().replace(/\/+$/, ''),
  );
  const asrEnabled = Boolean(form.asrBaseUrl?.trim() || form.asrModel?.trim() || form.asrApiKey);
  const preset = asrPresets.find(
    (entry) =>
      entry.baseUrl &&
      entry.protocol === protocol &&
      entry.baseUrl === form.asrBaseUrl &&
      entry.model === form.asrModel,
  );
  function updateAsr(values: Partial<ModelForm>) {
    setForm((previous) => ({ ...previous, ...values }));
    setError('');
    setMessage('');
  }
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
            <fieldset className="model-fields asr-settings" disabled={busy || !saved}>
              <legend>语音转写（ASR）</legend>
              <p className="asr-lead">可选。未配置时只影响录音速记转写，不影响通知整理与问答。</p>
              <label>
                预设
                <select
                  value={preset?.id ?? ''}
                  onChange={(event) => {
                    const entry = asrPresets.find((option) => option.id === event.target.value);
                    if (entry)
                      updateAsr({
                        asrProtocol: entry.protocol,
                        asrBaseUrl: entry.baseUrl,
                        asrModel: entry.model,
                        asrApiKey: '',
                      });
                  }}
                >
                  <option value="">选择服务或手动填写</option>
                  {asrPresets.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </select>
                <small>
                  选择预设会自动带入协议、基础地址和模型，仍需填写该服务对应的 API Key。
                </small>
              </label>
              <label>
                接口协议
                <select
                  value={protocol}
                  onChange={(event) =>
                    updateAsr({ asrProtocol: event.target.value as AsrProtocol, asrApiKey: '' })
                  }
                >
                  {Object.entries(protocolLabels).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                语音转写基础地址
                <input
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://服务商域名/v1"
                  value={form.asrBaseUrl ?? ''}
                  required={asrEnabled}
                  onChange={(event) => updateAsr({ asrBaseUrl: event.target.value, asrApiKey: '' })}
                />
                <small>
                  填到 API 前缀，省略 /audio/transcriptions、/chat/completions 或 /services/…。
                  QwenCloud 请使用控制台提供的地域或工作空间地址。
                </small>
              </label>
              <label>
                语音转写模型
                <input
                  value={form.asrModel ?? ''}
                  maxLength={200}
                  required={asrEnabled}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="qwen3-asr-flash / whisper-1 / FunAudioLLM/SenseVoiceSmall"
                  onChange={(event) => updateAsr({ asrModel: event.target.value })}
                />
              </label>
              <label>
                语音转写 API Key
                <input
                  type="password"
                  autoComplete="new-password"
                  maxLength={4096}
                  required={asrEnabled && !keepAsrKey}
                  placeholder={keepAsrKey ? '已配置，留空保留原值' : '填写当前地址和协议对应的 Key'}
                  value={form.asrApiKey ?? ''}
                  onChange={(event) => updateAsr({ asrApiKey: event.target.value })}
                />
                <small>
                  单份录音上限 {asrUploadLimits[protocol] / 1024 / 1024}{' '}
                  MiB。更换地址或协议需要重新填写 Key。
                </small>
              </label>
              <div className="asr-actions">
                <button
                  type="button"
                  className="button secondary small"
                  disabled={!asrEnabled}
                  onClick={() => updateAsr({ asrBaseUrl: '', asrModel: '', asrApiKey: '' })}
                >
                  清空语音转写设置
                </button>
              </div>
            </fieldset>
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
