'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  LoaderCircle,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
} from 'lucide-react';
import type { Workspace } from '@/lib/types';
import type { VerificationReport, VerificationVerdict } from './v2-types';

type Props = {
  workspace: Workspace;
};

const verdictMeta: Record<
  VerificationVerdict,
  {
    title: string;
    badge: string;
    tone: 'is-official' | 'is-unverified' | 'is-risk' | 'is-incomplete';
  }
> = {
  official: {
    title: '可核实到官方来源',
    badge: '官方来源',
    tone: 'is-official',
  },
  unverified: {
    title: '未找到官方来源',
    badge: '未查到官网',
    tone: 'is-unverified',
  },
  risk: {
    title: '存在风险特征',
    badge: '风险提示',
    tone: 'is-risk',
  },
  incomplete: {
    title: '未完成核验',
    badge: '核验未完成',
    tone: 'is-incomplete',
  },
};

function formatTime(iso: string) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isScreenshotOnly(report: VerificationReport) {
  return (
    report.verdict === 'unverified' &&
    (report.sourceType === 'image' ||
      report.evidence.some((item) => item.code === 'screenshot_only'))
  );
}

export default function VerificationBanner({ workspace }: Props) {
  const [reports, setReports] = useState<VerificationReport[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>(workspace.documents[0]?.id || '');
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState('');
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    setSelectedDocId((prev) =>
      workspace.documents.some((doc) => doc.id === prev) ? prev : workspace.documents[0]?.id || '',
    );
  }, [workspace.documents]);

  const loadReports = useCallback(
    async (signal?: AbortSignal) => {
      if (!workspace.documents.length) {
        setReports([]);
        setLoading(false);
        setError('');
        setUnavailable(false);
        return;
      }
      setLoading(true);
      setError('');
      setUnavailable(false);
      try {
        const res = await fetch(`/api/workspaces/${workspace.id}/verification`, { signal });
        if (res.status === 401) {
          window.dispatchEvent(new Event('zhiqi-session-expired'));
          return;
        }
        if (res.status === 404 || res.status === 501) {
          setReports([]);
          setUnavailable(true);
          return;
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '读取来源核验失败');
        setReports(Array.isArray(data.reports) ? data.reports : []);
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : '读取来源核验失败');
      } finally {
        setLoading(false);
      }
    },
    [workspace.id, workspace.documents.length],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadReports(controller.signal);
    return () => controller.abort();
  }, [loadReports]);

  const activeDoc =
    workspace.documents.find((doc) => doc.id === selectedDocId) || workspace.documents[0];

  const activeReport = useMemo(() => {
    if (!activeDoc) return undefined;
    const matched = reports.filter((item) => item.documentId === activeDoc.id);
    if (!matched.length) return undefined;
    return matched.sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
  }, [reports, activeDoc]);

  async function runVerification() {
    if (!activeDoc || running) return;
    setRunning(true);
    setError('');
    setUnavailable(false);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/verification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ documentId: activeDoc.id }),
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      if (res.status === 404 || res.status === 501) {
        setUnavailable(true);
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '来源核验失败，请稍后重试');
      if (data.report) {
        const nextReport = data.report as VerificationReport;
        setReports((prev) => [nextReport, ...prev.filter((item) => item.id !== nextReport.id)]);
        setExpanded(true);
      } else {
        await loadReports();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '来源核验失败，请稍后重试');
    } finally {
      setRunning(false);
    }
  }

  if (!workspace.documents.length) return null;

  const meta = activeReport ? verdictMeta[activeReport.verdict] : undefined;
  const screenshotOnly = activeReport ? isScreenshotOnly(activeReport) : false;

  const renderIcon = () => {
    if (running || loading) return <LoaderCircle size={18} className="spin" />;
    if (!activeReport) return <ShieldQuestion size={18} />;
    if (activeReport.verdict === 'official') return <ShieldCheck size={18} />;
    if (activeReport.verdict === 'risk') return <ShieldAlert size={18} />;
    if (activeReport.verdict === 'unverified') return <AlertTriangle size={18} />;
    return <HelpCircle size={18} />;
  };

  return (
    <section className={`veracity-banner ${meta ? meta.tone : ''}`} aria-label="通知来源核验">
      <div className="veracity-main">
        <span className="veracity-icon" aria-hidden="true">
          {renderIcon()}
        </span>
        <div className="veracity-content">
          <div className="veracity-head">
            <div className="veracity-title-row">
              <strong>
                {loading
                  ? '正在读取来源核验状态…'
                  : activeReport
                    ? screenshotOnly
                      ? '来源未知（纯截图通知）'
                      : meta?.title
                    : '通知来源尚未核验'}
              </strong>
              {activeReport && meta && (
                <span className={`veracity-badge ${meta.tone}`}>
                  {screenshotOnly ? '来源未知' : meta.badge}
                </span>
              )}
              {activeReport?.checkedAt && (
                <span className="veracity-time">核验于 {formatTime(activeReport.checkedAt)}</span>
              )}
            </div>
            <div className="veracity-actions">
              {workspace.documents.length > 1 && (
                <select
                  className="veracity-doc-select"
                  aria-label="选择要核验的通知文档"
                  value={activeDoc?.id || ''}
                  onChange={(e) => {
                    setSelectedDocId(e.target.value);
                    setExpanded(false);
                  }}
                  disabled={running}
                >
                  {workspace.documents.map((doc) => (
                    <option key={doc.id} value={doc.id}>
                      {doc.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="button secondary small"
                onClick={runVerification}
                disabled={running || loading}
              >
                <RefreshCw size={13} className={running ? 'spin' : ''} />
                {running ? '正在核验…' : activeReport ? '重新核验' : '核验来源'}
              </button>
              {activeReport && (
                <button
                  type="button"
                  className="veracity-toggle"
                  onClick={() => setExpanded((prev) => !prev)}
                  aria-expanded={expanded}
                >
                  {expanded ? '收起依据' : `查看依据 (${activeReport.evidence.length})`}
                  {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
              )}
            </div>
          </div>

          <p className="veracity-summary">
            {unavailable
              ? '来源核验后端接口尚未就绪，待接口上线后点击「核验来源」即可查验官方域名与风险特征。'
              : error
                ? error
                : activeReport
                  ? screenshotOnly
                    ? '当前文档为纯图片/截图来源，系统固定标注「来源未知」，请向主办方官网或学校教务核对原通知。'
                    : activeReport.verdict === 'incomplete'
                      ? '核验过程未完成（如网络受限或无法访问目标站点），系统不会降级为可信，请稍后重试或自行查验官网。'
                      : activeReport.evidence[0]?.detail ||
                        '已完成来源与风险特征检查，可展开查看逐项核验依据。'
                  : '检查域名与主办方匹配度、缴费/个人收款风险、联系方式与截止日期合理性。'}
          </p>

          {error && (
            <div className="veracity-inline-retry">
              <button type="button" className="link-inline" onClick={() => void loadReports()}>
                重试读取
              </button>
            </div>
          )}

          {expanded && activeReport && (
            <div className="veracity-details">
              {activeReport.evidence.length > 0 ? (
                <ul className="veracity-evidence-list">
                  {activeReport.evidence.map((ev, index) => (
                    <li key={`${ev.code}-${index}`} className={`evidence-item sev-${ev.severity}`}>
                      <span className={`evidence-dot sev-${ev.severity}`} />
                      <div className="evidence-body">
                        <div className="evidence-label">
                          <strong>{ev.label}</strong>
                          {ev.sourceUrl && (
                            <a
                              href={ev.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="evidence-link"
                            >
                              查看来源
                              <ArrowUpRight size={12} />
                            </a>
                          )}
                        </div>
                        <p>{ev.detail}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="veracity-empty-detail">暂无详细核验条目。</p>
              )}
              {activeReport.limitations.length > 0 && (
                <div className="veracity-limitations">
                  {activeReport.limitations.map((tip, index) => (
                    <span key={index}>• {tip}</span>
                  ))}
                </div>
              )}
              <p className="veracity-disclaimer">
                提示：来源核验仅作风险辅助提示，不构成最终真伪判决，请始终以主办方官网与学校正式通知为准。
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
