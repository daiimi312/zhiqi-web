'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import UserAvatar from '../user-avatar';
import {
  formatBeijingDateTime,
  type AdminAvatarQueueStatus,
  type AdminAvatarReviewItem,
  type AdminAvatarsListResponse,
} from '../v2-types';

const labels: Record<AdminAvatarQueueStatus, string> = {
  pending: '待审核',
  approved: '已通过',
  rejected: '已驳回',
};

export default function AvatarReviewPanel({
  revision,
  onUnauthorized,
  onRejected,
}: {
  revision: number;
  onUnauthorized: () => void;
  onRejected: (userId: string) => void;
}) {
  const [filter, setFilter] = useState<AdminAvatarQueueStatus>('pending');
  const [items, setItems] = useState<AdminAvatarReviewItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [selected, setSelected] = useState<AdminAvatarReviewItem | null>(null);
  const [imageError, setImageError] = useState(false);
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const requestNumber = useRef(0);
  const submitting = useRef(false);
  const visible = useRef(true);
  const reasonInput = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(
    async (next?: string) => {
      const request = ++requestNumber.current;
      setLoading(true);
      if (!next) {
        setItems([]);
        setCursor(null);
        setTotal(null);
        setSelected(null);
      }
      const params = new URLSearchParams({ status: filter });
      if (next) params.set('cursor', next);
      try {
        const response = await fetch('/api/admin/avatars?' + params, { cache: 'no-store' });
        const data = (await response.json().catch(() => ({}))) as AdminAvatarsListResponse & {
          error?: string;
        };
        if (request !== requestNumber.current) return;
        if (response.status === 401) return onUnauthorized();
        if (!response.ok) throw new Error(data.error || '读取头像审核队列失败');
        setItems((previous) =>
          next
            ? [
                ...previous,
                ...data.items.filter((item) => !previous.some((row) => row.id === item.id)),
              ]
            : data.items,
        );
        setCursor(data.nextCursor);
        if (!next) setTotal(data.nextCursor ? null : data.items.length);
      } catch (cause) {
        if (request === requestNumber.current)
          setError(cause instanceof Error ? cause.message : '读取头像审核队列失败');
      } finally {
        if (request === requestNumber.current) setLoading(false);
      }
    },
    [filter, onUnauthorized],
  );

  useEffect(() => {
    visible.current = true;
    setError('');
    setNotice('');
    void load();
    return () => {
      visible.current = false;
      requestNumber.current++;
    };
  }, [load, revision]);

  async function reject(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || selected.status !== 'pending' || submitting.current) return;
    const note = reason.trim();
    if (!note) {
      setError('请填写驳回原因');
      reasonInput.current?.focus();
      return;
    }
    const current = selected;
    setSaving(true);
    submitting.current = true;
    setError('');
    setNotice('');
    try {
      const response = await fetch(`/api/admin/avatars/${encodeURIComponent(current.id)}/review`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'reject', reason: note }),
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (response.status === 401) return onUnauthorized();
      if ([404, 409].includes(response.status)) {
        if (visible.current) {
          setError(data.error || '头像已经替换或审核，请从刷新后的队列选择。');
          await load();
        }
        onRejected(current.userId);
        return;
      }
      if (!response.ok) throw new Error(data.error || '头像驳回失败');
      onRejected(current.userId);
      if (visible.current) {
        setNotice('已驳回头像，原因已保存并向用户显示。');
        await load();
      }
    } catch (cause) {
      if (visible.current) setError(cause instanceof Error ? cause.message : '头像驳回失败');
    } finally {
      submitting.current = false;
      if (visible.current) setSaving(false);
    }
  }

  const preview =
    selected?.previewUrl &&
    /^[a-f0-9-]{36}$/.test(selected.id) &&
    selected.previewUrl === `/api/admin/avatars/${selected.id}/content`
      ? selected.previewUrl
      : null;

  return (
    <section className="teacher-section" aria-label="头像审核">
      <div className="avatar-review-controls">
        <label>
          审核状态{' '}
          <select
            value={filter}
            disabled={saving}
            onChange={(event) => setFilter(event.target.value as AdminAvatarQueueStatus)}
          >
            {Object.entries(labels).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button secondary small"
          disabled={loading || saving}
          onClick={() => {
            setError('');
            setNotice('');
            void load();
          }}
        >
          刷新队列
        </button>
        {filter === 'pending' && total !== null && <span>待审核 {total} 项</span>}
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {loading && <p role="status">正在读取头像审核队列…</p>}
      {!loading && !items.length && !error && <p className="subtle-note">当前状态下暂无头像。</p>}
      {items.length > 0 && (
        <ul className="avatar-review-list">
          {items.map((item) => (
            <li key={item.id} className="avatar-review-row">
              <span className="avatar-inline">
                <UserAvatar
                  userId={item.userId}
                  username={item.username}
                  realName={item.realName}
                  status={item.status}
                  size="sm"
                />
                <span>
                  <strong>{item.realName || item.username}</strong>
                  <br />
                  <small>
                    @{item.username} · {labels[item.status]} ·{' '}
                    {formatBeijingDateTime(item.submittedAt)}
                  </small>
                </span>
              </span>
              <button
                type="button"
                className="button secondary small"
                disabled={saving}
                aria-expanded={selected?.id === item.id}
                onClick={() => {
                  setSelected(selected?.id === item.id ? null : item);
                  setReason('');
                  setError('');
                  setImageError(false);
                }}
              >
                {selected?.id === item.id ? '收起审核详情' : '查看审核详情'}
              </button>
              {selected?.id === item.id && (
                <div className="avatar-review-detail">
                  {preview && !imageError ? (
                    <img
                      key={preview}
                      src={preview}
                      alt="审核专用头像预览"
                      referrerPolicy="no-referrer"
                      onError={() => setImageError(true)}
                    />
                  ) : (
                    <p className="subtle-note">
                      {imageError ? '图片无法载入，请刷新队列后重试。' : '当前记录没有可预览图片。'}
                    </p>
                  )}
                  {item.reviewReason && <p>审核备注：{item.reviewReason}</p>}
                  {item.reviewerName && <p>审核人：{item.reviewerName}</p>}
                  {item.status === 'pending' && (
                    <form onSubmit={(event) => void reject(event)}>
                      <label>
                        驳回原因
                        <textarea
                          ref={reasonInput}
                          value={reason}
                          required
                          maxLength={1000}
                          disabled={saving}
                          onChange={(event) => setReason(event.target.value)}
                        />
                      </label>
                      <button className="button secondary small" type="submit" disabled={saving}>
                        {saving ? '正在提交…' : '确认驳回'}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {cursor && (
        <button
          type="button"
          className="button secondary small"
          disabled={loading || saving}
          onClick={() => {
            setError('');
            void load(cursor);
          }}
        >
          加载更多头像
        </button>
      )}
    </section>
  );
}
