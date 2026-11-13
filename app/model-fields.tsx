'use client';

// 初始化与管理员设置共用表单，切换厂商时清空旧 Key，不能误发给新服务。
import { modelProviders, type ModelForm } from '@/lib/model-options';

export default function ModelFields({
  value,
  onChange,
  disabled = false,
  keepKey = false,
}: {
  value: ModelForm;
  onChange: (value: ModelForm) => void;
  disabled?: boolean;
  keepKey?: boolean;
}) {
  const change = (name: keyof ModelForm, input: string) => onChange({ ...value, [name]: input });
  const provider = modelProviders.find((item) => item.id === value.provider);
  return (
    <fieldset className="model-fields" disabled={disabled}>
      <legend>模型服务</legend>
      <label>
        服务商
        <select
          value={value.provider}
          onChange={(event) => {
            const selected = modelProviders.find((item) => item.id === event.target.value)!;
            onChange({
              provider: selected.id,
              baseUrl: selected.baseUrl,
              model: selected.model,
              apiKey: '',
              visionModel: '',
            });
          }}
        >
          {modelProviders.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        接口地址
        <input
          type="url"
          required
          maxLength={2048}
          value={value.baseUrl}
          onChange={(event) => onChange({ ...value, baseUrl: event.target.value, apiKey: '' })}
          placeholder="https://服务商域名/v1"
          autoComplete="off"
          spellCheck={false}
        />
        <small>填写基础地址，不含 /chat/completions。地域须与 Key 一致。</small>
      </label>
      <label>
        模型名称
        <input
          required
          maxLength={200}
          value={value.model}
          onChange={(event) => change('model', event.target.value)}
          autoComplete="off"
          spellCheck={false}
          placeholder="填写控制台中已开通的模型 ID"
        />
      </label>
      <label>
        API Key
        <input
          type="password"
          required={!keepKey}
          maxLength={4096}
          value={value.apiKey}
          onChange={(event) => change('apiKey', event.target.value)}
          autoComplete="off"
          placeholder={keepKey ? '留空保留已有 Key' : '填写自己的 API Key'}
        />
        <small>将进行三个小请求，验证 JSON、工具调用和流式输出，会消耗少量额度。</small>
      </label>
      <details>
        <summary>图片识别设置（可选）</summary>
        <label>
          图片模型
          <input
            maxLength={200}
            value={value.visionModel}
            onChange={(event) => change('visionModel', event.target.value)}
            placeholder="同一接口及 Key 可用的视觉模型 ID"
            autoComplete="off"
          />
          <small>留空使用本地文字识别。此选填模型不计入上述对话能力验证。</small>
        </label>
      </details>
      {provider?.docs && (
        <a href={provider.docs} target="_blank" rel="noreferrer">
          查看厂商文档 ↗
        </a>
      )}
    </fieldset>
  );
}
