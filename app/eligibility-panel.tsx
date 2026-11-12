'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, ClipboardCheck, LoaderCircle, Pencil } from 'lucide-react';
import { eligibilityLabels } from '@/lib/profile-fields';
import type { EligibilityResult, PersonalProfile, Source, Workspace } from '@/lib/types';

export default function EligibilityPanel({ workspace, profile, onEdit, onWorkspace, onSource }: { workspace: Workspace; profile?: PersonalProfile; onEdit: () => void; onWorkspace: (workspace: Workspace) => void; onSource: (source: Source) => void }) {
  const [result, setResult] = useState<EligibilityResult | null>(workspace.eligibility || null);
  const [stale, setStale] = useState(Boolean(workspace.eligibility));
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  useEffect(() => {
    // 更换账号/事项或编辑个人条件时重新查询有效性，丢弃旧请求的迟到响应。
    const controller = new AbortController();
    setStale(Boolean(workspace.eligibility));
    fetch(`/api/workspaces/${workspace.id}/eligibility`, { signal: controller.signal }).then(async response => {
      const data = await response.json(); if (!response.ok) throw new Error(data.error || '读取资格结果失败');
      if (!controller.signal.aborted) { setResult(data.result); setStale(data.stale); }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '读取失败'); });
    return () => controller.abort();
  }, [workspace.id, workspace.updatedAt, profile?.updatedAt]);
  async function check() {
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/workspaces/${workspace.id}/eligibility`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await response.json();
      if (!response.ok) { if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired')); throw new Error(data.error || '核对失败'); }
      setResult(data.eligibility); setStale(false); onWorkspace(data);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '核对失败，请重试'); }
    finally { setBusy(false); }
  }
  const filled = profile ? Object.entries(profile).filter(([key, value]) => key !== 'updatedAt' && value !== '' && value !== null).length : 0;
  return <section className="eligibility-panel" aria-labelledby="eligibility-title"><div className="eligibility-heading"><div><h3 id="eligibility-title"><ClipboardCheck size={17} />资格核对</h3><p>{filled ? `已填写 ${filled} 项个人条件` : '先填写个人条件，再核对通知要求。'}</p></div><div className="eligibility-actions"><button className="button secondary small" onClick={onEdit} disabled={!profile || busy}><Pencil size={13} />个人条件</button><button className="button primary small" onClick={check} disabled={busy || !profile || !workspace.fields.some(field => field.type === 'eligibility')}>{busy ? <LoaderCircle className="spin" size={13} /> : <ClipboardCheck size={13} />}{busy ? '正在核对' : '核对资格'}</button></div></div>
    {error && <p className="error-text" role="alert">{error}</p>}
    {stale && <p className="eligibility-stale" role="status"><AlertCircle size={14} />条件或通知已更新，请重新核对。</p>}
    {result && !stale && <><div className={`eligibility-summary ${result.status}`}><strong>{eligibilityLabels[result.status]}</strong><span>{result.mode === 'ai' ? '按通知条件逐项比较' : '原文待人工核对'}</span></div>{result.warning && <p className="eligibility-stale">{result.warning}</p>}{result.groups.map((group, index) => <div className="eligibility-group" key={index}><h4>{group.label}<span className={`eligibility-badge ${group.status}`}>{eligibilityLabels[group.status]}</span></h4>{group.checks.map((check, i) => <article className="eligibility-check" key={i}><div><strong>{check.label}</strong><span className={`eligibility-badge ${check.status}`}>{eligibilityLabels[check.status]}</span></div><p>{check.field}：{check.actual} · 要求：{check.expected}</p><button className="source-link" onClick={() => onSource(check.source)}>原文 · 第 {check.source.page} 页</button></article>)}</div>)}<p className="subtle-note">核对时间：{new Date(result.checkedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p></>}
  </section>;
}
