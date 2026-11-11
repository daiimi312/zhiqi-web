export async function* eventData(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader(); const decoder = new TextDecoder();
  let buffer = '', data: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, ''); buffer = buffer.slice(newline + 1);
        if (!line) { if (data.length) { yield data.join('\n'); data = []; } }
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (buffer.length > 1024 * 1024) throw new Error('流式事件超过大小限制');
      if (done) { if (buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart()); if (data.length) yield data.join('\n'); break; }
    }
  } finally { reader.releaseLock(); }
}

export function partialAnswer(json: string): string {
  const match = /"answer"\s*:\s*"/.exec(json); if (!match) return '';
  const start = match.index + match[0].length; let end = start, escaped = false;
  for (; end < json.length; end++) {
    const char = json[end];
    if (!escaped && char === '"') break;
    if (char === '\\' && !escaped) escaped = true; else escaped = false;
  }
  let encoded = json.slice(start, end);
  for (let i = 0; i <= 6; i++, encoded = encoded.slice(0, -1)) {
    try { return JSON.parse('"' + encoded + '"') as string; } catch { /* A token can split an escape sequence. */ }
  }
  return '';
}
