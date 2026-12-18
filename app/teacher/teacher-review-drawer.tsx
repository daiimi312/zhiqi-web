'use client';

import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileArchive,
  LoaderCircle,
  MessageSquare,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { PackAnnotation, PackDetail } from '../v2-types';

export type ReviewDrawerTarget = {
  teamName: string;
  leaderName: string;
  leaderStudentNumber?: string | null;
  noticeTitle?: string;
  workspaceId: string;
  packId: string;
  version: number;
  submittedAt: string | null;
};

type Props = {
  target: ReviewDrawerTarget | null;
  onClose: () => void;
  onAnnotated: () => Promise<void>;
};

function formatTime(iso: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function TeacherReviewDrawer({ target, onClose, onAnnotated }: Props) {
  const [pack, setPack] = useState<PackDetail | null>(null);
  const [annotations, setAnnotations] = useState<PackAnnotation[]>([]);
  const [sectionId, setSectionId] = useState('');
  const [body, setBody] = useState('');
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setPack(null);
    setAnnotations([]);
    setSectionId('');
    setBody('');
    setError('');
    setNotice('');

    void (async () => {
      try {
        const [packRes, annRes] = await Promise.all([
          fetch(
            `/api/workspaces/${encodeURIComponent(target.workspaceId)}/packs/${encodeURIComponent(target.packId)}`,
          ),
          fetch(
            `/api/workspaces/${encodeURIComponent(target.workspaceId)}/packs/${encodeURIComponent(target.packId)}/annotations`,
          ),
        ]);
        const packData = await packRes.json();
        if (!packRes.ok) throw new Error(packData.error || '无法读取该队伍已提交的材料包');
        if (cancelled) return;
        setPack((packData.pack || packData) as PackDetail);
        if (annRes.ok) {
          const annData = await annRes.json();
          setAnnotations(Array.isArray(annData.annotations) ? annData.annotations : []);
        }
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : '加载已提交材料包失败');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [target]);

  if (!target) return null;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!target || !body.trim()) return;
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(target.workspaceId)}/packs/${encodeURIComponent(target.packId)}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sectionId: sectionId || null,
            body: body.trim(),
          }),
        },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '保存批注失败');
      if (data.annotation) {
        setAnnotations((prev) => [...prev, data.annotation as PackAnnotation]);
      }
      setBody('');
      setNotice('批注已绑定当前提交版本并同步给该队伍（未修改队伍原始文件）。');
      await onAnnotated();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '提交批注失败');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="source-drawer teacher-review-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="审核已提交材料包"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-header">
          <div>
            <span className="pill-soft">
              <FileArchive size={12} />
              提交版本 v{target.version} · {formatTime(target.submittedAt)}
            </span>
            <h2>{target.teamName}</h2>
            <p className="subtle-note">
              队长：{target.leaderName}
              {target.leaderStudentNumber ? `（${target.leaderStudentNumber}）` : ''}
              {target.noticeTitle ? ` · ${target.noticeTitle}` : ''}
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭审核抽屉">
            <X size={20} />
          </button>
        </div>

        <div className="teacher-drawer-body">
          <div className="teacher-drawer-privacy">
            <ShieldCheck size={14} />
            <span>
              仅展示队伍主动提交审核的材料包快照，批注绑定版本 v{target.version}
              ，不改动队伍原文件。
            </span>
          </div>

          {error && (
            <div className="alert error" role="alert">
              <AlertCircle size={15} />
              <span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="alert success" role="status">
              <CheckCircle2 size={15} />
              <span>{notice}</span>
            </div>
          )}

          {loading ? (
            <div className="small-empty">
              <LoaderCircle size={20} className="spin" />
              <p>正在加载已提交材料包快照…</p>
            </div>
          ) : (
            <>
              {pack && (
                <div className="teacher-review-sections">
                  <h4>材料包章节内容（{pack.sections?.length || 0} 节）</h4>
                  {(pack.sections || []).map((sec) => (
                    <article key={sec.id} className="teacher-review-sec">
                      <header>
                        <strong>{sec.title}</strong>
                      </header>
                      <p>{sec.content || '（本节暂无正文）'}</p>
                    </article>
                  ))}
                </div>
              )}

              <div className="teacher-review-annotations">
                <h4>
                  <MessageSquare size={15} />
                  批注记录（{annotations.length}）
                </h4>
                {annotations.length === 0 ? (
                  <p className="subtle-note">
                    暂无批注，可在下方针对整份材料包或指定章节发表审核意见。
                  </p>
                ) : (
                  <div className="pack-annotation-list">
                    {annotations.map((ann) => {
                      const secTitle = pack?.sections?.find((s) => s.id === ann.sectionId)?.title;
                      return (
                        <div key={ann.id} className="pack-annotation-item">
                          <div className="pack-annotation-meta">
                            <span className="pill-soft">
                              {(ann as PackAnnotation & { authorName?: string }).authorName ||
                                (ann.authorRole === 'teacher' ? '教师批注' : '队伍回复')}{' '}
                              · v{ann.version}
                            </span>
                            {secTitle && <span className="pill-soft">章节：{secTitle}</span>}
                            <span className="subtle-note">{formatTime(ann.createdAt)}</span>
                          </div>
                          <p>{ann.body}</p>
                        </div>
                      );
                    })}
                  </div>
                )}

                <form className="teacher-annotation-form" onSubmit={handleSubmit}>
                  {pack?.sections?.length ? (
                    <label className="teacher-field">
                      <span>批注对应章节</span>
                      <select
                        value={sectionId}
                        onChange={(e) => setSectionId(e.target.value)}
                        disabled={submitting}
                      >
                        <option value="">整份材料包</option>
                        {pack.sections.map((sec) => (
                          <option key={sec.id} value={sec.id}>
                            {sec.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <label className="teacher-field">
                    <span>新增审核意见</span>
                    <textarea
                      rows={3}
                      placeholder="指出缺漏项、格式规范或需补充说明的章节…"
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      maxLength={2000}
                      disabled={submitting}
                    />
                  </label>
                  <button
                    type="submit"
                    className="button primary"
                    disabled={submitting || !body.trim()}
                  >
                    {submitting ? <LoaderCircle size={14} className="spin" /> : <Send size={14} />}
                    发表批注
                  </button>
                </form>
              </div>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
