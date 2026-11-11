'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowRight, ArrowUpRight, BookOpen, CalendarDays, Check, CheckCheck, CheckCircle2, ChevronRight,
  Circle, Clock3, FileText, FolderOpen, LayoutGrid, LoaderCircle, MessageCircle, Plus, Search, Send, ShieldCheck, Sparkles,
  UploadCloud, X, AlertCircle, Pencil, Trash2, Link2, LogOut, KeyRound } from 'lucide-react';
import type { Field, Source, Status, Task, Workspace } from '@/lib/types';
import AuthPanel from './auth-panel';

type Tab = 'overview' | 'tasks' | 'documents' | 'chat';
const tabs: { id: Tab; name: string }[] = [{ id: 'overview', name: '要求总览' }, { id: 'tasks', name: '行动清单' }, { id: 'documents', name: '通知原文' }, { id: 'chat', name: '问知期' }];
const prettyDate = (date: string) => date ? date.slice(0, 10).replaceAll('-', '.') + (date.length > 10 ? ` ${date.slice(11, 16)}` : '') : '日期待确认';
const today = () => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric', weekday: 'long' }).format(new Date());

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api/${url}`, { ...options, headers: options?.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' } });
  const data = await response.json();
  if (!response.ok) { if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired')); throw new Error(data.error || '请求失败，请稍后再试'); }
  return data;
}

export default function Home() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeId, setActiveId] = useState('');
  const [tab, setTab] = useState<Tab>('overview');
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [upload, setUpload] = useState(false);
  const [uploadMode, setUploadMode] = useState<'file' | 'text' | 'url'>('file');
  const [attach, setAttach] = useState(false);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File>();
  const [source, setSource] = useState<Source>();
  const [sourceView, setSourceView] = useState<'recognized' | 'original'>('recognized');
  const [question, setQuestion] = useState('');
  const [passwordDialog, setPasswordDialog] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [search, setSearch] = useState('');
  const [editTask, setEditTask] = useState<Task>();
  const [editField, setEditField] = useState<Field>();
  const [deleteTarget, setDeleteTarget] = useState<Workspace>();
  const [mobileNav, setMobileNav] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const current = workspaces.find(item => item.id === activeId);
  const totalTasks = workspaces.flatMap(item => item.tasks).filter(task => task.confirmed && task.status !== 'done');
  const pendingDates = current?.fields.filter(field => field.type === 'date') || [];
  const docs = current?.documents || [];
  const sourceDoc = docs.find(doc => doc.id === source?.documentId);
  const progress = current?.tasks.length ? Math.round(current.tasks.filter(task => task.status === 'done').length / current.tasks.length * 100) : 0;
  const conflicts = pendingDates.filter(field => pendingDates.some(other => other.id !== field.id && other.label === field.label && other.date && field.date && other.date !== field.date));

  function update(workspace: Workspace) {
    setWorkspaces(items => [workspace, ...items.filter(item => item.id !== workspace.id)]);
    setActiveId(workspace.id);
  }
  async function run(label: string, fn: () => Promise<void>) {
    setError(''); setNotice(''); setBusy(label);
    try { await fn(); } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败，请重试'); }
    finally { setBusy(''); }
  }
  async function load() {
    const config = await api<Status>('status');
    setStatus(config);
    if (!config.auth) {
      const items = await api<Workspace[]>('workspaces');
      setWorkspaces(items); setActiveId(previous => items.some(item => item.id === previous) ? previous : items[0]?.id || '');
    } else { setWorkspaces([]); setActiveId(''); setSource(undefined); }
  }
  useEffect(() => { run('正在打开工作台', load); }, []); // Initial load only.
  useEffect(() => { const refresh = () => { setSource(undefined); setWorkspaces([]); run('正在刷新登录状态', load); }; window.addEventListener('zhiqi-session-expired', refresh); return () => window.removeEventListener('zhiqi-session-expired', refresh); }, []);
  useEffect(() => { if (tab === 'chat') bottom.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [current?.messages.length, tab]);

  async function demo() {
    await run('正在准备演示资料', async () => { update(await api<Workspace>('workspaces', { method: 'POST', body: JSON.stringify({ demo: true }) })); setTab('overview'); });
  }
  function openUpload(existing = false) { setAttach(existing); setName(''); setFile(undefined); setText(''); setUrl(''); setUploadMode('file'); setUpload(true); }
  async function importNotice(event: React.FormEvent) {
    event.preventDefault();
    await run(uploadMode === 'url' ? '正在读取网页正文，交给 DeepSeek 整理…' : '正在识别通知、提取要求并建立索引…', async () => {
      let id = current?.id;
      let createdId: string | undefined;
      if (!attach || !id) {
        const created = await api<Workspace>('workspaces', { method: 'POST', body: JSON.stringify({ title: name.trim() || (uploadMode === 'file' ? file?.name.replace(/\.[^.]+$/, '') : uploadMode === 'url' ? '网页通知' : '') || '新的校园事项' }) });
        id = created.id; createdId = id;
      }
      try {
        const form = new FormData();
        if (uploadMode === 'url') form.set('url', url.trim());
        else if (uploadMode === 'file' && file) form.set('file', file);
        else { form.set('text', text); form.set('name', name || '粘贴的通知'); }
        update(await api<Workspace>(`workspaces/${id}/documents`, { method: 'POST', body: form }));
      } catch (reason) {
        if (createdId) {
          try { const empty = await api<Workspace>(`workspaces/${createdId}`); if (!empty.documents.length) await api(`workspaces/${createdId}`, { method: 'DELETE' }); } catch { /* Preserve data when cleanup cannot be verified. */ }
        }
        throw reason;
      }
      setUpload(false); setTab('overview'); setNotice('通知已整理，请逐项查看原文并确认。');
    });
  }
  async function generateTasks() {
    if (!current) return;
    await run('正在整理行动清单', async () => { update(await api<Workspace>(`workspaces/${current.id}/tasks`, { method: 'POST', body: '{}' })); setTab('tasks'); });
  }
  async function patchTask(id: string, patch: Partial<Task>) {
    if (!current) return;
    await run('正在保存任务', async () => update(await api<Workspace>(`workspaces/${current.id}/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })));
  }
  async function ask(value?: string) {
    const q = value || question;
    if (!current || !q.trim()) return;
    setTab('chat'); setQuestion('');
    await run(status?.ai ? 'DeepSeek 正在检索资料并整理回答…' : '正在检索通知原文…', async () => update(await api<Workspace>(`workspaces/${current.id}/ask`, { method: 'POST', body: JSON.stringify({ question: q }) })));
  }
  function showSource(value: Source) { setSource(value); setSourceView('recognized'); }
  function sourceButton(value: Source) {
    return <button className="source-link" onClick={() => showSource(value)}><FileText size={12} />原文 · 第 {value.page} 页<ArrowUpRight size={12} /></button>;
  }
  function fieldGroup(type: Field['type'], title: string, icon: React.ReactNode) {
    const fields = current?.fields.filter(field => field.type === type) || [];
    if (!fields.length) return null;
    return <section className="field-group"><div className="section-label">{icon}<h3>{title}</h3><span>{fields.length} 项</span></div>
      {fields.map((field, index) => <article className="field-row" key={field.id}><div className="field-bullet">{String(index + 1).padStart(2, '0')}</div><div className="field-body"><div className="field-title">{field.label}{field.confirmed && <span className="verified"><Check size={11} />已核对</span>}</div><p>{field.value}</p>{sourceButton(field.source)}</div><button className="icon-button edit-control" aria-label={`核对${field.label}`} onClick={() => setEditField({ ...field })}><Pencil size={14} /></button></article>)}
    </section>;
  }

  if (!status) return <main className="login-page"><div className="small-empty"><BookOpen size={32} /><h2>正在打开知期</h2>{error ? <><p className="error-text">{error}</p><button className="button secondary" onClick={() => run('正在连接', load)}>重新连接</button></> : <LoaderCircle size={20} className="spin" />}</div></main>;
  if (status.auth) return <AuthPanel delivery={status.delivery || { email: false, phone: false }} allowUnverified={!!status.unverifiedRegistration} onAuthenticated={load} />;

  return <div className="app-shell">
    {mobileNav && <button className="nav-scrim" aria-label="关闭导航菜单" onClick={() => setMobileNav(false)} />}
    <aside className={`sidebar ${mobileNav ? 'is-open' : ''}`}>
      <a href="/" className="brand"><span className="brand-icon"><BookOpen size={22} /></span><span>知期<small>ZHIQI</small></span></a>
      <div className="workspace-label">个人工作空间 <span>PERSONAL</span></div>
      <nav aria-label="主导航"><button className={tab === 'overview' || tab === 'chat' ? 'nav-item active' : 'nav-item'} onClick={() => { setTab('overview'); setMobileNav(false); }}><LayoutGrid size={17} />我的工作台<span className="nav-dot" /></button>
        <button className={tab === 'tasks' ? 'nav-item active' : 'nav-item'} onClick={() => { setTab('tasks'); setMobileNav(false); }}><CheckCheck size={17} />行动清单<span className="nav-count">{totalTasks.length}</span></button>
        <button className={tab === 'documents' ? 'nav-item active' : 'nav-item'} onClick={() => { setTab('documents'); setMobileNav(false); }}><FolderOpen size={17} />通知资料</button></nav>
      <div className="sidebar-section">最近事项<button aria-label="新建事项" onClick={() => openUpload()}><Plus size={16} /></button></div>
      <div className="recent-list">{workspaces.slice(0, 8).map(item => <div key={item.id} className={`recent-entry ${item.id === activeId ? 'selected' : ''}`}><button className="recent-item" onClick={() => { setActiveId(item.id); setSource(undefined); setTab('overview'); setMobileNav(false); }}><span className="mini-square" /><span>{item.title}</span></button><button className="recent-delete" aria-label={`删除事项${item.title}`} title="删除事项" disabled={!!busy} onClick={() => { setError(''); setDeleteTarget(item); }}><Trash2 size={14} /></button></div>)}{!workspaces.length && <span className="sidebar-muted">你的下一个计划，从这里开始</span>}</div>
      <div className="sidebar-bottom"><div className="sidebar-note"><Sparkles size={19} /><strong>把通知，变成下一步。</strong><p>读懂要求，保留依据，<br />让每个重要日子都有准备。</p></div><div className="profile"><span className="avatar">{status.user?.username.slice(0, 1).toUpperCase()}</span><div><strong>{status.user?.username} 的工作空间</strong><small>个人资料独立保存</small></div><button className="icon-button" aria-label="修改密码" title="修改密码" onClick={() => { setError(''); setCurrentPassword(''); setNewPassword(''); setPasswordDialog(true); }}><KeyRound size={15} /></button><button className="icon-button" aria-label="退出登录" title="退出登录" onClick={() => run('正在退出', async () => { await api('auth/logout', { method: 'POST', body: '{}' }); setWorkspaces([]); setSource(undefined); await load(); })}><LogOut size={15} /></button></div></div>
    </aside>

    <div className="main-shell"><header className="topbar"><div className="breadcrumb"><button className="icon-button mobile-menu" aria-label="展开菜单" onClick={() => setMobileNav(!mobileNav)}><LayoutGrid size={18} /></button><span>工作空间</span><ChevronRight size={13} /><strong>我的工作台</strong></div><div className="topbar-right"><span className="today">{today()}</span><span className="connection"><i />{status?.ai ? 'DeepSeek 已就绪' : '基础整理模式'}</span></div></header>
      <main className="main-content"><section className="greeting"><div><div className="eyebrow">个人工作空间 / MY CAMPUS</div><h1>我的校园事项</h1><p>整理通知、核对要求，安排好接下来的每一步。</p></div><button className="button primary" onClick={() => openUpload()} disabled={!!busy}><Plus size={17} />导入通知</button></section>

      <section className="stats" aria-label="事项统计"><div className="stat-card"><span className="stat-icon violet"><FolderOpen size={20} /></span><div><span>正在关注</span><strong>{workspaces.length}<small>个事项</small></strong></div><span className="stat-detail">每份通知，有序归档</span></div>
        <div className="stat-card"><span className="stat-icon amber"><Clock3 size={20} /></span><div><span>待办行动</span><strong>{totalTasks.length}<small>项待完成</small></strong></div><span className="stat-detail">确认之后，按步推进</span></div>
        <div className="stat-card"><span className="stat-icon blue"><ShieldCheck size={20} /></span><div><span>原文依据</span><strong>{workspaces.reduce((sum, item) => sum + item.documents.length, 0)}<small>份已归档</small></strong></div><span className="stat-detail">每条要求，都能回溯</span></div></section>

      {!status?.ai && <div className="mode-banner"><Sparkles size={15} /><span>当前提供基础整理与原文检索，配置 DeepSeek 后可启用 AI 分析。</span><button onClick={() => { setNotice('AI 分析暂未开通，当前仍可整理通知和查看原文。请联系管理员启用模型服务。'); }}>查看配置说明<ArrowUpRight size={12} /></button></div>}
      {error && <div role="alert" className="alert error"><AlertCircle size={16} /><span>{error}</span><button aria-label="关闭错误" onClick={() => setError('')}><X size={16} /></button></div>}
      {notice && <div role="status" className="alert success"><CheckCircle2 size={16} /><span>{notice}</span><button aria-label="关闭提示" onClick={() => setNotice('')}><X size={16} /></button></div>}
      {busy && <div role="status" className="busy-bar"><LoaderCircle className="spin" size={16} />{busy}</div>}

      <div className="content-grid"><div className="primary-column"><div className="area-heading"><h2>事项资料 <span>{workspaces.length.toString().padStart(2, '0')}</span></h2><label className="search-box"><Search size={14} /><input placeholder="查找事项" value={search} onChange={e => setSearch(e.target.value)} aria-label="查找事项" /></label></div>
        {workspaces.length > 0 && <div className="workspace-strip">{workspaces.filter(item => item.title.includes(search)).map(item => <button key={item.id} className={`workspace-chip ${item.id === activeId ? 'selected' : ''}`} onClick={() => { setActiveId(item.id); setSource(undefined); }}><FolderOpen size={14} /><span>{item.title}</span><small>{item.documents.length} 份通知</small></button>)}</div>}
        {!current ? <section className="empty-workspace"><div className="empty-art"><div className="art-paper"><FileText size={35} /><i /><i /><i /></div><span className="art-check"><Check size={20} /></span><span className="art-spark"><Sparkles size={22} /></span></div><h2>先把通知交给知期</h2><p>一份竞赛通知、一张奖学金截图，<br />都可以成为清晰行动计划的起点。</p><button className="button primary" onClick={() => openUpload()}><UploadCloud size={17} />上传第一份通知</button><button className="text-button" onClick={demo} disabled={!!busy}>先体验一份演示通知<ArrowRight size={15} /></button><span className="file-hint">PDF · PNG · JPEG · 文本，单文件最大 20 MB</span></section>
        : <section className="notice-panel"><div className="notice-heading"><div><div className="notice-meta"><span className="pill">{current.category}</span><span>{current.documents.length} 份关联通知</span></div><h2>{current.title}</h2><p>从要求到行动，每一步都有原文依据。</p></div><div className="notice-heading-actions"><button className="button secondary small" onClick={generateTasks} disabled={!!busy}><CheckCheck size={15} />生成清单</button><button className="icon-button" aria-label="删除当前事项" onClick={() => { setError(''); setDeleteTarget(current); }}><Trash2 size={16} /></button></div></div>
          <div className="tabs" role="tablist">{tabs.map(item => <button key={item.id} role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}>{item.name}{item.id === 'tasks' && current.tasks.length > 0 && <span>{current.tasks.length}</span>}</button>)}</div>

          {tab === 'overview' && <div className="panel-body">{current.analysisWarning && <div className="analysis-warning" role="status"><AlertCircle size={16} /><p>{current.analysisWarning}</p></div>}{current.documents.length === 0 ? <div className="small-empty"><UploadCloud size={28} /><p>事项已创建，导入通知后即可整理要求。</p><button className="button secondary" onClick={() => openUpload(true)}>导入通知</button></div> : <>
            <div className="extraction-note"><CheckCircle2 size={15} /><span>{current.extractionMode === 'ai' ? '已由模型整理' : current.extractionMode === 'demo' ? '演示数据 · 规则整理' : '已按规则整理'} · 请结合原文核对关键信息</span><button onClick={() => openUpload(true)}>补充通知<Plus size={13} /></button></div>
            {conflicts.length > 0 && <div className="conflict-box"><AlertCircle size={17} /><div><strong>发现同类时间节点存在差异</strong><p>请对照各份通知确认适用日期，所有来源均已保留。</p></div></div>}
            {fieldGroup('eligibility', '我是否符合条件', <ShieldCheck size={17} />)}
            {fieldGroup('material', '需要准备什么', <FileText size={17} />)}
            {fieldGroup('date', '重要时间节点', <CalendarDays size={17} />)}
            {fieldGroup('contact', '报名与联系', <MessageCircle size={17} />)}
            {fieldGroup('other', '其他要求', <BookOpen size={17} />)}
            {current.fields.length === 0 && <div className="small-empty"><p>规则提取暂未找到典型要求，可以打开原文核对，或配置模型后重新导入。</p></div>}
            <div className="next-action"><div><Sparkles size={17} /><span>要求读清楚了，接下来安排好。</span></div><button className="button primary small" onClick={generateTasks} disabled={!!busy}>生成行动清单<ArrowRight size={15} /></button></div>
          </>}</div>}

          {tab === 'tasks' && <div className="panel-body"><div className="task-toolbar"><div><h3>把准备，一项项完成</h3><p>先核对内容和日期，再确认保存。</p></div><button className="button secondary small" onClick={generateTasks} disabled={!!busy}><Plus size={14} />整理待办</button></div>
            {current.tasks.length === 0 ? <div className="small-empty"><CheckCheck size={30} /><p>从通知的材料要求与时间节点生成行动清单。</p><button className="button primary small" onClick={generateTasks} disabled={!!busy}>生成行动清单</button></div> : <>
              <div className="progress-line"><span>准备进度</span><div><i style={{ width: `${progress}%` }} /></div><strong>{progress}%</strong></div>
              {current.tasks.map(task => <article key={task.id} className={`task-row ${task.status === 'done' ? 'done' : ''}`}><button className="task-check" disabled={!!busy} aria-label={task.status === 'done' ? `恢复任务${task.title}` : `完成任务${task.title}`} onClick={() => patchTask(task.id, { status: task.status === 'done' ? 'todo' : 'done' })}>{task.status === 'done' ? <CheckCircle2 size={21} /> : <Circle size={21} />}</button><div><h4>{task.title}</h4><p><CalendarDays size={12} />{prettyDate(task.date)}<span className={task.confirmed ? 'task-confirmed' : 'task-draft'}>{task.confirmed ? '已确认' : '待确认'}</span>{task.suggested && <span>准备日期建议</span>}</p>{task.source && sourceButton(task.source)}</div><button className="icon-button" onClick={() => setEditTask({ ...task })} aria-label={`编辑任务${task.title}`}><Pencil size={14} /></button></article>)}
              <div className="task-actions"><button className="button primary small" disabled={!!busy} onClick={() => run('正在确认清单', async () => update(await api<Workspace>(`workspaces/${current.id}/confirm-tasks`, { method: 'POST', body: '{}' })))}><CheckCheck size={15} />确认当前清单</button><a className={`button secondary small ${current.tasks.some(task => task.confirmed && task.date) ? '' : 'disabled'}`} href={`/api/workspaces/${current.id}/calendar`}><ArrowDownToLine size={15} />导出已确认日历</a></div><p className="subtle-note">仅导出已确认且带日期的任务。全天节点会按全天事件导入。</p>
            </>}</div>}

          {tab === 'documents' && <div className="panel-body"><div className="task-toolbar"><div><h3>原始通知，随时查阅</h3><p>请将同一事项的修改通知关联到这里。</p></div><button className="button secondary small" onClick={() => openUpload(true)} disabled={!!busy}><Plus size={14} />关联通知</button></div>{docs.map(doc => <button className="document-row" key={doc.id} onClick={() => showSource({ documentId: doc.id, name: doc.name, page: 1, quote: '' })}><span className="document-icon"><FileText size={21} /></span><div><strong>{doc.name}</strong><p>{doc.pages.length} 页 · {doc.mode === 'web' ? '网页正文快照' : doc.mode === 'demo' ? '演示资料' : doc.mode === 'ocr' ? 'OCR 识别' : doc.mode === 'vision' ? '视觉模型识别' : '文字提取'}</p></div><ArrowUpRight size={16} /></button>)}{!docs.length && <div className="small-empty">导入通知后，原文件会保存在这里。</div>}</div>}

          {tab === 'chat' && <div className="chat-panel"><div className="chat-intro"><span className="chat-symbol"><Sparkles size={22} /></span><h3>关于这份通知，问我就好。</h3><p>回答依据已关联通知，点击引用即可核对。</p><div className="prompt-chips">{['报名和提交分别何时截止？', '我需要准备哪些材料？', '视频有什么具体要求？'].map(q => <button key={q} onClick={() => ask(q)} disabled={!!busy}>{q}<ArrowUpRight size={12} /></button>)}</div></div>
            <div className="messages">{current.messages.map(message => <article className={`message ${message.role}`} key={message.id}><span className="message-avatar">{message.role === 'user' ? '我' : <Sparkles size={15} />}</span><div><small>{message.role === 'user' ? '你的问题' : message.mode}</small><p>{message.text}</p>{message.sources && <div className="citations">{message.sources.map((ref, i) => <button key={i} onClick={() => showSource(ref)}>[{i + 1}] {ref.name} · 第 {ref.page} 页<ArrowUpRight size={11} /></button>)}</div>}</div></article>)}<div ref={bottom} /></div>
            <form className="question-form" onSubmit={event => { event.preventDefault(); ask(); }}><input value={question} onChange={e => setQuestion(e.target.value)} placeholder="问问报名条件、材料要求或截止时间…" maxLength={1500} aria-label="输入通知问题" /><button className="send-button" disabled={!!busy || !question.trim()} aria-label="发送问题"><Send size={17} /></button></form><span className="chat-disclaimer">关键结论请结合引用原文核对，个人资格需要补充相关条件。</span>
          </div>}
        </section>}
      </div>

      <aside className="right-column"><section className="timeline-card"><div className="section-heading"><h3><CalendarDays size={17} />重要时间</h3><span>当前事项</span></div>{pendingDates.length ? <div className="timeline">{pendingDates.map((field, index) => <button key={field.id} className="timeline-item" onClick={() => showSource(field.source)}><span className={`timeline-dot ${index === 0 ? 'first' : ''}`} /><div><time>{prettyDate(field.date || '')}</time><strong>{field.label}</strong><span>查看来源<ArrowUpRight size={11} /></span></div></button>)}</div> : <div className="timeline-empty"><CalendarDays size={28} /><p>导入通知后，<br />重要时间会出现在这里。</p></div>}<div className="timeline-footer"><Clock3 size={12} />日期精度以通知原文为准</div></section>
        <section className="ask-card"><div className="ask-orbit"><Sparkles size={23} /></div><h3>通知太长？<br />直接问知期。</h3><p>从报名条件到材料清单，<br />答案带着依据一起出现。</p><button onClick={() => { if (current) setTab('chat'); else demo(); }}>开始提问<ArrowRight size={16} /></button></section>
        <section className="trust-note"><ShieldCheck size={18} /><div><strong>看得到依据，才放心行动</strong><p>原文、提取结果和个人确认，<br />在同一个工作空间里保存。</p></div></section>
      </aside></div>
      <footer className="page-footer"><span>知期 ZHIQI</span><span>有据可查 · 从容行动</span><button onClick={demo} disabled={!!busy}>体验演示数据<ArrowUpRight size={12} /></button></footer>
      </main>
    </div>

    {upload && <div className="modal-backdrop" onClick={() => { if (!busy) setUpload(false); }}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="upload-title" onClick={e => e.stopPropagation()}><div className="modal-header"><div><div className="eyebrow">A NEW BEGINNING</div><h2 id="upload-title">让一份通知，变得清楚。</h2></div><button className="icon-button" aria-label="关闭导入" disabled={!!busy} onClick={() => setUpload(false)}><X size={20} /></button></div><form onSubmit={importNotice}><label>事项名称<input placeholder={attach ? current?.title : '例如：校园创新挑战赛'} value={name} onChange={e => setName(e.target.value)} maxLength={120} disabled={attach} /></label>{current && <label className="checkbox-label"><input type="checkbox" checked={attach} onChange={e => setAttach(e.target.checked)} />关联到当前事项「{current.title}」</label>}<div className="segmented" aria-label="通知导入方式">{([{ id: 'file', label: '上传文件' }, { id: 'text', label: '粘贴正文' }, { id: 'url', label: '网页链接' }] as const).map(mode => <button key={mode.id} type="button" aria-pressed={uploadMode === mode.id} disabled={!!busy} className={uploadMode === mode.id ? 'selected' : ''} onClick={() => setUploadMode(mode.id)}>{mode.label}</button>)}</div>{uploadMode === 'file' ? <label className="drop-zone" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); setFile(e.dataTransfer.files[0]); }}><UploadCloud size={34} /><strong>{file ? file.name : '点击选择，或拖入通知文件'}</strong><span>PDF、PNG、JPEG、TXT · 最大 20 MB · PDF 不限页数</span><input type="file" accept=".pdf,.png,.jpg,.jpeg,.txt,.md" onChange={e => setFile(e.target.files?.[0])} /></label> : uploadMode === 'url' ? <div className="url-import"><span className="url-import-icon"><Link2 size={26} /></span><label>通知网页链接<input type="url" inputMode="url" placeholder="https://学校官网/通知详情" value={url} onChange={e => setUrl(e.target.value)} maxLength={4096} required disabled={!!busy} /></label><p>读取公开网页的正文，交给 DeepSeek 提取时间、材料与资格要求。</p><small>支持博学谷公开赛道页面；其他网页若无法读取，请粘贴正文。PDF、图片请下载后上传。</small></div> : <label>通知正文<textarea rows={8} placeholder="将完整通知粘贴到这里，保留日期、材料与资格要求…" value={text} onChange={e => setText(e.target.value)} maxLength={80000} /></label>}<div className="upload-tip"><ShieldCheck size={15} />{uploadMode === 'url' ? '保存网页正文快照与来源链接，整理后可逐条核对。' : '原文件保留，整理后的要求可以逐条回看原文。'}</div>{error && <p className="error-text" role="alert">{error}</p>}{busy && <p className="processing"><LoaderCircle size={15} className="spin" />{busy}</p>}<button className="button primary full" disabled={!!busy || (uploadMode === 'file' ? !file : uploadMode === 'url' ? !url.trim() : text.trim().length < 10)}>{busy ? '正在整理，请稍候…' : '开始整理通知'}<ArrowRight size={16} /></button></form></section></div>}

    {source && sourceDoc && <div className="drawer-backdrop" onClick={() => setSource(undefined)}><section className="source-drawer" role="dialog" aria-modal="true" aria-label="原文依据" onClick={e => e.stopPropagation()}><header><div><span className="eyebrow">BACK TO THE SOURCE</span><h2>回到原文，看得明白。</h2></div><button className="icon-button" aria-label="关闭原文" onClick={() => setSource(undefined)}><X size={20} /></button></header><div className="source-file"><FileText size={19} /><strong>{sourceDoc.name}</strong></div>{sourceDoc.url && <div className="web-source"><a href={sourceDoc.url} target="_blank" rel="noopener noreferrer"><Link2 size={14} /><span>打开原网页</span><ArrowUpRight size={14} /></a><span>{sourceDoc.url}</span>{sourceDoc.fetchedAt && <small>正文快照 · {new Date(sourceDoc.fetchedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 抓取</small>}</div>}<div className="source-toolbar"><button onClick={() => setSource({ ...source, page: Math.max(1, source.page - 1), quote: '' })} disabled={source.page <= 1}>上一页</button><span>第 {source.page} / {sourceDoc.pages.length} 页</span><button onClick={() => setSource({ ...source, page: Math.min(sourceDoc.pages.length, source.page + 1), quote: '' })} disabled={source.page >= sourceDoc.pages.length}>下一页</button></div><div className="segmented"><button className={sourceView === 'recognized' ? 'selected' : ''} onClick={() => setSourceView('recognized')}>识别正文</button><button className={sourceView === 'original' ? 'selected' : ''} onClick={() => setSourceView('original')}>{sourceDoc.url ? '网页快照' : '原始文件'}</button></div>{source.quote && <blockquote><small>本次引用</small>{source.quote}</blockquote>}<div className="source-content">{sourceView === 'original' && sourceDoc.mime === 'application/pdf' ? <iframe title="PDF 原始通知" src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}#page=${source.page}`} /> : sourceView === 'original' && sourceDoc.mime.startsWith('image/') ? <img alt="通知原始图片" src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}`} /> : <pre>{sourceDoc.pages[source.page - 1]}</pre>}</div><p className="source-footnote">{sourceDoc.url ? '这里保留导入时的网页正文，后续更新请打开原网页核对。网页内的附件与图片未自动读取。' : '识别内容请结合原始文件核对，扫描文字可能存在误差。'}</p></section></div>}

    {editTask && <div className="modal-backdrop"><section className="modal compact" role="dialog" aria-modal="true" aria-label="编辑任务"><div className="modal-header"><h2>确认这一步</h2><button className="icon-button" aria-label="关闭任务编辑" onClick={() => setEditTask(undefined)}><X size={20} /></button></div><form onSubmit={event => { event.preventDefault(); const task = editTask; run('正在保存', async () => { update(await api<Workspace>(`workspaces/${current?.id}/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ title: task.title, date: task.date, confirmed: true }) })); setEditTask(undefined); }); }}><label>任务内容<textarea rows={3} value={editTask.title} onChange={e => setEditTask({ ...editTask, title: e.target.value })} required maxLength={600} /></label><label>准备或截止日期<input type="date" value={editTask.date.slice(0, 10)} onChange={e => setEditTask({ ...editTask, date: e.target.value })} /></label>{editTask.date.length > 10 && <p className="subtle-note">原日期包含时间 {prettyDate(editTask.date)}。修改日期后按全天任务保存。</p>}<p className="subtle-note">请核对通知中的节点类型，以及你计划完成准备的日期。</p><button className="button primary full" disabled={!!busy}>确认并保存<Check size={16} /></button></form></section></div>}

    {editField && <div className="modal-backdrop"><section className="modal compact" role="dialog" aria-modal="true" aria-label="核对要求"><div className="modal-header"><h2>核对通知要求</h2><button className="icon-button" aria-label="关闭要求编辑" onClick={() => setEditField(undefined)}><X size={20} /></button></div><p className="subtle-note">原文依据</p><blockquote>{editField.source.quote}</blockquote><form onSubmit={event => { event.preventDefault(); run('正在保存核对结果', async () => { update(await api<Workspace>(`workspaces/${current?.id}/fields/${editField.id}`, { method: 'PATCH', body: JSON.stringify({ value: editField.value, confirmed: true }) })); setEditField(undefined); }); }}><label>确认后的要求<textarea rows={5} value={editField.value} onChange={e => setEditField({ ...editField, value: e.target.value })} required maxLength={600} /></label><button className="button primary full" disabled={!!busy}>已核对原文，保存<Check size={16} /></button></form></section></div>}

    {passwordDialog && <div className="modal-backdrop"><section className="modal compact" role="dialog" aria-modal="true" aria-label="修改密码"><div className="modal-header"><h2>修改密码</h2><button className="icon-button" aria-label="关闭修改密码" onClick={() => setPasswordDialog(false)} disabled={!!busy}><X size={20} /></button></div><form onSubmit={event => { event.preventDefault(); run('正在更新密码', async () => { await api('auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, password: newPassword }) }); setPasswordDialog(false); setCurrentPassword(''); setNewPassword(''); setNotice('密码已更新，其他设备已退出登录。'); }); }}><label>原密码<input type="password" autoComplete="current-password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} required maxLength={128} /></label><label>新密码<input type="password" autoComplete="new-password" value={newPassword} onChange={event => setNewPassword(event.target.value)} placeholder="10—128 位密码" minLength={10} maxLength={128} required /></label>{error && <p role="alert" className="error-text">{error}</p>}<button className="button primary full" disabled={!!busy}>更新密码<Check size={16} /></button></form></section></div>}
    {deleteTarget && <div className="modal-backdrop"><section className="modal compact" role="dialog" aria-modal="true" aria-label="删除事项"><h2>删除这个事项？</h2><p className="subtle-note">将删除「{deleteTarget.title}」及其关联通知、待办和问答记录。</p>{error && <p role="alert" className="error-text">{error}</p>}<div className="task-actions"><button className="button secondary" disabled={!!busy} onClick={() => setDeleteTarget(undefined)}>保留事项</button><button className="button danger" disabled={!!busy} onClick={() => run('正在删除', async () => { await api(`workspaces/${deleteTarget.id}`, { method: 'DELETE' }); setDeleteTarget(undefined); setSource(undefined); await load(); })}>删除事项</button></div></section></div>}

  </div>;
}
