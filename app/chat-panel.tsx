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
// 复用步骤列表展示当前进度与已保存处理记录。
function Steps({ steps, running = false }: { steps: WorkflowStep[]; running?: boolean }) {
  // 没有实际步骤时不显示空记录框。
  if (!steps.length) return null;
  // 旧记录可能只有失败步骤，不能把失败概括为“0 步完成”。
  const completed = steps.filter((step) => step.status === 'done').length;
  const failed = steps.some((step) => step.status === 'error');
  return (
    <details className="workflow-trace" open={running || undefined}>
      <summary>
        <Sparkles size={13} />
        {running
          ? '正在核对通知'
          : failed && !completed
            ? '处理记录 · 回答未完成'
            : `处理记录 · ${completed} 步完成${failed ? '，回答未完成' : ''}`}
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
// 流式正文变化时尽量复用已有消息，减少长历史重复渲染。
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
      <div className="message-bubble">
        <small>{message.role === 'user' ? '你的问题' : '通知答复'}</small>
        {message.steps && <Steps steps={message.steps} />}
        <p>{message.text}</p>
        {/* 引用按钮编号与回答正文一致，点击回查对应文档页。 */}
        {!!message.sources?.length && (
          <div className="citations">
            {message.sources.map((source, i) => (
              <button key={i} onClick={() => onSource(source)}>
                [{i + 1}] {source.name} · 第 {source.page} 页
                <ArrowUpRight size={11} />
              </button>
            ))}
          </div>
        )}
        {/* 建议先作为草稿展示，用户点击加入待办后才由服务器写入清单。 */}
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
              className={`button small ${message.adopted ? 'adopted-btn' : 'secondary'}`}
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
  // 当前输入框内容在请求失败后恢复，便于重试。
  const [question, setQuestion] = useState('');
  // 请求期间暂存当前问题，只有最终结果到达后才转成历史消息。
  const [pending, setPending] = useState('');
  // 暂存本次逐步到达的正文，不直接写入历史。
  const [text, setText] = useState('');
  // 保存当前请求的工具处理进度。
  const [steps, setSteps] = useState<WorkflowStep[]>([]);
  // 回答期间显示停止按钮并禁止重复提问。
  const [busy, setBusy] = useState(false);
  // 加入待办期间禁用重复采用。
  const [adopting, setAdopting] = useState(false);
  // 显示请求中断、来源校验失败等可重试错误。
  const [error, setError] = useState('');
  // 保存当前生成请求控制器，供停止按钮和卸载清理调用。
  const abort = useRef<AbortController | null>(null);
  // 消息滚动容器用于判断用户是否正在查看旧记录。
  const messages = useRef<HTMLDivElement>(null);
  // 末尾锚点用于新内容到达时滚动定位。
  const bottom = useRef<HTMLDivElement>(null);
  // 离开当前问答组件时取消未完成请求。
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    // 取得实际消息容器，检查当前滚动位置。
    const box = messages.current;
    // 用户向上阅读超过一百四十像素时不强行拉到底部。
    if (box && box.scrollHeight - box.scrollTop - box.clientHeight > 140) return;
    // 在下一帧布局完成后滚动，避免每块内容同步触发布局。
    const frame = requestAnimationFrame(() => bottom.current?.scrollIntoView({ block: 'nearest' }));
    // 依赖更新或卸载后取消尚未执行的滚动回调。
    return () => cancelAnimationFrame(frame);
  }, [workspace.messages.length, text, steps]);
  // 手动输入与快捷问题共用提问流程。
  async function ask(value?: string) {
    // 快捷问题优先，否则读取输入框，统一去除首尾空白。
    const query = (value || question).trim();
    // 空问题和重复提交不发起网络请求。
    if (!query || busy) return;
    // 每次提问使用独立控制器，不能沿用已取消请求。
    const controller = new AbortController();
    // 把控制器暴露给停止按钮。
    abort.current = controller;
    // 开始回答，界面转为等待与可停止状态。
    setBusy(true);
    // 新操作开始前清除上一次错误。
    setError('');
    // 问题先显示在待回答消息中，输入框清空。
    setQuestion('');
    // 显示这次正在处理的问题。
    setPending(query);
    // 清空上一轮临时正文，避免混入新回答。
    setText('');
    // 每次请求只展示自己的处理步骤。
    setSteps([]);
    // 必须收到最终 result 才能认为回答成功，连接结束本身不代表完成。
    let complete = false;
    try {
      // 请求固定当前事项的流式问答接口，不传入其他用户标识。
      const response = await fetch(`/api/workspaces/${workspace.id}/ask?stream=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: query }),
        signal: controller.signal,
      });
      if (!response.ok) {
        // 登录失效时通知根组件卸载当前账号界面。
        if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
        // 读取服务器结构化结果或错误。
        const result = await response.json();
        throw new Error(result.error || '提问失败，请重试');
      }
      // 没有响应流时立即提示重试，不保持无限等待。
      if (!response.body) throw new Error('未建立回答连接，请重试');
      // 按完整 SSE 事件读取，正确处理跨块中文和 JSON。
      for await (const data of eventData(response.body)) {
        // 事件内容统一解析为结构化状态、增量或最终结果。
        const event = JSON.parse(data);
        // 步骤按 ID 更新，完成状态替换同一步骤的运行中状态。
        if (event.type === 'step')
          setSteps((previous) =>
            previous.some((step) => step.id === event.step.id)
              ? previous.map((step) => (step.id === event.step.id ? event.step : step))
              : [...previous, event.step],
          );
        // 增量事件携带累计正文，直接替换显示以避免重复拼接。
        if (event.type === 'delta') setText(event.text);
        // 服务端明确报错时进入统一失败处理。
        if (event.type === 'error') throw new Error(event.message);
        // 仅最终结果已在服务器完成引用校验并持久化。
        if (event.type === 'result') {
          // 记录已收到完整结果，后续正常断流不再视为错误。
          complete = true;
          // 清理临时问题，改由服务器历史消息显示。
          setPending('');
          // 清空上一轮临时正文，避免混入新回答。
          setText('');
          // 每次请求只展示自己的处理步骤。
          setSteps([]);
          // 以完整服务器事项替换历史，不自行拼造已保存回答。
          onWorkspace(event.workspace);
        }
      }
      // 网络提前结束时明确说明本次结果尚未保存。
      if (!complete) throw new Error('回答连接中断，尚未保存，请重试');
    } catch (reason) {
      if (controller.signal.aborted) setError('已停止，未保存本次回答。');
      else setError(reason instanceof Error ? reason.message : '回答未完成，请重试');
      // 失败或停止后恢复原问题，用户可修改或重新发送。
      setQuestion(query);
      // 清理临时问题，改由服务器历史消息显示。
      setPending('');
      // 清空上一轮临时正文，避免混入新回答。
      setText('');
      // 每次请求只展示自己的处理步骤。
      setSteps([]);
    } finally {
      // 所有结束路径都恢复提问状态。
      setBusy(false);
      // 清掉已结束的控制器，避免停止按钮影响后续请求。
      abort.current = null;
    }
  }
  // 采用操作固定当前事项 ID，并复用函数引用减少历史消息重渲染。
  const adopt = useCallback(
    async (messageId: string) => {
      // 开始采用草稿，暂时禁用相关按钮。
      setAdopting(true);
      // 新操作开始前清除上一次错误。
      setError('');
      try {
        // 只提交已保存消息 ID，实际建议和去重由服务器重新检查。
        const response = await fetch(`/api/workspaces/${workspace.id}/adopt-plan`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messageId }),
        });
        // 读取服务器结构化结果或错误。
        const result = await response.json();
        // 失败不在页面先行添加任务，防止显示未保存数据。
        if (!response.ok) throw new Error(result.error || '加入失败，请重试');
        // 采用成功后使用服务器返回的最新清单。
        onWorkspace(result);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : '加入失败，请重试');
      } finally {
        // 无论结果如何都结束采用等待。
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
        {/* 快捷问题只是填入真实提问流程，不提供预制答案。 */}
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
      {/* 历史只来自当前事项，未完成回答使用独立临时状态展示。 */}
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
        {/* 当前生成中的问题和正文尚未视为已保存历史。 */}
        {pending && (
          <>
            <article className="message user">
              <span className="message-avatar">我</span>
              <div className="message-bubble">
                <small>你的问题</small>
                <p>{pending}</p>
              </div>
            </article>
            <article className="message assistant">
              <span className="message-avatar">
                <Sparkles size={15} />
              </span>
              <div className="message-bubble">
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
      {/* 取消和中断明确提示未保存，用户可以恢复原问题重试。 */}
      {error && (
        <div className="chat-error" role="alert">
          <AlertCircle size={15} />
          {error}
        </div>
      )}
      <form
        className="question-form"
        onSubmit={(event) => {
          // 表单提交改走异步提问，不刷新整个工作台。
          event.preventDefault();
          // 按钮提交和回车提交都进入相同提问入口。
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
        {/* 回答中提供停止按钮，停止会取消当前网络请求而不是只隐藏动画。 */}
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
