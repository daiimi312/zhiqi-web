'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  FileArchive,
  FileText,
  LoaderCircle,
  MessageSquare,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import type { Source } from '@/lib/types';
import type {
  P1Workspace,
  PackAnnotation,
  PackDetail,
  PackExportResult,
  PackSummary,
} from './v2-types';

type Props = {
  workspace: P1Workspace;
  teamHasLeader?: boolean;
  onSource: (source: Source) => void;
};

const statusLabel: Record<PackSummary['status'], string> = {
  draft: 'AI 草稿',
  submitted: '已提交教师审核',
  reviewed: '教师已批注',
};

function formatTime(iso: string | null) {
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

export default function PacksPanel({ workspace, teamHasLeader = true, onSource }: Props) {
  const role = workspace.membershipRole ?? 'owner';
  // 个人事项 owner 与队伍共享事项当前队长（leader，含队长转让后新队长）均拥有导出、下载与提交权限；无队长时禁用。
  const isOwner = (role === 'owner' || role === 'leader') && teamHasLeader;

  const [packs, setPacks] = useState<PackSummary[]>([]);
  const [activePackId, setActivePackId] = useState('');
  const [detail, setDetail] = useState<PackDetail | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftSections, setDraftSections] = useState<PackDetail['sections']>([]);
  const [lastExport, setLastExport] = useState<PackExportResult | null>(null);
  const [annotations, setAnnotations] = useState<PackAnnotation[]>([]);
  const [annotationSectionId, setAnnotationSectionId] = useState<string>('');
  const [annotationBody, setAnnotationBody] = useState('');

  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState(false);
  const [confirmChecked, setConfirmChecked] = useState(false);

  const loadList = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError('');
      setUnavailable(false);
      try {
        const res = await fetch(`/api/workspaces/${workspace.id}/packs`, {
          signal,
        });
        if (res.status === 401) {
          window.dispatchEvent(new Event('zhiqi-session-expired'));
          return;
        }
        if (res.status === 404 || res.status === 501) {
          setPacks([]);
          setUnavailable(true);
          return;
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '加载材料包列表失败');
        const list = Array.isArray(data.packs) ? (data.packs as PackSummary[]) : [];
        setPacks(list);
        setActivePackId((prev) => (list.some((p) => p.id === prev) ? prev : list[0]?.id || ''));
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : '加载材料包列表失败');
      } finally {
        setLoading(false);
      }
    },
    [workspace.id],
  );

  const loadDetail = useCallback(
    async (packId: string, signal?: AbortSignal) => {
      if (!packId) {
        setDetail(null);
        setAnnotations([]);
        return;
      }
      setDetailLoading(true);
      setError('');
      try {
        const [packRes, annRes] = await Promise.all([
          fetch(`/api/workspaces/${workspace.id}/packs/${packId}`, { signal }),
          fetch(`/api/workspaces/${workspace.id}/packs/${packId}/annotations`, {
            signal,
          }),
        ]);
        if (packRes.status === 401 || annRes.status === 401) {
          window.dispatchEvent(new Event('zhiqi-session-expired'));
          return;
        }
        const packData = await packRes.json();
        if (!packRes.ok) throw new Error(packData.error || '读取材料包详情失败');
        const nextDetail = packData.pack as PackDetail;
        setDetail(nextDetail);
        setDraftTitle(nextDetail.title);
        setDraftSections(
          nextDetail.sections.map((s) => ({
            ...s,
            sourceRefs: [...s.sourceRefs],
          })),
        );
        if (annRes.ok) {
          const annData = await annRes.json();
          setAnnotations(Array.isArray(annData.annotations) ? annData.annotations : []);
        }
      } catch (reason) {
        if ((reason as Error)?.name === 'AbortError') return;
        setError(reason instanceof Error ? reason.message : '读取材料包详情失败');
      } finally {
        setDetailLoading(false);
      }
    },
    [workspace.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadList(controller.signal);
    return () => controller.abort();
  }, [loadList]);

  useEffect(() => {
    if (!activePackId) {
      setDetail(null);
      setAnnotations([]);
      return;
    }
    const controller = new AbortController();
    void loadDetail(activePackId, controller.signal);
    return () => controller.abort();
  }, [activePackId, loadDetail]);

  async function createPack() {
    setBusy('正在生成材料包草稿…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/packs`, {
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
      if (!res.ok) throw new Error(data.error || '生成材料包失败');
      const created = data.pack as PackDetail;
      setPacks((prev) => [
        {
          id: created.id,
          title: created.title,
          status: created.status,
          version: created.version,
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
          submittedAt: created.submittedAt,
        },
        ...prev,
      ]);
      setActivePackId(created.id);
      setDetail(created);
      setDraftTitle(created.title);
      setDraftSections(created.sections);
      setLastExport(null);
      setConfirmChecked(false);
      setNotice('已生成材料包 AI 草稿（v1），请逐项核对编辑后再导出或提交审核。');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '生成材料包失败');
    } finally {
      setBusy('');
    }
  }

  async function saveDraft() {
    if (!detail) return;
    setBusy('正在保存草稿新版本…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/packs/${detail.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: draftTitle.trim() || detail.title,
          sections: draftSections,
        }),
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '保存草稿失败');
      const next = data.pack as PackDetail;
      setDetail(next);
      setDraftTitle(next.title);
      setDraftSections(next.sections);
      setLastExport(null);
      setConfirmChecked(false);
      setPacks((prev) =>
        prev.map((p) =>
          p.id === next.id
            ? {
                ...p,
                title: next.title,
                status: next.status,
                version: next.version,
                updatedAt: next.updatedAt,
                submittedAt: next.submittedAt,
              }
            : p,
        ),
      );
      setNotice(`草稿已保存为 v${next.version}（历史版本批注已保留）。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存草稿失败');
    } finally {
      setBusy('');
    }
  }

  async function exportZip() {
    if (!detail || !isOwner) return;
    if (!confirmChecked) {
      setError('请先勾选确认「已人工核对 AI 草稿，不含代签/代盖章」。');
      return;
    }
    setBusy('正在打包导出 ZIP…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/packs/${detail.id}/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '导出材料包失败');
      const exported = data.export as PackExportResult;
      setLastExport(exported);
      await loadDetail(detail.id);
      await loadList();
      setNotice(`材料包 v${exported.version} 已打包生成，可点击下方按钮下载 ZIP 或提交教师审核。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '导出材料包失败');
    } finally {
      setBusy('');
    }
  }

  async function submitForReview() {
    if (!detail || !isOwner) return;
    const versionToSubmit = lastExport?.version ?? detail.version;
    if (!confirmChecked) {
      setError('提交审核前请先勾选确认草稿核对声明。');
      return;
    }
    setBusy('正在提交给教师审核…');
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/packs/${detail.id}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: versionToSubmit, confirmed: true }),
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '提交审核失败，请先导出当前草稿版本');
      await loadDetail(detail.id);
      await loadList();
      setNotice(
        `材料包已提交教师审核（v${data.pack?.version ?? versionToSubmit + 1}），教师批注后将同步显示在下方。`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '提交审核失败');
    } finally {
      setBusy('');
    }
  }

  async function postAnnotation(event: React.FormEvent) {
    event.preventDefault();
    if (!detail || !annotationBody.trim()) return;
    setBusy('正在提交备注…');
    setError('');
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/packs/${detail.id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sectionId: annotationSectionId || null,
          body: annotationBody.trim(),
        }),
      });
      if (res.status === 401) {
        window.dispatchEvent(new Event('zhiqi-session-expired'));
        return;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '发送批注回复失败');
      if (data.annotation) {
        setAnnotations((prev) => [...prev, data.annotation as PackAnnotation]);
      } else {
        await loadDetail(detail.id);
      }
      setAnnotationBody('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '发送批注回复失败');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="panel-body packs-panel">
      <div className="task-toolbar">
        <div>
          <h3>材料包一键生成</h3>
          <p>
            按材料清单自动生成结构化 AI 草稿、汇总表与检查清单；确认后导出 ZIP 并可提交教师批注。
          </p>
        </div>
        <div className="materials-toolbar-actions">
          <button
            type="button"
            className="button secondary small"
            onClick={() => void loadList()}
            disabled={loading || !!busy}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            刷新
          </button>
          <button
            type="button"
            className="button primary small"
            onClick={createPack}
            disabled={loading || !!busy || !workspace.documents.length}
          >
            <Sparkles size={14} />
            生成材料包草稿
          </button>
        </div>
      </div>

      <div className="pack-boundary-bar" role="note">
        <ShieldAlert size={15} />
        <span>
          <strong>AI 草稿声明：</strong>
          材料包产出均为待确认草稿，不代替本人撰写、不生成签名或伪造盖章、不代提交；未主动提交审核前教师不可见。
        </span>
      </div>

      {error && (
        <div role="alert" className="alert error">
          <AlertCircle size={16} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="alert success">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}
      {busy && (
        <div role="status" className="busy-bar">
          <LoaderCircle size={15} className="spin" />
          {busy}
        </div>
      )}

      {loading ? (
        <div className="small-empty" role="status">
          <LoaderCircle size={24} className="spin" />
          <p>正在加载材料包记录…</p>
        </div>
      ) : unavailable ? (
        <div className="small-empty">
          <FileArchive size={30} />
          <p>材料包后端接口联调准备中，接口就绪后点击刷新即可使用。</p>
          <button type="button" className="button secondary small" onClick={() => void loadList()}>
            重新检测接口
          </button>
        </div>
      ) : packs.length === 0 ? (
        <div className="small-empty">
          <FileArchive size={30} />
          <p>
            尚未生成材料包草稿。先在「材料与缺口」生成清单，再点击上方按钮一键生成带原文引用的材料包。
          </p>
          <button
            type="button"
            className="button primary small"
            onClick={createPack}
            disabled={!!busy || !workspace.documents.length}
          >
            <Sparkles size={14} />
            一键生成首份草稿
          </button>
        </div>
      ) : (
        <div className="pack-workspace">
          <div className="pack-selector">
            {packs.map((pack) => (
              <button
                key={pack.id}
                type="button"
                className={`pack-tab-card ${pack.id === activePackId ? 'selected' : ''}`}
                onClick={() => {
                  setActivePackId(pack.id);
                  setLastExport(null);
                  setConfirmChecked(false);
                }}
              >
                <div className="pack-tab-head">
                  <strong>{pack.title}</strong>
                  <span className="version-badge">v{pack.version}</span>
                </div>
                <div className="pack-tab-meta">
                  <span className={`pack-status-pill is-${pack.status}`}>
                    {statusLabel[pack.status]}
                  </span>
                  <span>{formatTime(pack.updatedAt)}</span>
                </div>
              </button>
            ))}
          </div>

          {detailLoading || !detail ? (
            <div className="small-empty compact-empty">
              <LoaderCircle size={20} className="spin" />
              <p>正在打开材料包详情…</p>
            </div>
          ) : (
            <div className="pack-editor">
              <div className="pack-editor-head">
                <div className="pack-title-field">
                  <label>
                    材料包名称（当前 v{detail.version} · {statusLabel[detail.status]}）
                    <input
                      value={draftTitle}
                      onChange={(e) => setDraftTitle(e.target.value)}
                      maxLength={160}
                      disabled={!!busy}
                    />
                  </label>
                </div>
                <button
                  type="button"
                  className="button secondary small"
                  onClick={saveDraft}
                  disabled={!!busy}
                >
                  <Save size={14} />
                  保存为新草稿版本
                </button>
              </div>

              <div className="pack-sections">
                {draftSections.length === 0 ? (
                  <div className="small-empty compact-empty">
                    当前材料包暂无章节，请先在「材料与缺口」生成材料清单后重新生成材料包。
                  </div>
                ) : (
                  draftSections.map((section, idx) => (
                    <article key={section.id} className="pack-section-card">
                      <div className="pack-section-head">
                        <span className="field-bullet">{String(idx + 1).padStart(2, '0')}</span>
                        <input
                          value={section.title}
                          onChange={(e) =>
                            setDraftSections((prev) =>
                              prev.map((s) =>
                                s.id === section.id ? { ...s, title: e.target.value } : s,
                              ),
                            )
                          }
                          maxLength={160}
                          disabled={!!busy}
                          aria-label={`章节 ${idx + 1} 标题`}
                        />
                        <span className="ai-draft-tag">AI 草稿</span>
                      </div>
                      <textarea
                        rows={4}
                        value={section.content}
                        onChange={(e) =>
                          setDraftSections((prev) =>
                            prev.map((s) =>
                              s.id === section.id ? { ...s, content: e.target.value } : s,
                            ),
                          )
                        }
                        maxLength={12000}
                        disabled={!!busy}
                        aria-label={`章节 ${idx + 1} 内容`}
                      />
                      {section.sourceRefs.length > 0 && (
                        <div className="pack-refs">
                          {section.sourceRefs.map((ref, refIdx) => (
                            <button
                              key={`${section.id}-ref-${refIdx}`}
                              type="button"
                              className="source-link"
                              onClick={() => onSource(ref)}
                            >
                              <FileText size={12} />
                              原文 · 第 {ref.page} 页
                              <ArrowUpRight size={12} />
                            </button>
                          ))}
                        </div>
                      )}
                    </article>
                  ))
                )}
              </div>

              <div className="pack-release-box">
                {isOwner ? (
                  <>
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={confirmChecked}
                        onChange={(e) => setConfirmChecked(e.target.checked)}
                        disabled={!!busy}
                      />
                      我已逐项核对以上草稿内容与原文引用，了解系统不代签名、不代盖章、不代提交。
                    </label>
                    <div className="pack-release-actions">
                      <button
                        type="button"
                        className="button primary small"
                        onClick={exportZip}
                        disabled={!!busy || detail.status !== 'draft'}
                      >
                        <FileArchive size={14} />
                        确认并导出 ZIP（版本递增）
                      </button>
                      {lastExport && (
                        <a
                          href={lastExport.downloadUrl}
                          className="button secondary small"
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <Download size={14} />
                          下载 v{lastExport.version} 压缩包
                        </a>
                      )}
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={submitForReview}
                        disabled={!!busy || !lastExport || detail.status !== 'draft'}
                        title={
                          !lastExport
                            ? '请先导出当前草稿版本后再提交教师审核'
                            : '将已导出版本提交给教师批注'
                        }
                      >
                        <Send size={14} />
                        提交当前导出版本给教师审核
                      </button>
                    </div>
                    {detail.status !== 'draft' && (
                      <p className="subtle-note">
                        当前版本 v{detail.version} 已
                        {detail.status === 'reviewed' ? '由教师批注' : '提交审核'}
                        。如需修订，修改上方内容并点击「保存为新草稿版本」后可再次导出并提交。
                      </p>
                    )}
                  </>
                ) : (
                  <p className="subtle-note">
                    {!teamHasLeader
                      ? '当前队伍暂无队长，正式导出 ZIP 与提交教师审核需要先申请队长；普通队员可继续完善草稿内容。'
                      : '当前为队员协作视图：你可编辑完善草稿内容并查看教师批注；正式导出 ZIP 与提交教师审核仅由事项负责人（队长）执行。'}
                  </p>
                )}
              </div>

              <section className="pack-annotations">
                <div className="pack-annotations-head">
                  <h4>
                    <MessageSquare size={15} />
                    审核批注记录（{annotations.length}）
                  </h4>
                  <span>批注绑定版本独立保存，不改动原始附件</span>
                </div>
                {annotations.length === 0 ? (
                  <p className="attachments-empty">
                    暂无批注记录。提交审核后，教师批注会按版本号同步显示在这里。
                  </p>
                ) : (
                  <ul className="annotation-list">
                    {annotations.map((ann) => {
                      const sec = detail.sections.find((s) => s.id === ann.sectionId);
                      return (
                        <li key={ann.id} className={`annotation-item role-${ann.authorRole}`}>
                          <div className="annotation-meta">
                            <span className={`role-badge role-${ann.authorRole}`}>
                              {(ann as PackAnnotation & { authorName?: string }).authorName ||
                                (ann.authorRole === 'teacher' ? '指导教师' : '学生备注')}
                            </span>
                            <span className="version-badge">v{ann.version}</span>
                            {sec && <span className="annotation-sec">章节：{sec.title}</span>}
                            <time>{formatTime(ann.createdAt)}</time>
                          </div>
                          <p>{ann.body}</p>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <form className="annotation-form" onSubmit={postAnnotation}>
                  <select
                    value={annotationSectionId}
                    onChange={(e) => setAnnotationSectionId(e.target.value)}
                    disabled={!!busy}
                    aria-label="选择批注对应章节"
                  >
                    <option value="">整份材料包</option>
                    {detail.sections.map((s) => (
                      <option key={s.id} value={s.id}>
                        章节：{s.title}
                      </option>
                    ))}
                  </select>
                  <input
                    placeholder="添加版本说明或回复教师批注…"
                    value={annotationBody}
                    onChange={(e) => setAnnotationBody(e.target.value)}
                    maxLength={4000}
                    disabled={!!busy}
                  />
                  <button
                    type="submit"
                    className="button secondary small"
                    disabled={!!busy || !annotationBody.trim()}
                  >
                    发送
                  </button>
                </form>
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
