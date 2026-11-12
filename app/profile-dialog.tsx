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
  const [draft, setDraft] = useState(profile);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      // 更新时间由服务器填写，界面不能修改账号归属或其他用户的资料。
      const { updatedAt: _updatedAt, ...body } = draft;
      const response = await fetch('/api/profile', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
        throw new Error(data.error || '保存失败');
      }
      onSaved(data);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      className="modal-backdrop"
      onClick={() => {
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
        <form onSubmit={save}>
          <div className="profile-fields">
            {(['school', 'major'] as const).map((key) => (
              <label key={key}>
                {profileLabels[key]}
                <input
                  value={draft[key]}
                  maxLength={100}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              </label>
            ))}
            {(Object.keys(profileOptions) as (keyof typeof profileOptions)[]).map((key) => (
              <label key={key}>
                {profileLabels[key]}
                <select
                  value={draft[key]}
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
          <p className="subtle-note">可留空；未填写的条件不会判为符合。</p>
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
