'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, ClipboardCheck, LoaderCircle, Pencil } from 'lucide-react';
import { eligibilityLabels } from '@/lib/profile-fields';
import type {
  EligibilityCheck,
  EligibilityResult,
  PersonalProfile,
  Source,
  Workspace,
} from '@/lib/types';

/**
 * 展示当前事项的唯一匹配路径。资料或通知变化后先判断旧结果是否过期，再自动重新核对。
 * 请求取消时忽略迟到响应；通过项折叠，待处理项及原文入口保持可见。
 */
export default function EligibilityPanel({
  workspace,
  profile,
  onEdit,
  onWorkspace,
  onSource,
}: {
  workspace: Workspace;
  profile?: PersonalProfile;
  onEdit: () => void;
  onWorkspace: (workspace: Workspace) => void;
  onSource: (source: Source) => void;
}) {
  const [result, setResult] = useState<EligibilityResult | null>(workspace.eligibility || null);
  const [stale, setStale] = useState(Boolean(workspace.eligibility));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    setStale(Boolean(workspace.eligibility));
    void (async () => {
      try {
        const response = await fetch(`/api/workspaces/${workspace.id}/eligibility`, {
          signal: controller.signal,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || '读取资格结果失败');
        // 已保存个人条件后，通知或条件变化便自动重新匹配；新账号不会凭空补全资料。
        if (
          (!data.result || data.stale) &&
          profile?.updatedAt &&
          workspace.fields.some((field) => field.type === 'eligibility')
        ) {
          const updated = await requestCheck(controller.signal);
          if (!controller.signal.aborted) {
            setResult(updated.eligibility || null);
            setStale(false);
            setBusy(false);
            onWorkspace(updated);
          }
        } else if (!controller.signal.aborted) {
          setResult(data.result);
          setStale(data.stale);
        }
      } catch (reason) {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : '匹配失败，请重试');
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, [workspace.id, workspace.updatedAt, profile?.updatedAt]);
  async function requestCheck(signal?: AbortSignal): Promise<Workspace> {
    const response = await fetch(`/api/workspaces/${workspace.id}/eligibility`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
      throw new Error(data.error || '匹配失败');
    }
    return data;
  }
  async function check() {
    setBusy(true);
    setError('');
    try {
      const data = await requestCheck();
      setResult(data.eligibility || null);
      setStale(false);
      onWorkspace(data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '匹配失败，请重试');
    } finally {
      setBusy(false);
    }
  }
  const filled = profile
    ? Object.entries(profile).filter(
        ([key, value]) => key !== 'updatedAt' && value !== '' && value !== null,
      ).length
    : 0;
  // 服务端只返回匹配路径；通过条件收起，优先显示用户需要处理的问题。
  const checks = result?.groups[0]?.checks || [];
  const attention = checks.filter((check) => check.status !== 'match');
  const matched = checks.filter((check) => check.status === 'match');
  function row(item: EligibilityCheck, index: number) {
    return (
      <article className="eligibility-check" key={index}>
        <div>
          <strong>{item.label}</strong>
          <span className={`eligibility-badge ${item.status}`}>
            {eligibilityLabels[item.status]}
          </span>
        </div>
        <p>
          {item.actual} · 要求：{item.expected}
        </p>
        <button className="source-link" onClick={() => onSource(item.source)}>
          原文 · 第 {item.source.page} 页
        </button>
      </article>
    );
  }
  return (
    <section className="eligibility-panel" aria-labelledby="eligibility-title">
      <div className="eligibility-heading">
        <div>
          <h3 id="eligibility-title">
            <ClipboardCheck size={17} />
            资格核对
          </h3>
          <p>{filled ? `已填写 ${filled} 项个人条件` : '填写个人条件，自动匹配通知要求。'}</p>
        </div>
        <div className="eligibility-actions">
          <button className="button secondary small" onClick={onEdit} disabled={!profile || busy}>
            <Pencil size={13} />
            个人条件
          </button>
          <button
            className="button primary small"
            onClick={check}
            disabled={
              busy || !profile || !workspace.fields.some((field) => field.type === 'eligibility')
            }
          >
            {busy ? <LoaderCircle className="spin" size={13} /> : <ClipboardCheck size={13} />}
            {busy ? '正在匹配' : '重新匹配'}
          </button>
        </div>
      </div>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {stale && !busy && !error && (
        <p className="eligibility-stale" role="status">
          <AlertCircle size={14} />
          条件或通知已更新，请重新匹配。
        </p>
      )}
      {result && !stale && (
        <>
          <div className={`eligibility-summary ${result.status}`}>
            <strong>{eligibilityLabels[result.status]}</strong>
            <span>
              {result.selection?.label
                ? `匹配组别：${result.selection.label}`
                : result.mode === 'ai'
                  ? '已按个人条件自动核对'
                  : '原文待人工核对'}
            </span>
          </div>
          {result.warning && <p className="eligibility-stale">{result.warning}</p>}
          {attention.map(row)}
          {matched.length > 0 && (
            <details className="eligibility-matched">
              <summary>已匹配 {matched.length} 项条件</summary>
              {matched.map(row)}
            </details>
          )}
        </>
      )}
    </section>
  );
}
