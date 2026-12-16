'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Bell,
  CalendarDays,
  CheckCircle2,
  Download,
  FileCheck2,
  FileText,
  FileWarning,
  LoaderCircle,
  Paperclip,
  RefreshCw,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import type { Source, Workspace } from '@/lib/types';
import type {
  MaterialAttachment,
  MaterialGapReason,
  MaterialItem,
  MaterialStatus,
  MaterialsPayload,
  MaterialsSummary,
} from './v2-types';

type Props = {
  workspace: Workspace;
  isOwner?: boolean;
  onSource: (source: Source) => void;
  onSummaryChange?: (summary: MaterialsSummary | null) => void;
};

type FilterKey = 'all' | 'gap' | MaterialStatus;

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const statusLabel: Record<MaterialStatus, string> = {
  not_started: '未开始',
  preparing: '已准备',
  uploaded: '已上传',
  revisions_needed: '待补正',
};

const statusCss: Record<MaterialStatus, string> = {
  not_started: 'not-started',
  preparing: 'preparing',
  uploaded: 'uploaded',
  revisions_needed: 'revisions-needed',
};

const gapReasonLabel: Record<MaterialGapReason, string> = {
  required_not_ready: '必交项缺失',
  format_mismatch: '格式不符',
  filename_mismatch: '命名不符',
  overdue: '已超期',
  signature_missing: '缺少签字盖章',
  copies_insufficient: '份数不足',
};

