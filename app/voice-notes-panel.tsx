'use client';

import { useEffect, useRef, useState } from 'react';
import { Mic, Square, UploadCloud } from 'lucide-react';
import type { P1Workspace, VoiceNote } from './v2-types';

const statusLabels = {
  pending: '待转写',
  transcribing: '转写中',
  ready: '已完成',
  failed: '转写失败',
};
const recorderFormats = [
  ['audio/webm;codecs=opus', 'webm'],
  ['audio/mp4', 'm4a'],
  ['audio/ogg;codecs=opus', 'ogg'],
] as const;
const timeLabel = (milliseconds: number) => {
  const seconds = Math.floor(milliseconds / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
};
const requestError = (error: unknown) =>
  error instanceof Error ? error.message : '操作未完成，请重试';

export default function VoiceNotesPanel({
  workspaceId,
  canManage,
  onApplied,
}: {
  workspaceId: string;
  canManage: boolean;
  onApplied: (workspace: P1Workspace) => void;
}) {
  const base = `/api/workspaces/${encodeURIComponent(workspaceId)}/voice-notes`;
  const [notes, setNotes] = useState<VoiceNote[]>([]);
  const [uploadLimitBytes, setUploadLimitBytes] = useState(20 * 1024 * 1024);
  const uploadLimitMiB = Math.max(1, Math.round(uploadLimitBytes / 1024 / 1024));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<{ file: File; durationMs?: number }>();
  const [recording, setRecording] = useState<'permission' | 'recording' | 'stopping'>();
  const [elapsed, setElapsed] = useState(0);
  const [edit, setEdit] = useState<{ id: string; title: string; transcript: string }>();
  const [playError, setPlayError] = useState('');
  const lifecycle = useRef<AbortController | null>(null);
  const wakePoll = useRef<(() => void) | null>(null);
  const revision = useRef(0);
  const media = useRef<{ recorder: MediaRecorder; stream: MediaStream } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function instruction<T>(url: string, signal: AbortSignal, init?: RequestInit) {
    const response = await fetch(url, { ...init, signal });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      if (!signal.aborted && (response.status === 401 || (response.status === 404 && url === base)))
        setNotes([]);
      throw new Error(payload?.error || '无法读取会议速记，请重试');
    }
    return payload as T;
  }

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    let polling = false;
    async function poll(initial = false) {
      if (controller.signal.aborted || polling) return;
      polling = true;
      const version = revision.current;
      let delay = 2500;
      try {
        const response = await fetch(base, { signal: controller.signal });
        const result = await response.json();
        if (controller.signal.aborted) return;
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status)) {
            setNotes([]);
            setEdit(undefined);
            delay = 0;
          }
          throw new Error(result.error || '无法读取会议速记，请重试');
        }
        if (version === revision.current) {
          setNotes(result.notes);
          if (typeof result.uploadLimitBytes === 'number' && result.uploadLimitBytes > 0)
            setUploadLimitBytes(result.uploadLimitBytes);
        }
        // 低频刷新空闲列表，其他成员新建的速记也会出现。
        delay = result.notes.some(
          (note: VoiceNote) => note.status === 'pending' || note.status === 'transcribing',
        )
          ? 2500
          : 10000;
        if (version !== revision.current) delay = 2500;
      } catch (reason) {
        if (!controller.signal.aborted) setError(requestError(reason));
      } finally {
        polling = false;
        if (!controller.signal.aborted) {
          if (initial) setLoading(false);
          if (delay) timer = setTimeout(poll, delay);
        }
      }
    }
    // 执行动作立刻重排下次轮询，避免空闲间隔延迟更新。
    wakePoll.current = () => {
      if (!polling) {
        clearTimeout(timer);
        timer = setTimeout(poll, 2500);
      }
    };
    void poll(true);
    return () => {
      controller.abort();
      clearTimeout(timer);
      wakePoll.current = null;
      if (media.current) {
        const { recorder, stream } = media.current;
        recorder.onstop = null;
        if (recorder.state !== 'inactive') recorder.stop();
        stream.getTracks().forEach((track) => track.stop());
        media.current = null;
      }
    };
  }, [base]);

  useEffect(() => {
    if (recording !== 'recording') return;
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Date.now() - started), 250);
    return () => clearInterval(timer);
  }, [recording]);

  function remember(note: VoiceNote) {
    setNotes((current) =>
      current.some((entry) => entry.id === note.id)
        ? current.map((entry) => (entry.id === note.id ? note : entry))
        : [note, ...current],
    );
  }

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    const signal = lifecycle.current?.signal;
    if (!signal || signal.aborted || busy) return;
    revision.current++;
    setBusy(true);
    setError('');
    setWarning('');
    try {
      await action(signal);
    } catch (reason) {
      if (!signal.aborted) setError(requestError(reason));
    } finally {
      revision.current++;
      if (!signal.aborted) {
        setBusy(false);
        wakePoll.current?.();
      }
    }
  }

  async function startRecording() {
    const signal = lifecycle.current?.signal;
    if (!signal || recording) return;
    const format =
      typeof MediaRecorder === 'undefined'
        ? undefined
        : recorderFormats.find(([mime]) => MediaRecorder.isTypeSupported(mime));
    if (!format || !navigator.mediaDevices?.getUserMedia) {
      setError('当前浏览器不支持录音，请选择音频文件上传。');
      return;
    }
    setRecording('permission');
    setError('');
    const limitBytes = uploadLimitBytes;
    const limitMiB = uploadLimitMiB;
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (signal.aborted) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const recorder = new MediaRecorder(stream, {
        mimeType: format[0],
        audioBitsPerSecond: 64000,
      });
      const chunks: Blob[] = [];
      const started = Date.now();
      let size = 0;
      let failed = false;
      recorder.ondataavailable = ({ data }) => {
        if (!data.size || failed || signal.aborted) return;
        size += data.size;
        if (size > limitBytes) {
          failed = true;
          setError(`录音超过 ${limitMiB} MiB，请分段录制。`);
          if (recorder.state !== 'inactive') recorder.stop();
        } else chunks.push(data);
      };
      recorder.onerror = () => {
        failed = true;
        if (!signal.aborted) setError('录音已中断，请重试或选择音频文件。');
      };
      recorder.onstop = () => {
        recorder.stream.getTracks().forEach((track) => track.stop());
        media.current = null;
        if (signal.aborted) return;
        setRecording(undefined);
        if (!failed && size) {
          setFile({
            file: new File(chunks, `meeting.${format[1]}`, { type: recorder.mimeType }),
            durationMs: Math.max(1, Date.now() - started),
          });
          if (input.current) input.current.value = '';
        } else if (!failed) setError('没有录到声音，请重试。');
      };
      recorder.start(1000);
      media.current = { recorder, stream };
      setElapsed(0);
      setRecording('recording');
    } catch (reason) {
      stream?.getTracks().forEach((track) => track.stop());
      if (signal.aborted) return;
      setRecording(undefined);
      setError(
        reason instanceof DOMException && reason.name === 'NotAllowedError'
          ? '麦克风权限未开启，请在浏览器设置中允许，或选择音频文件。'
          : '无法开始录音，请检查麦克风或选择音频文件。',
      );
    }
  }

  function json(method: string, body: object): RequestInit {
    return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }
  const noteUrl = (id: string) => `${base}/${encodeURIComponent(id)}`;

  return (
    <div className="panel-body voice-notes" role="tabpanel" aria-label="录音速记">
      <div className="task-toolbar">
        <div>
          <h3>录音速记</h3>
          <p>会议口述可补进事项要求，作为会议补充来源。与官方通知有冲突时请人工确认。</p>
        </div>
      </div>
      {canManage && (
        <form
          className="voice-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!file || recording) return;
            void perform(async (signal) => {
              const form = new FormData();
              form.set('file', file.file);
              if (title.trim()) form.set('title', title.trim());
              if (file.durationMs) form.set('durationMs', String(file.durationMs));
              const result = await instruction<{ note: VoiceNote }>(base, signal, {
                method: 'POST',
                body: form,
              });
              if (signal.aborted) return;
              remember(result.note);
              setFile(undefined);
              setTitle('');
              if (input.current) input.current.value = '';
            });
          }}
        >
          <label>
            会议标题
            <input
              value={title}
              maxLength={100}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="未命名会议"
            />
          </label>
          <label>
            选择录音文件
            <input
              ref={input}
              type="file"
              accept=".wav,.mp3,.m4a,.webm,.ogg,.flac"
              disabled={busy || Boolean(recording)}
              onChange={(event) => {
                const chosen = event.target.files?.[0];
                setError('');
                if (chosen && chosen.size > uploadLimitBytes) {
                  setError(`录音超过 ${uploadLimitMiB} MiB，请分段上传。`);
                  event.target.value = '';
                  setFile(undefined);
                } else setFile(chosen ? { file: chosen } : undefined);
              }}
            />
          </label>
          <small>
            支持 WAV、MP3、M4A、WebM、OGG、FLAC。Qwen3-ASR-Flash 协议单份上限 10 MiB，OpenAI
            兼容转写协议单份上限 20 MiB；超过时按当前已配置协议提示具体上限。
          </small>
          <div className="voice-actions">
            {recording === 'recording' ? (
              <button
                type="button"
                className="button secondary small"
                onClick={() => {
                  setRecording('stopping');
                  media.current?.recorder.stop();
                }}
              >
                <Square size={15} />
                停止录音 {timeLabel(elapsed)}
              </button>
            ) : (
              <button
                type="button"
                className="button secondary small"
                disabled={busy || Boolean(recording)}
                onClick={() => void startRecording()}
              >
                <Mic size={15} />
                {recording === 'permission'
                  ? '等待麦克风权限'
                  : recording === 'stopping'
                    ? '正在结束录音'
                    : '开始录音'}
              </button>
            )}
            <button
              type="submit"
              className="button primary small"
              disabled={!file || busy || Boolean(recording)}
            >
              <UploadCloud size={15} />
              上传并转写
            </button>
            {file && (
              <small>
                {file.file.name} · {(file.file.size / 1024 / 1024).toFixed(2)} MiB
              </small>
            )}
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {warning && (
        <p role="status" className="voice-warning">
          {warning}
        </p>
      )}
      {loading ? (
        <p className="small-empty">正在读取速记…</p>
      ) : (
        !notes.length && !error && <p className="small-empty">这个事项还没有会议速记。</p>
      )}
      {notes.map((note) => {
        const pending = note.status === 'pending' || note.status === 'transcribing';
        const editable = canManage && !note.appliedDocumentId;
        const editing = editable && edit?.id === note.id ? edit : undefined;
        return (
          <article key={note.id} className="voice-note-card">
            <div className="task-toolbar">
              <div>
                <h4>{note.title}</h4>
                <small>
                  {new Date(note.createdAt).toLocaleString('zh-CN')} ·{' '}
                  {(note.size / 1024 / 1024).toFixed(2)} MiB
                  {note.durationMs ? ` · ${timeLabel(note.durationMs)}` : ''}
                </small>
              </div>
              <strong>{note.appliedDocumentId ? '已并入要求' : statusLabels[note.status]}</strong>
            </div>
            <audio
              controls
              preload="none"
              src={`${noteUrl(note.id)}/audio`}
              aria-label={`${note.title}的录音`}
              onPlay={() => setPlayError('')}
              onError={() => setPlayError(note.id)}
            />
            {playError === note.id && (
              <p className="error-text">无法播放录音，请确认网络与事项访问权限。</p>
            )}
            {note.error && <p className="error-text">{note.error}</p>}
            {editing ? (
              <div className="voice-form">
                <label>
                  编辑标题
                  <input
                    maxLength={100}
                    value={editing.title}
                    onChange={(event) => setEdit({ ...editing, title: event.target.value })}
                  />
                </label>
                <label>
                  编辑速记
                  <textarea
                    rows={7}
                    maxLength={80000}
                    value={editing.transcript}
                    onChange={(event) => setEdit({ ...editing, transcript: event.target.value })}
                  />
                </label>
              </div>
            ) : (
              note.transcript && <p className="voice-transcript">{note.transcript}</p>
            )}
            {note.appliedDocumentId && <small>已并入的速记随事项保留。</small>}
            {editable && (
              <div className="voice-actions">
                {note.status === 'ready' && (
                  <>
                    {editing ? (
                      <>
                        <button
                          className="button secondary small"
                          disabled={busy || !editing.title.trim() || !editing.transcript.trim()}
                          onClick={() =>
                            void perform(async (signal) => {
                              const { note: saved } = await instruction<{ note: VoiceNote }>(
                                noteUrl(note.id),
                                signal,
                                json('PATCH', {
                                  title: editing.title,
                                  transcript: editing.transcript,
                                }),
                              );
                              if (!signal.aborted) {
                                remember(saved);
                                setEdit(undefined);
                              }
                            })
                          }
                        >
                          保存速记
                        </button>
                        <button
                          className="button secondary small"
                          disabled={busy}
                          onClick={() => setEdit(undefined)}
                        >
                          取消编辑
                        </button>
                      </>
                    ) : (
                      <button
                        className="button secondary small"
                        disabled={busy}
                        onClick={() =>
                          setEdit({
                            id: note.id,
                            title: note.title,
                            transcript: note.transcript ?? '',
                          })
                        }
                      >
                        编辑速记
                      </button>
                    )}
                    <button
                      className="button primary small"
                      disabled={busy || Boolean(editing)}
                      title={editing ? '请先保存或取消编辑' : undefined}
                      onClick={() =>
                        void perform(async (signal) => {
                          const result = await instruction<{
                            note: VoiceNote;
                            workspace: P1Workspace;
                            warning?: string;
                          }>(`${noteUrl(note.id)}/apply`, signal, json('POST', {}));
                          if (!signal.aborted) {
                            remember(result.note);
                            onApplied(result.workspace);
                            setWarning(result.warning ?? '');
                          }
                        })
                      }
                    >
                      补进纸面要求
                    </button>
                  </>
                )}
                {note.status === 'failed' && (
                  <button
                    className="button secondary small"
                    disabled={busy}
                    onClick={() =>
                      void perform(async (signal) => {
                        const { note: retried } = await instruction<{ note: VoiceNote }>(
                          `${noteUrl(note.id)}/retry`,
                          signal,
                          { method: 'POST' },
                        );
                        if (!signal.aborted) remember(retried);
                      })
                    }
                  >
                    重试转写
                  </button>
                )}
                <button
                  className="button secondary small"
                  disabled={busy}
                  onClick={() => {
                    if (!window.confirm('确定删除这条速记及录音？')) return;
                    void perform(async (signal) => {
                      await instruction(noteUrl(note.id), signal, { method: 'DELETE' });
                      if (!signal.aborted) {
                        setNotes((current) => current.filter((entry) => entry.id !== note.id));
                        if (edit?.id === note.id) setEdit(undefined);
                      }
                    });
                  }}
                >
                  删除速记
                </button>
                {pending && <small>转写完成后会自动更新。</small>}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
