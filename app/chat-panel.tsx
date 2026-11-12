'use client';

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCheck,
  Circle,
  LoaderCircle,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
} from 'lucide-react';
import { eventData } from '@/lib/events';
import type { Message, Source, WorkflowStep, Workspace } from '@/lib/types';

type Props = {
  workspace: Workspace;
  onWorkspace: (workspace: Workspace) => void;
  onSource: (source: Source) => void;
};
function Steps({ steps, running = false }: { steps: WorkflowStep[]; running?: boolean }) {
  if (!steps.length) return null;
  return (
    <details className="workflow-trace" open={running || undefined}>
      <summary>
        <Sparkles size={13} />
        {running
          ? '正在核对通知'
          : `处理记录 · ${steps.filter((step) => step.status === 'done').length} 步完成`}
      </summary>
      <ol>
        {steps.map((step) => (
          <li key={step.id} className={step.status}>
            {step.status === 'running' ? (
              <LoaderCircle size={13} className="spin" />
            ) : step.status === 'done' ? (
              <Check size={13} />
            ) : (
              <AlertCircle size={13} />
            )}
            <span>
              <strong>{step.label}</strong>
              {step.detail && <small>{step.detail}</small>}
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
const HistoryMessage = memo(function HistoryMessage({
  message,
  onSource,
  onAdopt,
  disabled,
}: {
  message: Message;
  onSource: Props['onSource'];
  onAdopt: (id: string) => void;
  disabled: boolean;
}) {
  return (
    <article className={`message ${message.role}`}>
      <span className="message-avatar">
        {message.role === 'user' ? '我' : <Sparkles size={15} />}
      </span>
      <div>
        <small>{message.role === 'user' ? '你的问题' : '通知答复'}</small>
        {message.steps && <Steps steps={message.steps} />}
        <p>{message.text}</p>
        {!!message.sources?.length && (
          <div className="citations">
            {message.sources.map((source, i) => (
              <button key={i} onClick={() => onSource(source)}>
                [{i + 1}] {source.name} · 第 {source.page} 页<ArrowUpRight size={11} />
              </button>
            ))}
          </div>
        )}
        {!!message.proposals?.length && (
          <section className="action-proposals">
            <h4>
              <CheckCheck size={15} />
              待办草稿
            </h4>
            <p>加入后请核对并确认日期。</p>
            <ul>
              {message.proposals.map((task) => (
                <li key={task.id}>
                  <Circle size={13} />
                  <div>
                    <strong>{task.title}</strong>
                    <small>
                      {task.date ? task.date.slice(0, 10).replaceAll('-', '.') : '日期待确认'} ·{' '}
                      {task.suggested ? '建议准备日期' : '通知中的时间'}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
            <button
              className="button secondary small"
              disabled={disabled || message.adopted}
              onClick={() => onAdopt(message.id)}
            >
              {message.adopted ? '已收进清单' : '加入待办'}
              <CheckCheck size={14} />
            </button>
          </section>
        )}
      </div>
    </article>
  );
});

/**
 * 管理单个事项的流式问答。切换事项或离开页面时中断旧请求，正文分块到达时增量显示。
 * 只有收到完整 result 才替换持久化会话；中断或错误时保留问题，允许用户重试。
 */
export default function ChatPanel({ workspace, onWorkspace, onSource }: Props) {
  const [question, setQuestion] = useState('');
  const [pending, setPending] = useState('');
  const [text, setText] = useState('');
  const [steps, setSteps] = useState<WorkflowStep[]>([]);
  const [busy, setBusy] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);
  const messages = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const box = messages.current;
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight > 140) return;
    const frame = requestAnimationFrame(() => bottom.current?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [workspace.messages.length, text, steps]);
  async function ask(value?: string) {
    const query = (value || question).trim();
    if (!query || busy) return;
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setError('');
    setQuestion('');
    setPending(query);
    setText('');
    setSteps([]);
    let complete = false;
    try {
      const response = await fetch(`/api/workspaces/${workspace.id}/ask?stream=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: query }),
        signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
        const result = await response.json();
        throw new Error(result.error || '提问失败，请重试');
      }
      if (!response.body) throw new Error('未建立回答连接，请重试');
      for await (const data of eventData(response.body)) {
        const event = JSON.parse(data);
        if (event.type === 'step')
          setSteps((previous) =>
            previous.some((step) => step.id === event.step.id)
              ? previous.map((step) => (step.id === event.step.id ? event.step : step))
              : [...previous, event.step],
          );
        if (event.type === 'delta') setText(event.text);
        if (event.type === 'error') throw new Error(event.message);
        if (event.type === 'result') {
          complete = true;
          setPending('');
          setText('');
          setSteps([]);
          onWorkspace(event.workspace);
        }
      }
      if (!complete) throw new Error('回答连接中断，尚未保存，请重试');
    } catch (reason) {
      if (controller.signal.aborted) setError('已停止，未保存本次回答。');
      else setError(reason instanceof Error ? reason.message : '回答未完成，请重试');
      setQuestion(query);
      setPending('');
      setText('');
      setSteps([]);
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }
  const adopt = useCallback(
    async (messageId: string) => {
      setAdopting(true);
      setError('');
      try {
        const response = await fetch(`/api/workspaces/${workspace.id}/adopt-plan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '加入失败，请重试');
        onWorkspace(result);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : '加入失败，请重试');
      } finally {
        setAdopting(false);
      }
    },
    [workspace.id, onWorkspace],
  );

  return (
    <div className="chat-panel">
      <div className="chat-intro">
        <span className="chat-symbol">
          <Sparkles size={22} />
        </span>
        <h3>通知问答</h3>
        <p>核对原文，生成待办。</p>
        <div className="prompt-chips">
          {['报名和提交分别何时截止？', '核对通知日期并给我准备计划', '视频有什么具体要求？'].map(
            (query) => (
              <button key={query} onClick={() => ask(query)} disabled={busy}>
                {query}
                <ArrowUpRight size={12} />
              </button>
            ),
          )}
        </div>
      </div>
      <div className="messages" ref={messages}>
        {workspace.messages.map((message) => (
          <HistoryMessage
            key={message.id}
            message={message}
            onSource={onSource}
            onAdopt={adopt}
            disabled={busy || adopting}
          />
        ))}
        {pending && (
          <>
            <article className="message user">
              <span className="message-avatar">我</span>
              <div>
                <small>你的问题</small>
                <p>{pending}</p>
              </div>
            </article>
            <article className="message assistant">
              <span className="message-avatar">
                <Sparkles size={15} />
              </span>
              <div>
                <small>
                  <LoaderCircle size={11} className="spin" /> 正在回答
                </small>
                <Steps steps={steps} running />
                {text ? (
                  <p className="streaming-answer">{text}</p>
                ) : (
                  <p className="stream-placeholder">正在检索通知…</p>
                )}
              </div>
            </article>
          </>
        )}
        <div ref={bottom} />
      </div>
      {error && (
        <div className="chat-error" role="alert">
          <AlertCircle size={15} />
          {error}
        </div>
      )}
      <form
        className="question-form"
        onSubmit={(event) => {
          event.preventDefault();
          ask();
        }}
      >
        <input
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="问问报名条件、材料要求或准备计划…"
          maxLength={1500}
          aria-label="输入通知问题"
          disabled={busy}
        />
        {busy ? (
          <button
            type="button"
            className="send-button"
            aria-label="停止回答"
            onClick={() => abort.current?.abort()}
          >
            <Square size={15} />
          </button>
        ) : (
          <button
            className="send-button"
            disabled={!question.trim() || adopting}
            aria-label="发送问题"
          >
            <Send size={17} />
          </button>
        )}
      </form>
      <span className="chat-disclaimer">
        <ShieldCheck size={11} />
        关键结论请核对原文，待办需确认。
      </span>
    </div>
  );
}
