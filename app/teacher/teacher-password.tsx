'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { LoaderCircle, X } from 'lucide-react';
import {
  EXISTING_PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_PLACEHOLDER,
} from '@/lib/password-policy';

export default function TeacherPassword({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!current || next.length < PASSWORD_MIN_LENGTH || next.length > PASSWORD_MAX_LENGTH) {
      setError('请填写原密码和符合长度要求的新密码。');
      return;
    }
    if (next !== confirm) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: current, password: next, signOut: true }),
      });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || '修改失败，请稍后重试');
      }
      try {
        sessionStorage.setItem('zhiqi-teacher-password-changed', '1');
      } finally {
        window.location.replace('/?role=teacher');
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '修改失败，请稍后重试');
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal teacher-password-dialog"
      aria-labelledby="teacher-password-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="modal-header">
        <h2 id="teacher-password-title">修改密码</h2>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭"
          onClick={onClose}
          disabled={busy}
        >
          <X size={18} />
        </button>
      </div>
      <form className="teacher-workbench-form" onSubmit={(event) => void submit(event)}>
        <label className="teacher-field">
          <span>原密码</span>
          <input
            type="password"
            autoComplete="current-password"
            maxLength={EXISTING_PASSWORD_MAX_LENGTH}
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            disabled={busy}
            required
            autoFocus
          />
        </label>
        <label className="teacher-field">
          <span>新密码</span>
          <input
            type="password"
            autoComplete="new-password"
            placeholder={PASSWORD_PLACEHOLDER}
            minLength={PASSWORD_MIN_LENGTH}
            maxLength={PASSWORD_MAX_LENGTH}
            value={next}
            onChange={(event) => setNext(event.target.value)}
            disabled={busy}
            required
          />
        </label>
        <label className="teacher-field">
          <span>确认新密码</span>
          <input
            type="password"
            autoComplete="new-password"
            maxLength={PASSWORD_MAX_LENGTH}
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            disabled={busy}
            required
          />
        </label>
        {error && (
          <p className="alert error" role="alert">
            {error}
          </p>
        )}
        <div className="teacher-workbench-actions">
          <button type="button" className="button secondary" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" className="button primary" disabled={busy}>
            {busy && <LoaderCircle size={15} className="spin" />}
            {busy ? '正在修改…' : '确认修改'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
