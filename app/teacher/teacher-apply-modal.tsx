'use client';

import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  GraduationCap,
  LoaderCircle,
  Mail,
  Send,
  X,
} from 'lucide-react';
import type {
  OrganizationSchoolOption,
  PublicOrganizationsResponse,
  TeacherApplyResult,
} from '../v2-types';

type Props = {
  title?: string;
  subtitle?: string;
  onClose: () => void;
  onSubmitted: (result: TeacherApplyResult) => Promise<void>;
};

export default function TeacherApplyModal({
  title = '提交教师认证申请',
  subtitle = '请使用学校邮箱（支持常见教育域名，如 .edu / .edu.cn / .edu.hk / .ac.uk / .ac.jp 等，具体以后端校验为准）接收 6 位验证码并填写工号与院系信息；提交后即刻进入待审核可用状态，管理员将在 7 个工作日内完成审核。',
  onClose,
  onSubmitted,
}: Props) {
  const [realName, setRealName] = useState('');
  const [department, setDepartment] = useState('');
  const [schoolId, setSchoolId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [orgs, setOrgs] = useState<OrganizationSchoolOption[]>([]);
  const [orgConfigured, setOrgConfigured] = useState(false);
  const [employeeNo, setEmployeeNo] = useState('');
  const [schoolEmail, setSchoolEmail] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/organizations')
      .then((res) => res.json())
      .then((data: PublicOrganizationsResponse) => {
        if (!active) return;
        setOrgs(Array.isArray(data?.schools) ? data.schools : []);
        setOrgConfigured(Boolean(data?.configured));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const selectedSchool = orgs.find((s) => s.id === schoolId) || null;
  const orgDepartments = selectedSchool?.departments || [];
  const selectedDepartment = orgDepartments.find((d) => d.id === departmentId) || null;

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setTimeout(() => setCountdown((v) => v - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown]);

  async function handleSendCode() {
    const email = schoolEmail.trim();
    if (!email) {
      setError('请先填写学校邮箱地址。');
      return;
    }
    setBusy('正在向学校邮箱发送验证码…');
    setError('');
    setMessage('');
    try {
      const res = await fetch('/api/auth/code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contact: email, purpose: 'teacher-register' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `验证码发送失败（HTTP ${res.status}）`);
      }
      setChallengeId(String(data.challengeId || ''));
      setCountdown(60);
      setMessage(data.message || '6 位验证码已发送至你的学校邮箱，10 分钟内有效。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '发送验证码失败，请重试');
    } finally {
      setBusy('');
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    setMessage('');
    if (!challengeId) {
      setError('请先向学校邮箱获取 6 位验证码。');
      return;
    }
    if (orgConfigured && (!schoolId || !departmentId)) {
      setError('请选择所属学校与系部。');
      return;
    }
    setBusy('正在提交教师认证信息…');
    try {
      const res = await fetch('/api/teacher/apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(orgConfigured ? { 'X-Zhiqi-Identity': '1' } : {}),
        },
        body: JSON.stringify({
          challengeId,
          code: code.trim(),
          contact: schoolEmail.trim(),
          realName: realName.trim(),
          department: orgConfigured ? selectedDepartment?.name || '' : department.trim(),
          employeeNo: employeeNo.trim(),
          ...(orgConfigured ? { schoolId, departmentId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `提交教师认证失败（HTTP ${res.status}）`);
      }
      await onSubmitted(data as TeacherApplyResult);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '提交教师认证失败，请重试');
    } finally {
      setBusy('');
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
        className="modal teacher-apply-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <h2>
              <GraduationCap size={18} style={{ verticalAlign: '-3px', marginRight: 6 }} />
              {title}
            </h2>
            <p className="subtle-note">{subtitle}</p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭认证弹窗"
            disabled={!!busy}
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>

        <form className="teacher-apply-form" onSubmit={handleSubmit}>
          <div className="auth-two-col">
            <label className="teacher-field">
              <span>真实姓名</span>
              <input
                placeholder="例如：林清和"
                value={realName}
                onChange={(e) => setRealName(e.target.value)}
                required
                maxLength={60}
                disabled={!!busy}
              />
            </label>
            <label className="teacher-field">
              <span>工号</span>
              <input
                placeholder="例如：T20240018"
                value={employeeNo}
                onChange={(e) => setEmployeeNo(e.target.value)}
                required
                maxLength={60}
                disabled={!!busy}
              />
            </label>
          </div>

          {orgConfigured ? (
            <div className="auth-two-col">
              <label className="teacher-field">
                <span>所属学校</span>
                <select
                  value={schoolId}
                  onChange={(e) => {
                    setSchoolId(e.target.value);
                    setDepartmentId('');
                  }}
                  required
                  disabled={!!busy}
                >
                  <option value="">请选择学校</option>
                  {orgs.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="teacher-field">
                <span>所属系部</span>
                <select
                  value={departmentId}
                  onChange={(e) => setDepartmentId(e.target.value)}
                  required
                  disabled={!!busy || !schoolId}
                >
                  <option value="">{schoolId ? '请选择系部' : '请先选学校'}</option>
                  {orgDepartments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <label className="teacher-field">
              <span>所属院 / 系</span>
              <input
                placeholder="例如：计算机科学与技术学院"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                required
                maxLength={100}
                disabled={!!busy}
              />
            </label>
          )}

          <label className="teacher-field">
            <span>学校邮箱</span>
            <input
              type="email"
              inputMode="email"
              placeholder="例如：name@university.edu / teacher@school.edu.cn"
              value={schoolEmail}
              onChange={(e) => {
                setSchoolEmail(e.target.value);
                setChallengeId('');
                setCode('');
              }}
              required
              maxLength={254}
              disabled={!!busy}
            />
            <small className="subtle-note">
              <Mail size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />
              请使用学校邮箱（支持常见教育域名，如 .edu / .edu.cn / .edu.hk / .ac.uk / .ac.jp
              等，具体以后端校验为准）。
            </small>
          </label>

          <label className="teacher-field">
            <span>学校邮箱验证码</span>
            <div className="auth-code-row">
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="6 位数字验证码"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                required
                pattern="[0-9]{6}"
                disabled={!!busy}
              />
              <button
                type="button"
                className="button secondary"
                onClick={() => void handleSendCode()}
                disabled={!!busy || !schoolEmail.trim() || countdown > 0}
              >
                {countdown > 0 ? `${countdown} 秒后重发` : '获取验证码'}
              </button>
            </div>
          </label>

          {error && (
            <div role="alert" className="alert error">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}
          {message && (
            <div role="status" className="alert success">
              <CheckCircle2 size={15} />
              <span>{message}</span>
            </div>
          )}

          <div className="teacher-apply-actions">
            <button type="button" className="button secondary" onClick={onClose} disabled={!!busy}>
              取消
            </button>
            <button type="submit" className="button primary" disabled={!!busy}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
              {busy || '提交教师认证'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