function formatDate(iso: string | null) {
  if (!iso) return '截止日期待确认';
  return iso.slice(0, 10).replaceAll('-', '.') + (iso.length > 10 ? ` ${iso.slice(11, 16)}` : '');
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getAttachments(item: MaterialItem): MaterialAttachment[] {
  if (Array.isArray(item.files)) return item.files;
  if (Array.isArray(item.attachments)) return item.attachments;
  return [];
}

export default function MaterialsPanel({
  workspace,
  isOwner = true,
  onSource,
  onSummaryChange,
}: Props) {
  const [items, setItems] = useState<MaterialItem[]>([]);
  const [summary, setSummary] = useState<MaterialsSummary | null>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetRef = useRef<string>('');

  const applyPayload = useCallback(
    (payload: MaterialsPayload) => {
      const nextItems = Array.isArray(payload.items) ? payload.items : [];
      const nextSummary = payload.summary || {
        total: nextItems.length,
        uploaded: nextItems.filter((item) => item.status === 'uploaded').length,
        gapCount: nextItems.filter((item) => item.gapReasons.length > 0).length,
        unreadReminderCount: nextItems.filter((item) => item.reminders?.unread).length,
      };
      setItems(nextItems);
      setSummary(nextSummary);
      onSummaryChange?.(nextSummary);
    },
    [onSummaryChange],
  );

  const loadMaterials = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      setUnavailable(false);
      try {
        const res = await fetch(`/api/workspaces/${workspace.id}/materials`, {
          signal,
        });
        if (res.status === 401) {
          window.dispatchEvent(new Event('zhiqi-session-expired'));
          return;
        }
        if (res.status === 404 || res.status === 501) {
          setItems([]);
          setSummary(null);
          onSummaryChange?.(null);
          setUnavailable(true);
          return;
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '加载材料清单失败');
        applyPayload(data as MaterialsPayload);
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : '加载材料清单失败');
      } finally {
        setLoading(false);
      }
    },
    [workspace.id, applyPayload, onSummaryChange],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadMaterials(controller.signal);
    return () => controller.abort();
  }, [loadMaterials]);

  async function generateMaterials() {
    setGenerating(true);
    setError('');
    setNotice('');
    setUnavailable(false);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/materials`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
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
      if (!res.ok) throw new Error(data.error || '生成材料清单失败');
      applyPayload(data as MaterialsPayload);
      setNotice('已根据当前事项已确认要求补齐材料清单。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '生成材料清单失败');
    } finally {
      setGenerating(false);
    }
  }

  async function updateStatus(materialId: string, status: MaterialStatus) {
    setBusyId(materialId);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/materials/${materialId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '更新材料状态失败');
      if (data.items && data.summary) {
        applyPayload(data as MaterialsPayload);
      } else if (data.item) {
        const updated = data.item as MaterialItem;
        setItems((prev) => {
          const next = prev.map((it) => (it.id === updated.id ? updated : it));
          const nextSummary: MaterialsSummary = data.summary || {
            total: next.length,
            uploaded: next.filter((it) => it.status === 'uploaded').length,
            gapCount: next.filter((it) => it.gapReasons.length > 0).length,
            unreadReminderCount: next.filter((it) => it.reminders?.unread).length,
          };
          setSummary(nextSummary);
          onSummaryChange?.(nextSummary);
          return next;
        });
      } else {
        await loadMaterials();
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '更新材料状态失败');
    } finally {
      setBusyId('');
    }
  }

  function triggerUpload(materialId: string) {
    uploadTargetRef.current = materialId;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  }

  async function handleFileSelected(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    const materialId = uploadTargetRef.current;
    if (!file || !materialId) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(`文件「${file.name}」超过 20 MB 限制，请压缩后再上传。`);
      return;
    }
    setBusyId(materialId);
    setError('');
    setNotice('');
    try {
      const form = new FormData();
      form.set('file', file);
      const res = await fetch(`/api/workspaces/${workspace.id}/materials/${materialId}/files`, {
        method: 'POST',
        body: form,
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '上传材料附件失败');
      if (data.items && data.summary) {
        applyPayload(data as MaterialsPayload);
      } else if (data.item) {
        const updated = data.item as MaterialItem;
        setItems((prev) => {
          const next = prev.map((it) => (it.id === updated.id ? updated : it));
          const nextSummary: MaterialsSummary = data.summary || {
            total: next.length,
            uploaded: next.filter((it) => it.status === 'uploaded').length,
            gapCount: next.filter((it) => it.gapReasons.length > 0).length,
            unreadReminderCount: next.filter((it) => it.reminders?.unread).length,
          };
          setSummary(nextSummary);
          onSummaryChange?.(nextSummary);
          return next;
        });
      } else {
        await loadMaterials();
      }
      setNotice(`已上传附件「${file.name}」，缺口检测已刷新。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '上传材料附件失败');
    } finally {
      setBusyId('');
      uploadTargetRef.current = '';
    }
  }

  async function deleteAttachment(materialId: string, fileId: string, fileName: string) {
    setBusyId(materialId);
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/workspaces/${workspace.id}/materials/${materialId}/files/${fileId}`,
        { method: 'DELETE' },
      );
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '删除附件失败');
      if (data.items && data.summary) {
        applyPayload(data as MaterialsPayload);
      } else if (data.item) {
        const updated = data.item as MaterialItem;
        setItems((prev) => {
          const next = prev.map((it) => (it.id === updated.id ? updated : it));
          const nextSummary: MaterialsSummary = data.summary || {
            total: next.length,
            uploaded: next.filter((it) => it.status === 'uploaded').length,
            gapCount: next.filter((it) => it.gapReasons.length > 0).length,
            unreadReminderCount: next.filter((it) => it.reminders?.unread).length,
          };
          setSummary(nextSummary);
          onSummaryChange?.(nextSummary);
          return next;
        });
      } else {
        await loadMaterials();
      }
      setNotice(`已移除附件「${fileName}」。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '删除附件失败');
    } finally {
      setBusyId('');
    }
  }

  const counts = useMemo(() => {
    return {
      all: items.length,
      gap: items.filter((item) => item.gapReasons.length > 0).length,
      not_started: items.filter((item) => item.status === 'not_started').length,
      preparing: items.filter((item) => item.status === 'preparing').length,
      uploaded: items.filter((item) => item.status === 'uploaded').length,
      revisions_needed: items.filter((item) => item.status === 'revisions_needed').length,
    };
  }, [items]);

  const visibleItems = useMemo(() => {
    if (filter === 'all') return items;
    if (filter === 'gap') return items.filter((item) => item.gapReasons.length > 0);
    return items.filter((item) => item.status === filter);
  }, [items, filter]);

  const progressPercent =
    summary && summary.total > 0 ? Math.round((summary.uploaded / summary.total) * 100) : 0;

  return (
    <div className="panel-body materials-panel">
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.png,.jpg,.jpeg,.txt,.md"
        className="sr-only-input"
        onChange={handleFileSelected}
        aria-label="选择材料附件"
      />

      <div className="task-toolbar">
        <div>
          <h3>材料清单与缺口提醒</h3>
          <p>按要求逐项准备、上传附件核对格式与命名，截止前 T-3 / T-1 自动提示缺口。</p>
        </div>
        <div className="materials-toolbar-actions">
          <button
            type="button"
            className="button secondary small"
            onClick={() => void loadMaterials()}
            disabled={loading || generating}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            刷新
          </button>
          {isOwner && (
            <button
              type="button"
              className="button primary small"
              onClick={generateMaterials}
              disabled={loading || generating || !workspace.documents.length}
            >
              <Sparkles size={14} />
              {generating ? '正在生成…' : '生成/补齐清单'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="alert error">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button type="button" aria-label="重试加载" onClick={() => void loadMaterials()}>
            重试
          </button>
        </div>
      )}

      {notice && (
        <div role="status" className="alert success">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}

      {loading ? (
        <div className="small-empty" role="status">
          <LoaderCircle size={24} className="spin" />
          <p>正在加载材料清单与缺口状态…</p>
        </div>
      ) : unavailable ? (
        <div className="small-empty">
          <FileCheck2 size={30} />
          <p>材料清单后端接口尚未就绪，待后端联调上线后即可自动生成清单、检测缺口并上传附件。</p>
          <button
            type="button"
            className="button secondary small"
            onClick={() => void loadMaterials()}
          >
            重新检测接口
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="small-empty">
          <FileCheck2 size={30} />
          <p>
            {!isOwner
              ? '负责人尚未生成材料清单，请等待队长在「材料与缺口」中生成后再上传对应附件。'
              : workspace.documents.length
                ? '还没有生成材料清单。先在「要求总览」核对材料条款，再点击下方按钮一键补齐。'
                : '请先导入通知文档，再生成结构化材料清单。'}
          </p>
          {isOwner && workspace.documents.length > 0 && (
            <button
              type="button"
              className="button primary small"
              onClick={generateMaterials}
              disabled={generating}
            >
              <Sparkles size={14} />
              从已确认要求生成清单
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="material-progress">
            <div className="material-progress-meta">
              <div className="material-progress-title">
                <strong>
                  已上传 {summary?.uploaded ?? 0} / {summary?.total ?? items.length} 项
                </strong>
                <span className="material-progress-pct">{progressPercent}%</span>
              </div>
              <div className="material-progress-track">
                <i style={{ width: `${progressPercent}%` }} />
              </div>
            </div>
            <div className="material-progress-badges">
              <span
                className={`material-stat-pill ${(summary?.gapCount ?? 0) > 0 ? 'has-gap' : 'is-clean'}`}
              >
                <FileWarning size={13} />
                {(summary?.gapCount ?? 0) > 0 ? `缺口 ${summary?.gapCount} 项` : '暂无缺口'}
              </span>
              {(summary?.unreadReminderCount ?? 0) > 0 && (
                <span className="material-stat-pill is-remind">
                  <Bell size={13} />
                  {summary?.unreadReminderCount} 条提醒
                </span>
              )}
            </div>
          </div>

          <div className="task-filters" role="group" aria-label="按材料状态筛选">
            {(
              [
                { id: 'all', label: `全部 ${counts.all}` },
                { id: 'gap', label: `有缺口 ${counts.gap}` },
                { id: 'not_started', label: `未开始 ${counts.not_started}` },
                { id: 'preparing', label: `已准备 ${counts.preparing}` },
                { id: 'uploaded', label: `已上传 ${counts.uploaded}` },
                {
                  id: 'revisions_needed',
                  label: `待补正 ${counts.revisions_needed}`,
                },
              ] as { id: FilterKey; label: string }[]
            ).map((chip) => (
              <button
                key={chip.id}
                type="button"
                className={`filter-pill ${filter === chip.id ? 'active' : ''}`}
                onClick={() => setFilter(chip.id)}
              >
                {chip.label}
              </button>
            ))}
          </div>

          {visibleItems.length === 0 ? (
            <div className="small-empty compact-empty">当前筛选条件下没有材料项。</div>
          ) : (
            <div className="material-list">
              {visibleItems.map((item) => {
                const attachments = getAttachments(item);
                const hasGap = item.gapReasons.length > 0;
                const isBusy = busyId === item.id;
                const hasFormatOrNameRule =
                  (item.constraints?.formats?.length || 0) > 0 ||
                  !!item.constraints?.filenamePattern;

                return (
                  <article
                    key={item.id}
                    className={`material-card status-${statusCss[item.status]} ${hasGap ? 'has-gap' : ''}`}
                  >
                    <div className="material-card-top">
                      <div className="material-card-heading">
                        <div className="material-title-line">
                          <h4>{item.name}</h4>
                          <span className={`material-chip ${statusCss[item.status]}`}>
                            {statusLabel[item.status]}
                          </span>
                          {item.reminders?.unread && (
                            <span className="material-remind-dot" title="有未读截止前提醒">
                              <Bell size={11} />
                              {item.reminders.stagesSent.length > 0
                                ? `已提醒 (${item.reminders.stagesSent.map((s) => s.toUpperCase()).join('/')})`
                                : '缺口提醒'}
                            </span>
                          )}
                        </div>
                        <p className="material-requirement">{item.requirement}</p>
                      </div>

                      <div className="material-status-control">
                        <label className="sr-only-input" htmlFor={`mat-status-${item.id}`}>
                          修改材料状态
                        </label>
                        <select
                          id={`mat-status-${item.id}`}
                          className="material-status-select"
                          value={item.status}
                          disabled={isBusy}
                          onChange={(e) =>
                            void updateStatus(item.id, e.target.value as MaterialStatus)
                          }
                        >
                          <option value="not_started">未开始</option>
                          <option value="preparing">已准备</option>
                          <option value="uploaded">已上传</option>
                          <option value="revisions_needed">待补正</option>
                        </select>
                      </div>
                    </div>

                    <div className="material-constraints">
                      <span className="constraint-tag">
                        <CalendarDays size={12} />
                        {formatDate(item.dueAt)}
                      </span>
                      {item.constraints?.formats?.length > 0 && (
                        <span className="constraint-tag">
                          格式：
                          {item.constraints.formats.join(' / ').toUpperCase()}
                        </span>
                      )}
                      {item.constraints?.filenamePattern && (
                        <span className="constraint-tag">
                          命名：{item.constraints.filenamePattern}
                        </span>
                      )}
                      {typeof item.constraints?.copies === 'number' && (
                        <span className="constraint-tag">份数：{item.constraints.copies} 份</span>
                      )}
                      {item.constraints?.requiresSignature && (
                        <span className="constraint-tag is-emphasis">需签字 / 盖章</span>
                      )}
                      {item.submissionMethod && (
                        <span className="constraint-tag">提交：{item.submissionMethod}</span>
                      )}
                      {item.source && (
                        <button
                          type="button"
                          className="source-link"
                          onClick={() => onSource(item.source!)}
                        >
                          <FileText size={12} />
                          原文 · 第 {item.source.page} 页
                          <ArrowUpRight size={12} />
                        </button>
                      )}
                    </div>

                    {hasGap && (
                      <div className="material-gaps" role="status">
                        <FileWarning size={14} />
                        <div className="material-gap-tags">
                          {item.gapReasons.map((reason) => (
                            <span key={reason} className="gap-badge">
                              {gapReasonLabel[reason] || reason}
                            </span>
                          ))}
                        </div>
                        <button
                          type="button"
                          className="button danger small material-quick-upload"
                          disabled={isBusy}
                          onClick={() => triggerUpload(item.id)}
                        >
                          <Upload size={13} />
                          一键补传
                        </button>
                      </div>
                    )}

                    <div className="material-attachments">
                      <div className="material-attachments-head">
                        <span className="attachments-label">
                          <Paperclip size={13} />
                          材料附件（{attachments.length}）
                        </span>
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={isBusy}
                          onClick={() => triggerUpload(item.id)}
                        >
                          {isBusy ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <Upload size={13} />
                          )}
                          {attachments.length > 0 ? '补充 / 替换附件' : '上传附件'}
                        </button>
                      </div>

                      {attachments.length === 0 ? (
                        <p className="attachments-empty">
                          {hasFormatOrNameRule
                            ? '尚未上传附件，格式与命名暂不核对（不误报）；可上传 ≤20 MB 文件自动核验。'
                            : '尚未上传附件（单文件最大 20 MB，加密保存；材料状态仍可由你手动维护）。'}
                        </p>
                      ) : (
                        <ul className="attachment-list">
                          {attachments.map((file) => {
                            const href =
                              file.downloadUrl ||
                              `/api/workspaces/${workspace.id}/materials/${item.id}/files/${file.id}`;
                            return (
                              <li key={file.id} className="attachment-row">
                                <div className="attachment-meta">
                                  <FileText size={14} />
                                  <strong title={file.name}>{file.name}</strong>
                                  <span>
                                    {(file.format || file.mime || '').toUpperCase()}
                                    {file.size ? ` · ${formatBytes(file.size)}` : ''}
                                  </span>
                                </div>
                                <div className="attachment-actions">
                                  <a
                                    href={href}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="icon-button"
                                    title="查看/下载附件"
                                    aria-label={`查看附件${file.name}`}
                                  >
                                    <Download size={14} />
                                  </a>
                                  <button
                                    type="button"
                                    className="icon-button danger-icon"
                                    title="删除附件"
                                    aria-label={`删除附件${file.name}`}
                                    disabled={isBusy}
                                    onClick={() =>
                                      void deleteAttachment(item.id, file.id, file.name)
                                    }
                                  >
                                    <Trash2 size={14} />
                                  </button>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          <p className="subtle-note">
            提示：缺口检测与截止前提醒仅为辅助提示，最终材料格式与提交要求请以原通知及主办方平台为准。
          </p>
        </>
      )}
    </div>
  );
}
