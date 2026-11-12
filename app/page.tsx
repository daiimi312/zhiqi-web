'use client';

import { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock3,
  FileText,
  FolderOpen,
  LayoutGrid,
  LoaderCircle,
  MessageCircle,
  Plus,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  X,
  AlertCircle,
  Pencil,
  Trash2,
  Link2,
  LogOut,
  KeyRound,
} from 'lucide-react';
import type { Field, Source, Status, Task, Workspace, PersonalProfile } from '@/lib/types';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_PLACEHOLDER,
  EXISTING_PASSWORD_MAX_LENGTH,
} from '@/lib/password-policy';
import AuthPanel from './auth-panel';
import ProfileDialog from './profile-dialog';
import EligibilityPanel from './eligibility-panel';
const ChatPanel = dynamic(() => import('./chat-panel'), {
  loading: () => <div className="small-empty">正在打开通知问答…</div>,
});

type Tab = 'overview' | 'tasks' | 'documents' | 'chat';
const tabs: { id: Tab; name: string }[] = [
  { id: 'overview', name: '要求总览' },
  { id: 'tasks', name: '行动清单' },
  { id: 'documents', name: '通知原文' },
  { id: 'chat', name: '问知期' },
];
const prettyDate = (date: string) =>
  date
    ? date.slice(0, 10).replaceAll('-', '.') + (date.length > 10 ? ` ${date.slice(11, 16)}` : '')
    : '日期待确认';
const today = () =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(new Date());

/**
 * 统一处理业务请求与会话过期。FormData 由浏览器自动设置 multipart 边界，不能手写 Content-Type。
 */
