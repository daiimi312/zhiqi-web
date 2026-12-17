'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { LoaderCircle, Send } from 'lucide-react';

type Turn = { role: 'user' | 'assistant'; text: string };

const suggestions = [
  '我现在可以查看多少支队伍？',
  '各队报名了哪些赛项？',
  '今天和明天有哪些截止？',
  '还有哪些材料待交或待审核？',
];

export default function TeacherAssistant() {
  const [history, setHistory] = useState<Turn[]>([]);
  const [question, setQuestion] = useState('');
  const [error, setError] = useState('');
  const [lastQuestion, setLastQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function ask(value: string) {
    const text = value.trim();
    if (!text || controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setBusy(true);
    setError('');
    setLastQuestion(text);
    setQuestion('');
    try {
      const response = await fetch('/api/teacher/ask', {
        method: 'POST',
        signal: active.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: text,
          history: history.slice(-12).map((turn) => ({ ...turn, text: turn.text.slice(0, 8000) })),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '提问失败，请稍后重试');
      if (!active.signal.aborted)
        setHistory((current) => [
          ...current,
          { role: 'user', text },
          { role: 'assistant', text: data.answer },
        ]);
    } catch (reason) {
      if (!active.signal.aborted)
        setError(reason instanceof Error ? reason.message : '提问失败，请稍后重试');
    } finally {
      if (controller.current === active) {
        controller.current = null;
        setBusy(false);
      }
    }
  }

  function clear() {
    controller.current?.abort();
    controller.current = null;
    setBusy(false);
    setHistory([]);
    setQuestion('');
    setLastQuestion('');
    setError('');
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void ask(question);
  }

  return (
    <section className="teacher-card teacher-workbench-form">
      <div className="teacher-card-head">
        <h2>提问</h2>
        <button
          type="button"
          className="button secondary small"
          onClick={clear}
          disabled={!history.length && !lastQuestion && !question}
        >
          清空对话
        </button>
      </div>
      <div className="teacher-workbench-actions">
        {suggestions.map((item) => (
          <button
            type="button"
            className="button secondary small"
            key={item}
            disabled={busy}
            onClick={() => void ask(item)}
          >
            {item}
          </button>
        ))}
      </div>
      <div role="log" aria-label="对话历史" className="teacher-assistant-log">
        {history.map((turn, index) => (
          <article key={index} className="teacher-subcard">
            <strong>{turn.role === 'user' ? '你' : '教师 AI 助手'}</strong>
            <p>{turn.text}</p>
          </article>
        ))}
        {busy && (
          <p role="status">
            <LoaderCircle size={15} className="spin" /> 正在回答…
          </p>
        )}
      </div>
      {error && (
        <div className="alert error">
          <p role="alert">
            「{lastQuestion}」{error}
          </p>
          <button
            type="button"
            className="button secondary small"
            onClick={() => void ask(lastQuestion)}
          >
            重试
          </button>
        </div>
      )}
      <form className="teacher-workbench-form" onSubmit={submit}>
        <label className="teacher-field">
          <span>你的问题</span>
          <textarea
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            maxLength={1000}
            rows={3}
            placeholder="输入队伍、赛事、通知、材料或其他问题"
          />
        </label>
        <div className="teacher-workbench-actions">
          <button type="submit" className="button primary" disabled={busy || !question.trim()}>
            <Send size={15} />
            发送
          </button>
        </div>
      </form>
    </section>
  );
}
