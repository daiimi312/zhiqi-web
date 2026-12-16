'use client';

import { useState } from 'react';
import { LoaderCircle, X } from 'lucide-react';
import { profileLabels, profileOptions } from '@/lib/profile-fields';
import type { PersonalProfile } from '@/lib/types';

/**
 * 编辑当前账号的个人条件。空值表示尚未提供，不填入猜测值；更新时间和账号归属由服务器生成。
 */
export default function ProfileDialog({
  profile,
  onSaved,
  onClose,
}: {
  profile: PersonalProfile;
  onSaved: (profile: PersonalProfile) => void;
  onClose: () => void;
}) {
  // 编辑副本独立于父组件资料，未保存输入不会提前影响资格核对。
  const [draft, setDraft] = useState(profile);
  // 保存期间禁用控件，避免重复请求。
  const [busy, setBusy] = useState(false);
  // 保存失败提示保留在当前弹窗。
  const [error, setError] = useState('');
  // 个人资料提交只包含允许编辑的字段。
  async function save(event: React.FormEvent) {
    // 阻止默认页面跳转，由接口响应控制保存结果。
    event.preventDefault();
    // 开始保存并冻结当前表单。
    setBusy(true);
    // 重试前清除上一次错误。
    setError('');
    try {
      // 更新时间由服务器填写，界面不能修改账号归属或其他用户的资料。
      const { updatedAt: _updatedAt, ...body } = draft;
      // 接口不接收账号 ID，服务器从会话确定资料归属。
      const response = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      // 读取服务器保存后的资料和更新时间。
      const data = await response.json();
      // 保存失败不关闭弹窗，保留用户修改。
      if (!response.ok) {
        // 登录失效时通知根组件清除旧账号界面。
        if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
        // 使用明确的业务错误提示，不把失败结果当资料。
        throw new Error(data.error || '保存失败');
      }
      // 用服务器实际保存结果更新父组件，触发资格结果过期检查。
      onSaved(data);
      // 只有保存成功才自动关闭弹窗。
      onClose();
    } catch (reason) {
      // 显示错误并允许继续修改后重试。
      setError(reason instanceof Error ? reason.message : '保存失败，请重试');
    } finally {
      // 请求结束后恢复控件。
      setBusy(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        // 点击遮罩可关闭弹窗，但保存进行中不能中途关闭。
        if (!busy) onClose();
      }}
    >
      <section
        className="modal personal-profile"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id="profile-title">个人条件</h2>
          <button
            className="icon-button"
            aria-label="关闭个人条件"
            disabled={busy}
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>
        {/* 保存只发送个人条件，归属和更新时间由服务器填写。 */}
        <form onSubmit={save}>
          <fieldset className="profile-section" disabled={busy}>
            <legend>基本学籍</legend>
            <div className="profile-fields">
              {/* 学校和专业按实际文字填写，不自动猜测学校类型或专业资格。 */}
              {(['school', 'major'] as const).map((key) => (
                <label key={key}>
                  {profileLabels[key]}
                  <input
                    value={draft[key] || ''}
                    maxLength={100}
                    disabled={busy}
                    onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                  />
                </label>
              ))}
              {/* 学历、学习形式、学籍和年级复用固定选项，空值表示未知。 */}
              {(Object.keys(profileOptions) as (keyof typeof profileOptions)[]).map((key) => (
                <label key={key}>
                  {profileLabels[key]}
                  <select
                    value={draft[key] || ''}
                    disabled={busy}
                    onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                  >
                    <option value="">暂不填写</option>
                    {profileOptions[key].map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className="profile-section" disabled={busy}>
            <legend>参赛配置</legend>
            <div className="profile-fields">
              {/* 人数空输入转为 null，零位指导教师仍是有效已填写值。 */}
              {(['teamSize', 'advisorCount'] as const).map((key) => (
                <label key={key}>
                  {profileLabels[key]}
                  <input
                    type="number"
                    min={key === 'teamSize' ? 1 : 0}
                    max={100}
                    step={1}
                    value={draft[key] ?? ''}
                    disabled={busy}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        [key]: event.target.value === '' ? null : Number(event.target.value),
                      })
                    }
                  />
                </label>
              ))}
              <label>
                队员是否同校
                <select
                  value={draft.sameSchool === null ? '' : String(draft.sameSchool)}
                  disabled={busy}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      sameSchool: event.target.value === '' ? null : event.target.value === 'true',
                    })
                  }
                >
                  <option value="">暂不填写</option>
                  <option value="true">是</option>
                  <option value="false">否</option>
                </select>
              </label>
            </div>
          </fieldset>
          <p className="subtle-note">可留空；未填写的条件不会判为符合。</p>
          {/* 保存失败保留表单，用户可修改后重试。 */}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full" disabled={busy}>
            {busy && <LoaderCircle className="spin" size={16} />}
            {busy ? '正在保存' : '保存条件'}
          </button>
        </form>
      </section>
    </div>
  );
}