async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api/${url}`, {
    ...options,
    headers: options?.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
    throw new Error(data.error || '请求失败，请稍后再试');
  }
  return data;
}

/**
 * 先读取会话，再渲染登录页或对应用户的工作台。
 * 版本号用于丢弃迟到的会话请求；账号切换通过 key 卸载旧状态，避免串用上一账号界面。
 */
export default function Home() {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const refreshVersion = useRef(0);
  async function refreshSession() {
    const version = ++refreshVersion.current;
    try {
      const config = await api<Status>('status');
      if (version === refreshVersion.current) {
        setStatus(config);
        setError('');
      }
    } catch (reason) {
      if (version === refreshVersion.current) {
        setStatus(undefined);
        setError(reason instanceof Error ? reason.message : '连接失败');
      }
    }
  }
  async function sessionChanged() {
    setStatus(undefined);
    // 同源标签页共享登录 Cookie；同步清除其他标签页的旧账号界面。
    try {
      localStorage.setItem('zhiqi-session-change', `${Date.now()}-${Math.random()}`);
    } catch {
      /* 禁用存储时仍完成本页切换。 */
    }
    await refreshSession();
  }
  useEffect(() => {
    const expired = () => {
      setStatus(undefined);
      void refreshSession();
    };
    const changed = (event: StorageEvent) => {
      if (event.key === 'zhiqi-session-change') expired();
    };
    void refreshSession();
    window.addEventListener('zhiqi-session-expired', expired);
    window.addEventListener('storage', changed);
    return () => {
      refreshVersion.current++;
      window.removeEventListener('zhiqi-session-expired', expired);
      window.removeEventListener('storage', changed);
    };
  }, []);
  if (!status)
    return (
      <main className="login-page">
        <div className="small-empty">
          <BookOpen size={32} />
          <h2>正在打开知期</h2>
          {error ? (
            <>
              <p className="error-text">{error}</p>
              <button className="button secondary" onClick={refreshSession}>
                重新连接
              </button>
            </>
          ) : (
            <LoaderCircle size={20} className="spin" />
          )}
        </div>
      </main>
    );
  if (status.auth || !status.user)
    return (
      <AuthPanel
        delivery={status.delivery || { email: false }}
        allowUnverified={!!status.unverifiedRegistration}
        onAuthenticated={sessionChanged}
      />
    );
  // 账号切换会卸载旧工作台；其迟到响应无法把上一用户资料写入新账号界面。
  return <WorkspaceHome key={status.user.id} status={status} onSessionChanged={sessionChanged} />;
}

/**
 * 管理当前账号的事项、上传、来源抽屉和编辑状态。
 * 接口仍负责最终权限校验，页面筛选只用于展示，不能作为数据隔离边界。
 */
function WorkspaceHome({
  status,
  onSessionChanged,
}: {
  status: Status;
  onSessionChanged: () => Promise<void>;
}) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [profile, setProfile] = useState<PersonalProfile>();
  const [profileDialog, setProfileDialog] = useState(false);
  const [activeId, setActiveId] = useState('');
  const [tab, setTab] = useState<Tab>('overview');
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
  const [passwordDialog, setPasswordDialog] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [search, setSearch] = useState('');
  const [editTask, setEditTask] = useState<Task>();
  const [editField, setEditField] = useState<Field>();
  const [deleteTarget, setDeleteTarget] = useState<Workspace>();
  const [mobileNav, setMobileNav] = useState(false);
  const current = workspaces.find((item) => item.id === activeId);
  const totalTasks = workspaces
    .flatMap((item) => item.tasks)
    .filter((task) => task.confirmed && task.status !== 'done');
  const pendingDates = current?.fields.filter((field) => field.type === 'date') || [];
  const docs = current?.documents || [];
  const sourceDoc = docs.find((doc) => doc.id === source?.documentId);
  const progress = current?.tasks.length
    ? Math.round(
        (current.tasks.filter((task) => task.status === 'done').length / current.tasks.length) *
          100,
      )
    : 0;
  const conflicts = pendingDates.filter((field) =>
    pendingDates.some(
      (other) =>
        other.id !== field.id &&
        other.label === field.label &&
        other.date &&
        field.date &&
        other.date !== field.date,
    ),
  );

  function update(workspace: Workspace) {
    setWorkspaces((items) => [workspace, ...items.filter((item) => item.id !== workspace.id)]);
  }
  async function run(label: string, fn: () => Promise<void>) {
    setError('');
    setNotice('');
    setBusy(label);
    try {
      await fn();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请重试');
    } finally {
      setBusy('');
    }
  }
  async function load() {
    const [items, personal] = await Promise.all([
      api<Workspace[]>('workspaces'),
      api<PersonalProfile>('profile'),
    ]);
    setProfile(personal);
    setWorkspaces(items);
    setActiveId((previous) =>
      items.some((item) => item.id === previous) ? previous : items[0]?.id || '',
    );
  }
  useEffect(() => {
    run('正在打开工作台', load);
  }, []); // 首次挂载时加载；后续操作仅更新受影响的事项。
  // 事项切换时关闭旧原文和编辑器，迟到的写入响应只更新所属事项的数据。
  useEffect(() => {
    setSource(undefined);
    setEditTask(undefined);
    setEditField(undefined);
  }, [activeId]);

  function openUpload(existing = false) {
    setAttach(existing);
    setName('');
    setFile(undefined);
    setText('');
    setUrl('');
    setUploadMode('file');
    setUpload(true);
  }
  async function importNotice(event: React.FormEvent) {
    event.preventDefault();
    await run(uploadMode === 'url' ? '正在读取网页正文…' : '正在整理通知…', async () => {
      let id = current?.id;
      let createdId: string | undefined;
      if (!attach || !id) {
        const created = await api<Workspace>('workspaces', {
          method: 'POST',
          body: JSON.stringify({
            title:
              name.trim() ||
              (uploadMode === 'file'
                ? file?.name.replace(/\.[^.]+$/, '')
                : uploadMode === 'url'
                  ? '网页通知'
                  : '') ||
              '新的校园事项',
          }),
        });
        id = created.id;
        createdId = id;
      }
      try {
        const form = new FormData();
        if (uploadMode === 'url') form.set('url', url.trim());
        else if (uploadMode === 'file' && file) form.set('file', file);
        else {
          form.set('text', text);
          form.set('name', name || '粘贴的通知');
        }
        update(await api<Workspace>(`workspaces/${id}/documents`, { method: 'POST', body: form }));
        setActiveId(id);
      } catch (reason) {
        if (createdId) {
          try {
            const empty = await api<Workspace>(`workspaces/${createdId}`);
            if (!empty.documents.length) await api(`workspaces/${createdId}`, { method: 'DELETE' });
          } catch {
            /* 不能确认事项为空时保留数据，避免清理误删已有通知。 */
          }
        }
        throw reason;
      }
      setUpload(false);
      setTab('overview');
      setNotice('通知已整理，请逐项查看原文并确认。');
    });
  }
  async function generateTasks() {
    if (!current) return;
    await run('正在整理行动清单', async () => {
      update(
        await api<Workspace>(`workspaces/${current.id}/tasks`, { method: 'POST', body: '{}' }),
      );
      setTab('tasks');
    });
  }
  async function patchTask(id: string, patch: Partial<Task>) {
    if (!current) return;
    await run('正在保存任务', async () =>
      update(
        await api<Workspace>(`workspaces/${current.id}/tasks/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        }),
      ),
    );
  }
  function showSource(value: Source) {
    setSource(value);
    setSourceView('recognized');
  }
  function sourceButton(value: Source) {
    return (
      <button className="source-link" onClick={() => showSource(value)}>
        <FileText size={12} />
        原文 · 第 {value.page} 页<ArrowUpRight size={12} />
      </button>
    );
  }
  function fieldGroup(type: Field['type'], title: string, icon: React.ReactNode) {
    const fields = current?.fields.filter((field) => field.type === type) || [];
    if (!fields.length) return null;
    return (
      <section className="field-group" key={type}>
        <div className="section-label">
          {icon}
          <h3>{title}</h3>
          <span>{fields.length} 项</span>
        </div>
        {fields.map((field, index) => (
          <article className="field-row" key={field.id}>
            <div className="field-bullet">{String(index + 1).padStart(2, '0')}</div>
            <div className="field-body">
              <div className="field-title">
                {field.label}
                {field.confirmed && (
                  <span className="verified">
                    <Check size={11} />
                    已核对
                  </span>
                )}
              </div>
              <p>{field.value}</p>
              {sourceButton(field.source)}
            </div>
            <button
              className="icon-button edit-control"
              aria-label={`核对${field.label}`}
              onClick={() => setEditField({ ...field })}
            >
              <Pencil size={14} />
            </button>
          </article>
        ))}
      </section>
    );
  }

  return (
    <div className="app-shell">
      {mobileNav && (
        <button
          className="nav-scrim"
          aria-label="关闭导航菜单"
          onClick={() => setMobileNav(false)}
        />
      )}
      <aside className={`sidebar ${mobileNav ? 'is-open' : ''}`}>
        <a href="/" className="brand">
          <span className="brand-icon">
            <BookOpen size={22} />
          </span>
          <span>
            知期<small>ZHIQI</small>
          </span>
        </a>
        <div className="workspace-label">个人工作空间 </div>
        <nav aria-label="主导航">
          <button
            className={tab === 'overview' || tab === 'chat' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              setTab('overview');
              setMobileNav(false);
            }}
          >
            <LayoutGrid size={17} />
            我的工作台
            <span className="nav-dot" />
          </button>
          <button
            className={tab === 'tasks' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              setTab('tasks');
              setMobileNav(false);
            }}
          >
            <CheckCheck size={17} />
            行动清单<span className="nav-count">{totalTasks.length}</span>
          </button>
          <button
            className={tab === 'documents' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              setTab('documents');
              setMobileNav(false);
            }}
          >
            <FolderOpen size={17} />
            通知资料
          </button>
        </nav>
        <div className="sidebar-section">
          最近事项
          <button aria-label="新建事项" onClick={() => openUpload()}>
            <Plus size={16} />
          </button>
        </div>
        <div className="recent-list">
          {workspaces.slice(0, 8).map((item) => (
            <div key={item.id} className={`recent-entry ${item.id === activeId ? 'selected' : ''}`}>
              <button
                className="recent-item"
                onClick={() => {
                  setActiveId(item.id);
                  setSource(undefined);
                  setTab('overview');
                  setMobileNav(false);
                }}
              >
                <span className="mini-square" />
                <span>{item.title}</span>
              </button>
              <button
                className="recent-delete"
                aria-label={`删除事项${item.title}`}
                title="删除事项"
                disabled={!!busy}
                onClick={() => {
                  setError('');
                  setDeleteTarget(item);
                }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!workspaces.length && <span className="sidebar-muted">你的下一个计划，从这里开始</span>}
        </div>
        <div className="sidebar-bottom">
          <div className="profile">
            <span className="avatar">{status.user?.username.slice(0, 1).toUpperCase()}</span>
            <div>
              <strong>{status.user?.username} 的工作空间</strong>
            </div>
            <button
              className="icon-button"
              aria-label="个人条件"
              title="个人条件"
              disabled={!profile}
              onClick={() => setProfileDialog(true)}
            >
              <ShieldCheck size={15} />
            </button>
            <button
              className="icon-button"
              aria-label="修改密码"
              title="修改密码"
              onClick={() => {
                setError('');
                setCurrentPassword('');
                setNewPassword('');
                setPasswordDialog(true);
              }}
            >
              <KeyRound size={15} />
            </button>
            <button
              className="icon-button"
              aria-label="退出登录"
              title="退出登录"
              onClick={() =>
                run('正在退出', async () => {
                  await api('auth/logout', { method: 'POST', body: '{}' });
                  setWorkspaces([]);
                  setSource(undefined);
                  await onSessionChanged();
                })
              }
            >
              <LogOut size={15} />
            </button>
          </div>
        </div>
      </aside>

      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button
              className="icon-button mobile-menu"
              aria-label="展开菜单"
              onClick={() => setMobileNav(!mobileNav)}
            >
              <LayoutGrid size={18} />
            </button>
            <span>工作空间</span>
            <ChevronRight size={13} />
            <strong>我的工作台</strong>
          </div>
          <div className="topbar-right">
            <span className="today">{today()}</span>
          </div>
        </header>
        <main className="main-content">
          <section className="greeting">
            <div>
              <h1>我的校园事项</h1>
              <p>整理通知与待办。</p>
            </div>
            <button className="button primary" onClick={() => openUpload()} disabled={!!busy}>
              <Plus size={17} />
              导入通知
            </button>
          </section>

          <section className="stats" aria-label="事项统计">
            <div className="stat-card">
              <span className="stat-icon violet">
                <FolderOpen size={20} />
              </span>
              <div>
                <span>正在关注</span>
                <strong>
                  {workspaces.length}
                  <small>个事项</small>
                </strong>
              </div>
            </div>
            <div className="stat-card">
              <span className="stat-icon amber">
                <Clock3 size={20} />
              </span>
              <div>
                <span>待办行动</span>
                <strong>
                  {totalTasks.length}
                  <small>项待完成</small>
                </strong>
              </div>
            </div>
            <div className="stat-card">
              <span className="stat-icon blue">
                <ShieldCheck size={20} />
              </span>
              <div>
                <span>原文依据</span>
                <strong>
                  {workspaces.reduce((sum, item) => sum + item.documents.length, 0)}
                  <small>份已归档</small>
                </strong>
              </div>
            </div>
          </section>

          {error && (
            <div role="alert" className="alert error">
              <AlertCircle size={16} />
              <span>{error}</span>
              <button aria-label="关闭错误" onClick={() => setError('')}>
                <X size={16} />
              </button>
            </div>
          )}
          {notice && (
            <div role="status" className="alert success">
              <CheckCircle2 size={16} />
              <span>{notice}</span>
              <button aria-label="关闭提示" onClick={() => setNotice('')}>
                <X size={16} />
              </button>
            </div>
          )}
          {busy && (
            <div role="status" className="busy-bar">
              <LoaderCircle className="spin" size={16} />
              {busy}
            </div>
          )}

          <div className="content-grid">
            <div className="primary-column">
              <div className="area-heading">
                <h2>
                  事项资料 <span>{workspaces.length.toString().padStart(2, '0')}</span>
                </h2>
                <label className="search-box">
                  <Search size={14} />
                  <input
                    placeholder="查找事项"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label="查找事项"
                  />
                </label>
              </div>
              {workspaces.length > 0 && (
                <div className="workspace-strip">
                  {workspaces
                    .filter((item) => item.title.includes(search))
                    .map((item) => (
                      <button
                        key={item.id}
                        className={`workspace-chip ${item.id === activeId ? 'selected' : ''}`}
                        onClick={() => {
                          setActiveId(item.id);
                          setSource(undefined);
                        }}
                      >
                        <FolderOpen size={14} />
                        <span>{item.title}</span>
                        <small>{item.documents.length} 份通知</small>
                      </button>
                    ))}
                </div>
              )}
              {!current ? (
                <section className="empty-workspace">
                  <div className="empty-art">
                    <div className="art-paper">
                      <FileText size={35} />
                      <i />
                      <i />
                      <i />
                    </div>
                    <span className="art-check">
                      <Check size={20} />
                    </span>
                    <span className="art-spark">
                      <Sparkles size={22} />
                    </span>
                  </div>
                  <h2>还没有通知</h2>
                  <p>上传文件、粘贴正文或导入网页链接。</p>
                  <button className="button primary" onClick={() => openUpload()}>
                    <UploadCloud size={17} />
                    导入第一份通知
                  </button>
                  <span className="file-hint">PDF · PNG · JPEG · 文本，单文件最大 20 MB</span>
                </section>
              ) : (
                <section className="notice-panel" key={current.id}>
                  <div className="notice-heading">
                    <div>
                      <div className="notice-meta">
                        <span className="pill">{current.category}</span>
                        <span>{current.documents.length} 份关联通知</span>
                      </div>
                      <h2>{current.title}</h2>
                      <p>核对通知要求，生成待办。</p>
                    </div>
                    <div className="notice-heading-actions">
                      <button
                        className="button secondary small"
                        onClick={generateTasks}
                        disabled={!!busy}
                      >
                        <CheckCheck size={15} />
                        生成清单
                      </button>
                      <button
                        className="icon-button"
                        aria-label="删除当前事项"
                        onClick={() => {
                          setError('');
                          setDeleteTarget(current);
                        }}
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                  <div className="tabs" role="tablist">
                    {tabs.map((item) => (
                      <button
                        key={item.id}
                        role="tab"
                        aria-selected={tab === item.id}
                        className={tab === item.id ? 'active' : ''}
                        onClick={() => setTab(item.id)}
                      >
                        {item.name}
                        {item.id === 'tasks' && current.tasks.length > 0 && (
                          <span>{current.tasks.length}</span>
                        )}
                      </button>
                    ))}
                  </div>

                  {tab === 'overview' && (
                    <div className="panel-body">
                      {current.analysisWarning && (
                        <div className="analysis-warning" role="status">
                          <AlertCircle size={16} />
                          <p>{current.analysisWarning}</p>
                        </div>
                      )}
                      {current.documents.length === 0 ? (
                        <div className="small-empty">
                          <UploadCloud size={28} />
                          <p>事项已创建，导入通知后即可整理要求。</p>
                          <button className="button secondary" onClick={() => openUpload(true)}>
                            导入通知
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="extraction-note">
                            <CheckCircle2 size={15} />
                            <span>请核对通知中的要求和时间</span>
                            <button onClick={() => openUpload(true)}>
                              补充通知
                              <Plus size={13} />
                            </button>
                          </div>
                          {conflicts.length > 0 && (
                            <div className="conflict-box">
                              <AlertCircle size={17} />
                              <div>
                                <strong>发现同类时间节点存在差异</strong>
                                <p>请对照各份通知确认适用日期，所有来源均已保留。</p>
                              </div>
                            </div>
                          )}
                          <EligibilityPanel
                            key={current.id}
                            workspace={current}
                            profile={profile}
                            onEdit={() => setProfileDialog(true)}
                            onWorkspace={update}
                            onSource={showSource}
                          />
                          {current.fields.some((field) => field.type === 'eligibility') && (
                            <details className="eligibility-original">
                              <summary>查看全部资格原文</summary>
                              {fieldGroup('eligibility', '原文资格条款', <ShieldCheck size={17} />)}
                            </details>
                          )}
                          {fieldGroup('material', '需要准备什么', <FileText size={17} />)}
                          {fieldGroup('date', '重要时间节点', <CalendarDays size={17} />)}
                          {fieldGroup('contact', '报名与联系', <MessageCircle size={17} />)}
                          {fieldGroup('other', '其他要求', <BookOpen size={17} />)}
                          {current.fields.length === 0 && (
                            <div className="small-empty">
                              <p>未找到可整理的要求，请查看原文或重新整理。</p>
                            </div>
                          )}
                          <div className="next-action">
                            <div>
                              <Sparkles size={17} />
                              <span>待办安排</span>
                            </div>
                            <button
                              className="button primary small"
                              onClick={generateTasks}
                              disabled={!!busy}
                            >
                              生成行动清单
                              <ArrowRight size={15} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}

                  {tab === 'tasks' && (
                    <div className="panel-body">
                      <div className="task-toolbar">
                        <div>
                          <h3>把准备，一项项完成</h3>
                          <p>先核对内容和日期，再确认保存。</p>
                        </div>
                        <button
                          className="button secondary small"
                          onClick={generateTasks}
                          disabled={!!busy}
                        >
                          <Plus size={14} />
                          整理待办
                        </button>
                      </div>
                      {current.tasks.length === 0 ? (
                        <div className="small-empty">
                          <CheckCheck size={30} />
                          <p>从通知的材料要求与时间节点生成行动清单。</p>
                          <button
                            className="button primary small"
                            onClick={generateTasks}
                            disabled={!!busy}
                          >
                            生成行动清单
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="progress-line">
                            <span>准备进度</span>
                            <div>
                              <i style={{ width: `${progress}%` }} />
                            </div>
                            <strong>{progress}%</strong>
                          </div>
                          {current.tasks.map((task) => (
                            <article
                              key={task.id}
                              className={`task-row ${task.status === 'done' ? 'done' : ''}`}
                            >
                              <button
                                className="task-check"
                                disabled={!!busy}
                                aria-label={
                                  task.status === 'done'
                                    ? `恢复任务${task.title}`
                                    : `完成任务${task.title}`
                                }
                                onClick={() =>
                                  patchTask(task.id, {
                                    status: task.status === 'done' ? 'todo' : 'done',
                                  })
                                }
                              >
                                {task.status === 'done' ? (
                                  <CheckCircle2 size={21} />
                                ) : (
                                  <Circle size={21} />
                                )}
                              </button>
                              <div>
                                <h4>{task.title}</h4>
                                <p>
                                  <CalendarDays size={12} />
                                  {prettyDate(task.date)}
                                  {task.status === 'doing' && <span>进行中</span>}
                                  <span
                                    className={task.confirmed ? 'task-confirmed' : 'task-draft'}
                                  >
                                    {task.confirmed ? '已确认' : '待确认'}
                                  </span>
                                  {task.suggested && <span>准备日期建议</span>}
                                </p>
                                {task.source && sourceButton(task.source)}
                              </div>
                              <button
                                className="icon-button"
                                onClick={() => setEditTask({ ...task })}
                                aria-label={`编辑任务${task.title}`}
                              >
                                <Pencil size={14} />
                              </button>
                            </article>
                          ))}
                          <div className="task-actions">
                            <button
                              className="button primary small"
                              disabled={!!busy}
                              onClick={() =>
                                run('正在确认清单', async () =>
                                  update(
                                    await api<Workspace>(`workspaces/${current.id}/confirm-tasks`, {
                                      method: 'POST',
                                      body: '{}',
                                    }),
                                  ),
                                )
                              }
                            >
                              <CheckCheck size={15} />
                              确认当前清单
                            </button>
                            <a
                              className={`button secondary small ${current.tasks.some((task) => task.confirmed && task.date) ? '' : 'disabled'}`}
                              href={`/api/workspaces/${current.id}/calendar`}
                            >
                              <ArrowDownToLine size={15} />
                              导出已确认日历
                            </a>
                          </div>
                          <p className="subtle-note">
                            仅导出已确认且带日期的任务。全天节点会按全天事件导入。
                          </p>
                        </>
                      )}
                    </div>
                  )}

                  {tab === 'documents' && (
                    <div className="panel-body">
                      <div className="task-toolbar">
                        <div>
                          <h3>通知原文</h3>
                          <p>可关联同一事项的补充通知。</p>
                        </div>
                        <button
                          className="button secondary small"
                          onClick={() => openUpload(true)}
                          disabled={!!busy}
                        >
                          <Plus size={14} />
                          关联通知
                        </button>
                      </div>
                      {docs.map((doc) => (
                        <div key={doc.id}>
                          <button
                            className="document-row"
                            key={doc.id}
                            onClick={() =>
                              showSource({ documentId: doc.id, name: doc.name, page: 1, quote: '' })
                            }
                          >
                            <span className="document-icon">
                              <FileText size={21} />
                            </span>
                            <div>
                              <strong>{doc.name}</strong>
                              <p>
                                {doc.pages.length} 页 ·{' '}
                                {doc.mode === 'web'
                                  ? '网页正文快照'
                                  : doc.mode === 'ocr'
                                    ? '文字识别'
                                    : doc.mode === 'vision'
                                      ? '图片识别'
                                      : '文字提取'}
                              </p>
                            </div>
                            <ArrowUpRight size={16} />
                          </button>
                          <button
                            className="button secondary small"
                            disabled={!!busy}
                            onClick={() =>
                              run('正在重新整理', async () => {
                                update(
                                  await api<Workspace>(
                                    `workspaces/${current.id}/reanalyze/${doc.id}`,
                                    { method: 'POST', body: '{}' },
                                  ),
                                );
                                setNotice('已重新整理，已确认要求和待办保留。');
                              })
                            }
                          >
                            重新整理
                          </button>
                        </div>
                      ))}
                      {!docs.length && (
                        <div className="small-empty">导入通知后，原文件会保存在这里。</div>
                      )}
                    </div>
                  )}

                  {tab === 'chat' && (
                    <ChatPanel
                      key={current.id}
                      workspace={current}
                      onWorkspace={update}
                      onSource={showSource}
                    />
                  )}
                </section>
              )}
            </div>

            <aside className="right-column" key={current?.id || 'empty'}>
              <section className="timeline-card">
                <div className="section-heading">
                  <h3>
                    <CalendarDays size={17} />
                    重要时间
                  </h3>
                  <span>当前事项</span>
                </div>
                {pendingDates.length ? (
                  <div className="timeline">
                    {pendingDates.map((field, index) => (
                      <button
                        key={field.id}
                        className="timeline-item"
                        onClick={() => showSource(field.source)}
                      >
                        <span className={`timeline-dot ${index === 0 ? 'first' : ''}`} />
                        <div>
                          <time>{prettyDate(field.date || '')}</time>
                          <strong>{field.label}</strong>
                          <span>
                            查看来源
                            <ArrowUpRight size={11} />
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="timeline-empty">
                    <CalendarDays size={28} />
                    <p>
                      导入通知后，
                      <br />
                      重要时间会出现在这里。
                    </p>
                  </div>
                )}
                <div className="timeline-footer">
                  <Clock3 size={12} />
                  日期精度以通知原文为准
                </div>
              </section>
              {current && current.documents.length > 0 && tab !== 'chat' && (
                <section className="ask-card">
                  <div className="ask-orbit">
                    <Sparkles size={23} />
                  </div>
                  <h3>通知问答</h3>
                  <p>按原文回答，保留引用。</p>
                  <button onClick={() => setTab('chat')}>
                    开始提问
                    <ArrowRight size={16} />
                  </button>
                </section>
              )}
            </aside>
          </div>
        </main>
      </div>

      {upload && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) setUpload(false);
          }}
        >
          <section
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="upload-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h2 id="upload-title">导入通知</h2>
              </div>
              <button
                className="icon-button"
                aria-label="关闭导入"
                disabled={!!busy}
                onClick={() => setUpload(false)}
              >
                <X size={20} />
              </button>
            </div>
            <form onSubmit={importNotice}>
              <label>
                事项名称
                <input
                  placeholder={attach ? current?.title : '例如：校园创新挑战赛'}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={120}
                  disabled={attach}
                />
              </label>
              {current && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={attach}
                    onChange={(e) => setAttach(e.target.checked)}
                  />
                  关联到当前事项「{current.title}」
                </label>
              )}
              <div className="segmented" aria-label="通知导入方式">
                {(
                  [
                    { id: 'file', label: '上传文件' },
                    { id: 'text', label: '粘贴正文' },
                    { id: 'url', label: '网页链接' },
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={uploadMode === mode.id}
                    disabled={!!busy}
                    className={uploadMode === mode.id ? 'selected' : ''}
                    onClick={() => setUploadMode(mode.id)}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
              {uploadMode === 'file' ? (
                <label
                  className="drop-zone"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    setFile(e.dataTransfer.files[0]);
                  }}
                >
                  <UploadCloud size={34} />
                  <strong>{file ? file.name : '点击选择，或拖入通知文件'}</strong>
                  <span>PDF、PNG、JPEG、TXT · 最大 20 MB · PDF 不限页数</span>
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.txt,.md"
                    onChange={(e) => setFile(e.target.files?.[0])}
                  />
                </label>
              ) : uploadMode === 'url' ? (
                <div className="url-import">
                  <span className="url-import-icon">
                    <Link2 size={26} />
                  </span>
                  <label>
                    通知网页链接
                    <input
                      type="url"
                      inputMode="url"
                      placeholder="https://学校官网/通知详情"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      maxLength={4096}
                      required
                      disabled={!!busy}
                    />
                  </label>
                  <p>读取网页正文，提取日期、材料和资格要求。</p>
                  <small>
                    支持博学谷公开赛道页面；其他网页若无法读取，请粘贴正文。PDF、图片请下载后上传。
                  </small>
                </div>
              ) : (
                <label>
                  通知正文
                  <textarea
                    rows={8}
                    placeholder="将完整通知粘贴到这里，保留日期、材料与资格要求…"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    maxLength={80000}
                  />
                </label>
              )}
              <div className="upload-tip">
                <ShieldCheck size={15} />
                {uploadMode === 'url' ? '保存正文快照和来源链接。' : '保留原文件，支持引用回查。'}
              </div>
              {error && (
                <p className="error-text" role="alert">
                  {error}
                </p>
              )}
              {busy && (
                <p className="processing">
                  <LoaderCircle size={15} className="spin" />
                  {busy}
                </p>
              )}
              <button
                className="button primary full"
                disabled={
                  !!busy ||
                  (uploadMode === 'file'
                    ? !file
                    : uploadMode === 'url'
                      ? !url.trim()
                      : text.trim().length < 10)
                }
              >
                {busy ? '正在整理，请稍候…' : '开始整理通知'}
                <ArrowRight size={16} />
              </button>
            </form>
          </section>
        </div>
      )}

      {source && sourceDoc && (
        <div className="drawer-backdrop" onClick={() => setSource(undefined)}>
          <section
            className="source-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="原文依据"
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <div>
                <h2>通知原文</h2>
              </div>
              <button
                className="icon-button"
                aria-label="关闭原文"
                onClick={() => setSource(undefined)}
              >
                <X size={20} />
              </button>
            </header>
            <div className="source-file">
              <FileText size={19} />
              <strong>{sourceDoc.name}</strong>
            </div>
            {sourceDoc.url && (
              <div className="web-source">
                <a href={sourceDoc.url} target="_blank" rel="noopener noreferrer">
                  <Link2 size={14} />
                  <span>打开原网页</span>
                  <ArrowUpRight size={14} />
                </a>
                <span>{sourceDoc.url}</span>
                {sourceDoc.fetchedAt && (
                  <small>
                    正文快照 ·{' '}
                    {new Date(sourceDoc.fetchedAt).toLocaleString('zh-CN', {
                      timeZone: 'Asia/Shanghai',
                    })}{' '}
                    抓取
                  </small>
                )}
              </div>
            )}
            <div className="source-toolbar">
              <button
                onClick={() =>
                  setSource({ ...source, page: Math.max(1, source.page - 1), quote: '' })
                }
                disabled={source.page <= 1}
              >
                上一页
              </button>
              <span>
                第 {source.page} / {sourceDoc.pages.length} 页
              </span>
              <button
                onClick={() =>
                  setSource({
                    ...source,
                    page: Math.min(sourceDoc.pages.length, source.page + 1),
                    quote: '',
                  })
                }
                disabled={source.page >= sourceDoc.pages.length}
              >
                下一页
              </button>
            </div>
            <div className="segmented">
              <button
                className={sourceView === 'recognized' ? 'selected' : ''}
                onClick={() => setSourceView('recognized')}
              >
                识别正文
              </button>
              <button
                className={sourceView === 'original' ? 'selected' : ''}
                onClick={() => setSourceView('original')}
              >
                {sourceDoc.url ? '网页快照' : '原始文件'}
              </button>
            </div>
            {source.quote && (
              <blockquote>
                <small>本次引用</small>
                {source.quote}
              </blockquote>
            )}
            <div className="source-content">
              {sourceView === 'original' && sourceDoc.mime === 'application/pdf' ? (
                <iframe
                  title="PDF 原始通知"
                  src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}#page=${source.page}`}
                />
              ) : sourceView === 'original' && sourceDoc.mime.startsWith('image/') ? (
                <img
                  alt="通知原始图片"
                  src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}`}
                />
              ) : (
                <pre>{sourceDoc.pages[source.page - 1]}</pre>
              )}
            </div>
            <p className="source-footnote">
              {sourceDoc.url
                ? '导入时的正文快照。网页附件和图片未自动读取。'
                : '识别内容请与原文件核对。'}
            </p>
          </section>
        </div>
      )}

      {editTask && (
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="编辑任务">
            <div className="modal-header">
              <h2>确认这一步</h2>
              <button
                className="icon-button"
                aria-label="关闭任务编辑"
                onClick={() => setEditTask(undefined)}
              >
                <X size={20} />
              </button>
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const task = editTask;
                run('正在保存', async () => {
                  update(
                    await api<Workspace>(`workspaces/${current?.id}/tasks/${task.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({
                        title: task.title,
                        date: task.date,
                        status: task.status,
                        confirmed: true,
                      }),
                    }),
                  );
                  setEditTask(undefined);
                });
              }}
            >
              <label>
                任务内容
                <textarea
                  rows={3}
                  value={editTask.title}
                  onChange={(e) => setEditTask({ ...editTask, title: e.target.value })}
                  required
                  maxLength={600}
                />
              </label>
              <label>
                任务状态
                <select
                  value={editTask.status}
                  onChange={(e) =>
                    setEditTask({ ...editTask, status: e.target.value as Task['status'] })
                  }
                >
                  <option value="todo">待完成</option>
                  <option value="doing">进行中</option>
                  <option value="done">已完成</option>
                </select>
              </label>
              <label>
                准备或截止日期
                <input
                  type="date"
                  value={editTask.date.slice(0, 10)}
                  onChange={(e) => setEditTask({ ...editTask, date: e.target.value })}
                />
              </label>
              {editTask.date.length > 10 && (
                <p className="subtle-note">
                  原日期包含时间 {prettyDate(editTask.date)}。修改日期后按全天任务保存。
                </p>
              )}
              <p className="subtle-note">请核对通知中的节点类型，以及你计划完成准备的日期。</p>
              <button className="button primary full" disabled={!!busy}>
                确认并保存
                <Check size={16} />
              </button>
            </form>
          </section>
        </div>
      )}

      {editField && (
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="核对要求">
            <div className="modal-header">
              <h2>核对通知要求</h2>
              <button
                className="icon-button"
                aria-label="关闭要求编辑"
                onClick={() => setEditField(undefined)}
              >
                <X size={20} />
              </button>
            </div>
            <p className="subtle-note">原文依据</p>
            <blockquote>{editField.source.quote}</blockquote>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                run('正在保存核对结果', async () => {
                  update(
                    await api<Workspace>(`workspaces/${current?.id}/fields/${editField.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ value: editField.value, confirmed: true }),
                    }),
                  );
                  setEditField(undefined);
                });
              }}
            >
              <label>
                确认后的要求
                <textarea
                  rows={5}
                  value={editField.value}
                  onChange={(e) => setEditField({ ...editField, value: e.target.value })}
                  required
                  maxLength={600}
                />
              </label>
              <button className="button primary full" disabled={!!busy}>
                已核对原文，保存
                <Check size={16} />
              </button>
            </form>
          </section>
        </div>
      )}

      {profileDialog && profile && (
        <ProfileDialog
          profile={profile}
          onSaved={setProfile}
          onClose={() => setProfileDialog(false)}
        />
      )}
      {passwordDialog && (
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="修改密码">
            <div className="modal-header">
              <h2>修改密码</h2>
              <button
                className="icon-button"
                aria-label="关闭修改密码"
                onClick={() => setPasswordDialog(false)}
                disabled={!!busy}
              >
                <X size={20} />
              </button>
            </div>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                run('正在更新密码', async () => {
                  await api('auth/change-password', {
                    method: 'POST',
                    body: JSON.stringify({ currentPassword, password: newPassword }),
                  });
                  setPasswordDialog(false);
                  setCurrentPassword('');
                  setNewPassword('');
                  setNotice('密码已更新，其他设备已退出登录。');
                });
              }}
            >
              <label>
                原密码
                <input
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  required
                  maxLength={EXISTING_PASSWORD_MAX_LENGTH}
                />
              </label>
              <label>
                新密码
                <input
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  placeholder={PASSWORD_PLACEHOLDER}
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={PASSWORD_MAX_LENGTH}
                  required
                />
              </label>
              {error && (
                <p role="alert" className="error-text">
                  {error}
                </p>
              )}
              <button className="button primary full" disabled={!!busy}>
                更新密码
                <Check size={16} />
              </button>
            </form>
          </section>
        </div>
      )}
      {deleteTarget && (
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="删除事项">
            <h2>删除这个事项？</h2>
            <p className="subtle-note">
              将删除「{deleteTarget.title}」及其关联通知、待办和问答记录。
            </p>
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            <div className="task-actions">
              <button
                className="button secondary"
                disabled={!!busy}
                onClick={() => setDeleteTarget(undefined)}
              >
                保留事项
              </button>
              <button
                className="button danger"
                disabled={!!busy}
                onClick={() =>
                  run('正在删除', async () => {
                    await api(`workspaces/${deleteTarget.id}`, { method: 'DELETE' });
                    setDeleteTarget(undefined);
                    setSource(undefined);
                    await load();
                  })
                }
              >
                删除事项
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
