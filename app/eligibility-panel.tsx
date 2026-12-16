'use client';

import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  ClipboardCheck,
  FileText,
  LoaderCircle,
  Pencil,
} from 'lucide-react';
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
  // 先保存事项已有核对结果，随后向服务器检查是否仍然有效。
  const [result, setResult] = useState<EligibilityResult | null>(workspace.eligibility || null);
  // 旧结果在确认输入指纹前先标为过期，避免显示过时的符合结论。
  const [stale, setStale] = useState(Boolean(workspace.eligibility));
  // 核对进行中禁用重复匹配。
  const [busy, setBusy] = useState(false);
  // 显示读取或核对失败提示。
  const [error, setError] = useState('');
  useEffect(() => {
    // 每次事项或资料变化建立独立请求，旧请求可取消。
    const controller = new AbortController();
    // 开始读取或重新核对，向页面显示等待状态。
    setBusy(true);
    // 新请求开始前清除旧错误。
    setError('');
    // 已有旧结果先隐藏，等待服务器确认其是否过期。
    setStale(Boolean(workspace.eligibility));
    void (async () => {
      try {
        // 只请求当前事项资格结果，账号归属由会话决定。
        const response = await fetch(`/api/workspaces/${workspace.id}/eligibility`, {
          signal: controller.signal,
        });
        // 读取服务器返回的核对结果或更新事项。
        const data = await response.json();
        // 读取失败时不继续使用未经确认的旧结论。
        if (!response.ok) throw new Error(data.error || '读取资格结果失败');
        // 已保存个人条件后，通知或条件变化便自动重新匹配；新账号不会凭空补全资料。
        if (
          (!data.result || data.stale) &&
          profile?.updatedAt &&
          workspace.fields.some((field) => field.type === 'eligibility')
        ) {
          // 满足自动核对条件时发起实际比较，并传递同一取消信号。
          const updated = await requestCheck(controller.signal);
          // 旧请求即使稍后返回，取消后也不能更新新事项界面。
          if (!controller.signal.aborted) {
            // 只采用服务器保存后的核对结果。
            setResult(updated.eligibility || null);
            // 本次匹配完成后才允许展示结果。
            setStale(false);
            // 请求结束后恢复匹配按钮。
            setBusy(false);
            // 同步父组件里的事项状态和核对时间。
            onWorkspace(updated);
          }
        } else if (!controller.signal.aborted) {
          // 服务器确认仍有效时采用已保存结果。
          setResult(data.result);
          // 过期标记以服务器指纹检查结果为准。
          setStale(data.stale);
        }
      } catch (reason) {
        if (!controller.signal.aborted)
          setError(reason instanceof Error ? reason.message : '匹配失败，请重试');
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    // 事项切换、资料更新或卸载时取消旧请求。
    return () => controller.abort();
  }, [workspace.id, workspace.updatedAt, profile?.updatedAt]);
  // 核对接口只收空对象，个人条件固定从服务器读取。
  async function requestCheck(signal?: AbortSignal): Promise<Workspace> {
    // 只请求当前事项资格结果，账号归属由会话决定。
    const response = await fetch(`/api/workspaces/${workspace.id}/eligibility`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    // 读取服务器返回的核对结果或更新事项。
    const data = await response.json();
    if (!response.ok) {
      // 会话过期时通知根组件返回登录页。
      if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
      // 失败结果只展示提示，不能当成核对结论。
      throw new Error(data.error || '匹配失败');
    }
    // 成功后返回服务器更新过的完整事项。
    return data;
  }
  // 用户点击重新匹配时走同一服务器核对接口。
  async function check() {
    // 开始读取或重新核对，向页面显示等待状态。
    setBusy(true);
    // 新请求开始前清除旧错误。
    setError('');
    try {
      // 等待本次人工触发的重新核对完成。
      const data = await requestCheck();
      // 以最新保存的结果替换旧显示。
      setResult(data.eligibility || null);
      // 本次匹配完成后才允许展示结果。
      setStale(false);
      // 把核对结果同步到父组件事项列表。
      onWorkspace(data);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '匹配失败，请重试');
    } finally {
      // 请求结束后恢复匹配按钮。
      setBusy(false);
    }
  }
  // 只统计用户实际填写的条件，更新时间和空值不计数。
  const filled = profile
    ? Object.entries(profile).filter(
        ([key, value]) => key !== 'updatedAt' && value !== '' && value !== null,
      ).length
    : 0;
  // 服务端只返回匹配路径；通过条件收起，优先显示用户需要处理的问题。
  const checks = result?.groups[0]?.checks || [];
  // 优先展开不符合、缺失资料和需要人工确认的项。
  const attention = checks.filter((check) => check.status !== 'match');
  // 已经符合的项收起，用户需要时再展开回看。
  const matched = checks.filter((check) => check.status === 'match');
  // 每项同时展示实际值、要求、状态和原文入口。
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
          <FileText size={12} />
          原文 · 第 {item.source.page} 页
          <ArrowUpRight size={12} />
        </button>
      </article>
    );
  }
  return (
    <section className="eligibility-panel" aria-labelledby="eligibility-title">
      {/* 个人条件和重新匹配入口共用当前事项及当前账号资料。 */}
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
      {/* 失败只提示重试，不把旧结论伪装成新核对结果。 */}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {/* 旧结论过期时提醒重新核对，不继续显示为符合。 */}
      {stale && !busy && !error && (
        <p className="eligibility-stale" role="status">
          <AlertCircle size={14} />
          条件或通知已更新，请重新匹配。
        </p>
      )}
      {/* 只有输入指纹仍有效的结果才展示。 */}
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
          {/* 先显示不符合、缺资料和人工确认项，便于用户处理。 */}
          {attention.map(row)}
          {/* 通过项默认收起，但每项原文入口仍然保留。 */}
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
