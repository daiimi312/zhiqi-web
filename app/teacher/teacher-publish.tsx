'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  ExternalLink,
  FileText,
  Globe,
  Layers,
  LoaderCircle,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import type { Workspace } from '@/lib/types';
import type {
  CompetitionSummary,
  P1Workspace,
  TeacherCompetitionNotice,
  TeacherTemplate,
} from '../v2-types';

type Props = {
  competitions: CompetitionSummary[];
  selectedCompetitionId: string;
  onSelectCompetition: (id: string) => void;
  workspaces: P1Workspace[];
  templates: TeacherTemplate[];
  preselectedTemplateId?: string;
  onClearPreselectedTemplate?: () => void;
  onWorkspacesChanged: () => Promise<void>;
  onPublished: (notice: TeacherCompetitionNotice) => Promise<void>;
  onTemplatesChanged: () => Promise<void>;
  onMessage: (msg: string) => void;
  onError: (msg: string) => void;
};

type SourceMode = 'upload' | 'existing';
type ImportMode = 'file' | 'text' | 'url';

const fieldTypeLabel: Record<string, string> = {
  date: '关键时间',
  eligibility: '参赛资格',
  material: '必交材料',
  contact: '联系方式',
  other: '其他要求',
};

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function safeExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export default function TeacherPublishPanel({
  competitions,
  selectedCompetitionId,
  onSelectCompetition,
  workspaces,
  templates,
  preselectedTemplateId = '',
  onClearPreselectedTemplate,
  onWorkspacesChanged,
  onPublished,
  onTemplatesChanged,
  onMessage,
  onError,
}: Props) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewReqSeqRef = useRef(0);
  const selectedWorkspaceIdRef = useRef('');

  const [sourceMode, setSourceMode] = useState<SourceMode>('upload');
  const [importMode, setImportMode] = useState<ImportMode>('file');
  const [sourceName, setSourceName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [importing, setImporting] = useState('');
  const [importError, setImportError] = useState('');
  const [importErrorFromUrl, setImportErrorFromUrl] = useState(false);

  const [previewWorkspace, setPreviewWorkspace] = useState<Workspace | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');

  const [publishTitle, setPublishTitle] = useState('');
  const [publishDueAt, setPublishDueAt] = useState('');
  const [requirePack, setRequirePack] = useState(true);
  const [selectedTemplateId, setSelectedTemplateId] = useState(preselectedTemplateId);
  const [saveAsTemplate, setSaveAsTemplate] = useState(false);
  const [newTemplateName, setNewTemplateName] = useState('');
  const [publishing, setPublishing] = useState(false);
  const [publishedNotice, setPublishedNotice] = useState<{
    title: string;
    competitionId: string;
    workspaceId: string;
  } | null>(null);
  const [templateSaveFailed, setTemplateSaveFailed] = useState(false);
  const [templateError, setTemplateError] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);

  useEffect(() => {
    selectedWorkspaceIdRef.current = selectedWorkspaceId;
  }, [selectedWorkspaceId]);

  useEffect(() => {
    setSelectedTemplateId('');
    setPublishedNotice(null);
    setTemplateSaveFailed(false);
    setTemplateError('');
    onError('');
  }, [selectedCompetitionId, onError]);

  useEffect(() => {
    setSelectedTemplateId((prev) => (prev && templates.some((t) => t.id === prev) ? prev : ''));
  }, [templates]);

  useEffect(() => {
    if (preselectedTemplateId) {
      setSelectedTemplateId(preselectedTemplateId);
      const found = templates.find((t) => t.id === preselectedTemplateId);
      if (found && !publishTitle) setPublishTitle(found.name);
      onClearPreselectedTemplate?.();
    }
  }, [preselectedTemplateId, templates, publishTitle, onClearPreselectedTemplate]);

  useEffect(() => {
    if (sourceMode === 'existing' && !selectedWorkspaceId && workspaces.length > 0) {
      const first = workspaces[0];
      setSelectedWorkspaceId(first.id);
      setPreviewWorkspace(first);
      if (!publishTitle) setPublishTitle(first.title);
    }
  }, [sourceMode, selectedWorkspaceId, workspaces, publishTitle]);

  function switchImportMode(nextMode: ImportMode) {
    if (importing) return;
    setImportMode(nextMode);
    setImportError('');
    setImportErrorFromUrl(false);
  }

  function clearSelectedFile() {
    setFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  async function handleDirectImport(event: React.FormEvent) {
    event.preventDefault();
    setImportError('');
    setImportErrorFromUrl(false);
    onError('');

    if (importMode === 'file' && !file) {
      setImportError('请先选择要导入的通知文件（PDF、PNG、JPEG 或 TXT）。');
      return;
    }
    if (importMode === 'text' && text.trim().length < 10) {
      setImportError('请粘贴完整的比赛通知正文（至少 10 个字）后再解析。');
      return;
    }
    if (importMode === 'url' && !url.trim()) {
      setImportError('请输入公开可访问的比赛通知网页链接。');
      return;
    }

    const currentMode = importMode;
    setImporting(
      currentMode === 'url' ? '正在抓取并解析网页通知…' : '正在解析通知原文并提取时间与材料…',
    );
    let createdId = '';
    try {
      const derivedTitle =
        sourceName.trim() ||
        (currentMode === 'file' ? file?.name.replace(/\.[^.]+$/, '') : '') ||
        (currentMode === 'url' ? '网页比赛通知' : '比赛通知源稿');

      const wsRes = await fetch('/api/workspaces', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: derivedTitle }),
      });
      const wsData = await wsRes.json().catch(() => ({}));
      if (!wsRes.ok) throw new Error(wsData.error || '创建通知源稿失败');
      createdId = String(wsData.id);

      const form = new FormData();
      if (currentMode === 'file' && file) {
        form.set('file', file);
      } else if (currentMode === 'url') {
        form.set('url', url.trim());
      } else {
        form.set('text', text.trim());
        form.set('name', derivedTitle);
      }

      const docRes = await fetch(`/api/workspaces/${encodeURIComponent(createdId)}/documents`, {
        method: 'POST',
        body: form,
      });
      const docData = await docRes.json().catch(() => ({}));
      if (!docRes.ok) {
        try {
          await fetch(`/api/workspaces/${encodeURIComponent(createdId)}`, {
            method: 'DELETE',
          });
        } catch {
          /* 清理失败不影响主错误提示 */
        }
        throw new Error(docData.error || '通知解析失败，请检查文件、正文或网页链接');
      }

      const parsed = docData as Workspace;
      previewReqSeqRef.current++;
      selectedWorkspaceIdRef.current = parsed.id;
      setPreviewWorkspace(parsed);
      setSelectedWorkspaceId(parsed.id);
      setPublishedNotice(null);
      setTemplateSaveFailed(false);
      setTemplateError('');
      setPublishTitle(sourceName.trim() || parsed.title);
      clearSelectedFile();
      setText('');
      setUrl('');
      await onWorkspacesChanged();
      onMessage(
        `通知「${parsed.title}」已解析完成，共提取 ${parsed.fields.length} 条结构化要求，可核对预览后直接发布。`,
      );
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : '导入解析失败，请重试');
      setImportErrorFromUrl(currentMode === 'url');
    } finally {
      setImporting('');
    }
  }

  async function handleReanalyze() {
    if (!previewWorkspace || !previewWorkspace.documents.length) return;
    setImporting('正在重新整理结构化条款…');
    setImportError('');
    setImportErrorFromUrl(false);
    try {
      const docId = previewWorkspace.documents[0].id;
      const res = await fetch(
        `/api/workspaces/${encodeURIComponent(previewWorkspace.id)}/reanalyze/${encodeURIComponent(docId)}`,
        { method: 'POST', body: '{}' },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '重新整理失败');
      setPreviewWorkspace(data as Workspace);
      await onWorkspacesChanged();
      onMessage('已完成重新整理，请核对下方预览内容。');
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : '重新整理失败');
    } finally {
      setImporting('');
    }
  }

  async function handleSelectExisting(wsId: string) {
    const seq = ++previewReqSeqRef.current;
    selectedWorkspaceIdRef.current = wsId;
    setSelectedWorkspaceId(wsId);
    setPublishedNotice(null);
    setTemplateSaveFailed(false);
    setTemplateError('');
    if (!wsId) {
      setPreviewWorkspace(null);
      return;
    }
    const local = workspaces.find((w) => w.id === wsId) || null;
    setPreviewWorkspace(local);
    if (local) setPublishTitle(local.title);
    try {
      const res = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}`);
      if (seq !== previewReqSeqRef.current || selectedWorkspaceIdRef.current !== wsId) {
        return;
      }
      if (res.ok) {
        const full = (await res.json()) as Workspace;
        if (seq !== previewReqSeqRef.current || selectedWorkspaceIdRef.current !== wsId) {
          return;
        }
        setPreviewWorkspace(full);
      }
    } catch {
      /* 使用已有列表缓存 */
    }
  }

  async function saveNoticeTemplateOnly(
    competitionId: string,
    workspaceId: string,
    templateName: string,
  ): Promise<boolean> {
    setSavingTemplate(true);
    setTemplateError('');
    try {
      const tplRes = await fetch('/api/teacher/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          competitionId,
          workspaceId,
          name: templateName,
        }),
      });
      const tplData = await tplRes.json().catch(() => ({}));
      if (!tplRes.ok) {
        throw new Error(
          tplData.error || '另存通知模板失败，可单独重试保存模板（不会重复发布通知）',
        );
      }
      await onTemplatesChanged();
      setSaveAsTemplate(false);
      setNewTemplateName('');
      setTemplateSaveFailed(false);
      setTemplateError('');
      onMessage(`模板「${templateName}」已保存。`);
      return true;
    } catch (reason) {
      setTemplateSaveFailed(true);
      setTemplateError(
        reason instanceof Error ? reason.message : '另存通知模板失败，请重试保存模板。',
      );
      return false;
    } finally {
      setSavingTemplate(false);
    }
  }

  async function handleRetrySaveTemplate() {
    if (!publishedNotice || !publishedNotice.workspaceId) return;
    const tplName = newTemplateName.trim() || publishedNotice.title || '比赛通知模板';
    await saveNoticeTemplateOnly(
      publishedNotice.competitionId,
      publishedNotice.workspaceId,
      tplName,
    );
  }

  async function handlePublish(event: React.FormEvent) {
    event.preventDefault();
    if (previewWorkspace?.documents.some((document) => document.sourceKind === 'meeting-note')) {
      onError('请选择只含官方通知的源稿，会议速记仅用于补充事项要求。');
      return;
    }
    if (!selectedCompetitionId) {
      onError('请先选择目标比赛（或先在「比赛与队伍管理」创建比赛）。');
      return;
    }
    const previewReady = Boolean(
      selectedWorkspaceId &&
      previewWorkspace &&
      previewWorkspace.id === selectedWorkspaceId &&
      previewWorkspace.documents.length > 0,
    );
    const usingTemplateOnly = Boolean(selectedTemplateId && !previewReady);
    if (!usingTemplateOnly && !previewReady) {
      onError('请先在上方导入并解析一份比赛通知原文，或选择下方已有通知模板直接发布。');
      return;
    }

    setPublishing(true);
    onError('');
    setTemplateSaveFailed(false);
    setTemplateError('');
    setPublishedNotice(null);
    try {
      const dueAt = publishDueAt ? new Date(publishDueAt).toISOString() : null;
      const payload: Record<string, unknown> = {
        competitionId: selectedCompetitionId,
        dueAt,
        requirePack,
      };
      if (previewReady) {
        payload.workspaceId = selectedWorkspaceId;
      }
      const chosenTpl = templates.find((t) => t.id === selectedTemplateId);
      const resolvedTitle = publishTitle.trim() || previewWorkspace?.title || chosenTpl?.name || '';
      if (resolvedTitle) {
        payload.title = resolvedTitle;
      }
      if (selectedTemplateId) {
        payload.templateId = selectedTemplateId;
      }

      const endpoint = selectedTemplateId
        ? '/api/teacher/notices/from-template'
        : '/api/teacher/notices';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || '发布通知失败');

      const finalTitle = String(data.notice?.title || resolvedTitle || '比赛通知');
      setPublishedNotice({
        title: finalTitle,
        competitionId: selectedCompetitionId,
        workspaceId: previewReady ? selectedWorkspaceId : '',
      });
      onError('');

      if (saveAsTemplate && previewReady) {
        const tplName = newTemplateName.trim() || finalTitle || '比赛通知模板';
        const saved = await saveNoticeTemplateOnly(
          selectedCompetitionId,
          selectedWorkspaceId,
          tplName,
        );
        if (!saved) {
          onMessage(
            `通知「${finalTitle}」已成功发布到目标比赛（切勿重复发布）；但另存模板失败，可在下方点击「仅重试保存模板」。`,
          );
          await onPublished(data.notice as TeacherCompetitionNotice);
          return;
        }
      }

      onMessage(`通知「${finalTitle}」已发布到目标比赛，参赛队伍队长即可领取共享。`);
      await onPublished(data.notice as TeacherCompetitionNotice);
    } catch (reason) {
      onError(reason instanceof Error ? reason.message : '发布比赛通知失败');
    } finally {
      setPublishing(false);
    }
  }

  const dates = previewWorkspace?.fields.filter((f) => f.type === 'date') || [];
  const materials = previewWorkspace?.fields.filter((f) => f.type === 'material') || [];
  const otherFields =
    previewWorkspace?.fields.filter((f) => f.type !== 'date' && f.type !== 'material') || [];
  const externalUrl = safeExternalUrl(url);

  return (
    <div className="teacher-publish-layout">
      <section className="teacher-card teacher-publish-source">
        <div className="teacher-card-head">
          <div>
            <h3>
              <UploadCloud size={17} />
              第一步：导入并解析比赛通知
            </h3>
            <p className="subtle-note">
              支持直接上传 PDF/图片/文本、粘贴正文或抓取公开网页，解析预览时间与必交材料后再发布。
            </p>
          </div>
          <div className="teacher-seg-tabs" role="tablist" aria-label="通知来源方式">
            <button
              type="button"
              role="tab"
              aria-selected={sourceMode === 'upload'}
              className={sourceMode === 'upload' ? 'active' : ''}
              onClick={() => setSourceMode('upload')}
            >
              直接导入新通知
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sourceMode === 'existing'}
              className={sourceMode === 'existing' ? 'active' : ''}
              onClick={() => setSourceMode('existing')}
            >
              复用已有源稿（{workspaces.length}）
            </button>
          </div>
        </div>

        {sourceMode === 'upload' ? (
          <form className="teacher-import-form" onSubmit={handleDirectImport}>
            <div className="teacher-import-modes" role="group" aria-label="导入格式">
              <button
                type="button"
                className={importMode === 'file' ? 'active' : ''}
                aria-pressed={importMode === 'file'}
                disabled={!!importing}
                onClick={() => switchImportMode('file')}
              >
                <UploadCloud size={14} />
                上传文件
              </button>
              <button
                type="button"
                className={importMode === 'text' ? 'active' : ''}
                aria-pressed={importMode === 'text'}
                disabled={!!importing}
                onClick={() => switchImportMode('text')}
              >
                <FileText size={14} />
                粘贴正文
              </button>
              <button
                type="button"
                className={importMode === 'url' ? 'active' : ''}
                aria-pressed={importMode === 'url'}
                disabled={!!importing}
                onClick={() => switchImportMode('url')}
              >
                <Globe size={14} />
                公开网页链接
              </button>
            </div>

            <div className="teacher-field">
              <label htmlFor="teacher-source-name">通知源稿名称（可选）</label>
              <input
                id="teacher-source-name"
                type="text"
                placeholder="例如：第九届传智杯省赛通知"
                value={sourceName}
                onChange={(e) => setSourceName(e.target.value)}
                maxLength={120}
                disabled={!!importing}
              />
            </div>

            {importMode === 'file' && (
              <div className="teacher-upload-picker">
                <input
                  ref={fileInputRef}
                  type="file"
                  className="teacher-hidden-file-input"
                  accept=".pdf,.png,.jpg,.jpeg,.txt,.md"
                  disabled={!!importing}
                  aria-label="选择比赛通知文件"
                  onChange={(e) => {
                    const picked = e.target.files?.[0] || null;
                    if (picked) {
                      setFile(picked);
                      setImportError('');
                    }
                  }}
                />
                <div
                  className={`drop-zone teacher-drop-zone ${dragActive ? 'is-drag-active' : ''} ${file ? 'has-file' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    if (!importing) fileInputRef.current?.click();
                  }}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && !importing) {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragEnter={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragActive(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragActive(false);
                    if (importing) return;
                    const dropped = e.dataTransfer.files[0];
                    if (dropped) {
                      setFile(dropped);
                      setImportError('');
                    }
                  }}
                >
                  <UploadCloud size={28} />
                  <strong>{file ? file.name : '点击选择，或拖入比赛通知文件'}</strong>
                  <span>
                    {file
                      ? `已选文件 · ${formatFileSize(file.size)} · 点击可重新选择`
                      : '支持 PDF、PNG、JPEG、TXT，单文件最大 20 MB'}
                  </span>
                </div>
                {file && (
                  <div className="teacher-file-chip-bar">
                    <div className="teacher-file-chip-info">
                      <FileText size={15} />
                      <span>{file.name}</span>
                      <small>{formatFileSize(file.size)}</small>
                    </div>
                    <div className="teacher-file-chip-actions">
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={!!importing}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        更换文件
                      </button>
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={!!importing}
                        onClick={clearSelectedFile}
                      >
                        <Trash2 size={13} />
                        移除
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {importMode === 'text' && (
              <div className="teacher-field">
                <label htmlFor="teacher-source-text">通知正文</label>
                <textarea
                  id="teacher-source-text"
                  rows={7}
                  placeholder="粘贴完整的赛事通知正文、时间节点与必交材料清单…"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  disabled={!!importing}
                />
              </div>
            )}

            {importMode === 'url' && (
              <div className="teacher-field">
                <label htmlFor="teacher-source-url">公开通知网页地址</label>
                <input
                  id="teacher-source-url"
                  type="url"
                  inputMode="url"
                  placeholder="https://学校官网或赛事公告页"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  maxLength={4096}
                  disabled={!!importing}
                />
                <small className="subtle-note">
                  仅读取公开网页正文，系统自动校验外网地址安全。若目标页面需登录或动态渲染，可改用粘贴正文或上传
                  PDF/截图。
                </small>
              </div>
            )}

            {importError && (
              <div className="alert error teacher-import-alert" role="alert">
                <div className="teacher-import-alert-main">
                  <AlertCircle size={15} />
                  <span>{importError}</span>
                </div>
                {importErrorFromUrl && (
                  <div className="url-error-guidance">
                    {externalUrl && (
                      <a
                        href={externalUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="button secondary small"
                      >
                        <ExternalLink size={13} />
                        在新窗口打开原网页
                      </a>
                    )}
                    <button
                      type="button"
                      className="button secondary small"
                      onClick={() => switchImportMode('text')}
                    >
                      <FileText size={13} />
                      改用粘贴正文
                    </button>
                    <button
                      type="button"
                      className="button secondary small"
                      onClick={() => switchImportMode('file')}
                    >
                      <UploadCloud size={13} />
                      改用上传文件
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="teacher-import-actions">
              <button
                type="submit"
                className="button primary"
                disabled={
                  !!importing ||
                  (importMode === 'file'
                    ? !file
                    : importMode === 'url'
                      ? !url.trim()
                      : text.trim().length < 10)
                }
              >
                {importing ? <LoaderCircle size={15} className="spin" /> : <Sparkles size={15} />}
                {importing || '立即解析并生成预览'}
              </button>
            </div>
          </form>
        ) : (
          <div className="teacher-existing-picker">
            <label className="teacher-field">
              <span>选择本人已解析的源稿</span>
              <select
                value={selectedWorkspaceId}
                onChange={(e) => void handleSelectExisting(e.target.value)}
                disabled={workspaces.length === 0}
              >
                {workspaces.length === 0 ? (
                  <option value="">暂无已解析源稿，请切换到「直接导入新通知」</option>
                ) : (
                  workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.title}（{ws.documents.length} 份原文 · {ws.fields.length} 条要求）
                    </option>
                  ))
                )}
              </select>
            </label>
          </div>
        )}

        {previewWorkspace && (
          <div className="teacher-preview-box">
            <div className="teacher-preview-head">
              <div>
                <span className="pill-soft">结构化解析预览</span>
                <h4>{previewWorkspace.title}</h4>
              </div>
              <button
                type="button"
                className="button secondary small"
                disabled={!!importing}
                onClick={() => void handleReanalyze()}
              >
                <RefreshCw size={13} />
                重新整理
              </button>
            </div>

            <div className="teacher-preview-stats">
              <span>
                <FileText size={13} />
                原文 {previewWorkspace.documents.length} 份
              </span>
              <span>
                <CalendarClock size={13} />
                关键时间 {dates.length} 项
              </span>
              <span>
                <Layers size={13} />
                必交材料 {materials.length} 项
              </span>
              <span>
                <CheckCircle2 size={13} />
                其他条款 {otherFields.length} 项
              </span>
            </div>

            {previewWorkspace.fields.length === 0 ? (
              <p className="subtle-note">
                当前源稿尚未提取到结构化条款，可点击「重新整理」或直接发布原文。
              </p>
            ) : (
              <div className="teacher-preview-fields">
                {previewWorkspace.fields.slice(0, 8).map((field) => (
                  <div key={field.id} className="teacher-preview-item">
                    <span className={`teacher-field-tag type-${field.type}`}>
                      {fieldTypeLabel[field.type] || '要求'}
                    </span>
                    <div>
                      <strong>{field.label}</strong>
                      <p>{field.value}</p>
                    </div>
                  </div>
                ))}
                {previewWorkspace.fields.length > 8 && (
                  <p className="subtle-note">
                    另有 {previewWorkspace.fields.length - 8}{' '}
                    条已提取要求将在发布后完整下发至参赛队伍。
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="teacher-card teacher-publish-settings">
        <div className="teacher-card-head">
          <div>
            <h3>
              <Send size={17} />
              第二步：配置发布范围与模板
            </h3>
            <p className="subtle-note">发布后，该比赛下的参赛队伍队长可一键领取为队伍共享事项。</p>
          </div>
        </div>

        <form className="teacher-publish-form" onSubmit={handlePublish}>
          <label className="teacher-field">
            <span>发布目标比赛</span>
            <select
              value={selectedCompetitionId}
              onChange={(e) => onSelectCompetition(e.target.value)}
              disabled={publishing || competitions.length === 0}
            >
              {competitions.length === 0 ? (
                <option value="">请先创建比赛</option>
              ) : (
                competitions.map((comp) => (
                  <option key={comp.id} value={comp.id}>
                    {comp.name}（{comp.teamCount} 支队伍）
                  </option>
                ))
              )}
            </select>
          </label>

          <label className="teacher-field">
            <span>通知发布标题</span>
            <input
              placeholder="默认取解析源稿标题"
              value={publishTitle}
              onChange={(e) => setPublishTitle(e.target.value)}
              maxLength={200}
              disabled={publishing}
            />
          </label>

          <label className="teacher-field">
            <span>统一截止时间（可选）</span>
            <input
              type="datetime-local"
              value={publishDueAt}
              onChange={(e) => setPublishDueAt(e.target.value)}
              disabled={publishing}
            />
          </label>

          {templates.length > 0 && (
            <label className="teacher-field">
              <span>套用/同步更新本比赛通知模板（可选）</span>
              <select
                value={selectedTemplateId}
                onChange={(e) => setSelectedTemplateId(e.target.value)}
                disabled={publishing}
              >
                <option value="">不关联已有模板</option>
                {templates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={requirePack}
              onChange={(e) => setRequirePack(e.target.checked)}
              disabled={publishing}
            />
            要求参赛队伍整理并提交材料包审核
          </label>

          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={saveAsTemplate}
              onChange={(e) => setSaveAsTemplate(e.target.checked)}
              disabled={publishing}
            />
            发布时将本次结构化通知另存为本比赛模板
          </label>

          {saveAsTemplate && (
            <label className="teacher-field">
              <span>新模板名称</span>
              <input
                placeholder="例如：国赛初审材料通知模板"
                value={newTemplateName}
                onChange={(e) => setNewTemplateName(e.target.value)}
                maxLength={160}
                disabled={publishing}
              />
            </label>
          )}

          {publishedNotice && (
            <div className="alert success" role="status">
              <CheckCircle2 size={15} />
              <span>通知「{publishedNotice.title}」已发布成功，无需重复发布。</span>
            </div>
          )}

          {templateSaveFailed && templateError && (
            <div className="alert error teacher-import-alert" role="alert">
              <div className="teacher-import-alert-main">
                <AlertCircle size={15} />
                <span>{templateError}</span>
              </div>
              {publishedNotice?.workspaceId && (
                <div className="url-error-guidance">
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={savingTemplate}
                    onClick={() => void handleRetrySaveTemplate()}
                  >
                    {savingTemplate ? (
                      <LoaderCircle size={13} className="spin" />
                    ) : (
                      <RefreshCw size={13} />
                    )}
                    {savingTemplate ? '正在重试保存模板…' : '仅重试保存模板'}
                  </button>
                </div>
              )}
            </div>
          )}

          <button
            type="submit"
            className="button primary teacher-publish-submit"
            disabled={
              publishing ||
              savingTemplate ||
              !!importing ||
              !selectedCompetitionId ||
              (!selectedTemplateId &&
                (!selectedWorkspaceId ||
                  !previewWorkspace ||
                  previewWorkspace.id !== selectedWorkspaceId ||
                  previewWorkspace.documents.length === 0))
            }
          >
            {publishing ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
            {publishing
              ? '正在发布…'
              : selectedTemplateId &&
                  (!selectedWorkspaceId ||
                    !previewWorkspace ||
                    previewWorkspace.id !== selectedWorkspaceId ||
                    previewWorkspace.documents.length === 0)
                ? '按所选模板直接发布'
                : '发布通知到目标比赛'}
          </button>
        </form>
      </section>
    </div>
  );
}
