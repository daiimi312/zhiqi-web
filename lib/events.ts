/**
 * 逐块解码 SSE，支持跨网络块的 UTF-8 字符、CRLF 和多行 data。
 * 限制单个残留事件大小，读取结束或异常时释放流读取锁。
 */
export async function* eventData(body: ReadableStream<Uint8Array>) {
  // 取得网络响应流读取器，后续逐块消费并在退出时释放。
  const reader = body.getReader();
  // 使用可跨分块解码的 UTF-8 解码器，避免中文字符被拆坏。
  const decoder = new TextDecoder();
  // buffer 保存尚未形成完整行的尾部，data 保存当前事件的数据行。
  let buffer = '',
    data: string[] = [];
  try {
    while (true) {
      // 等待下一块字节，同时获取网络流是否结束。
      const { value, done } = await reader.read();
      // 普通分块保留未完整字符，流结束时清空解码器内部尾部。
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // 记录当前缓冲中下一个换行的位置。
      let newline: number;
      // 一次网络分块可能含多个事件行，需要逐行处理。
      while ((newline = buffer.indexOf('\n')) >= 0) {
        // 取出完整行并兼容 Windows 风格的回车换行。
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        // 已处理的行从缓冲移除，只保留未处理尾部。
        buffer = buffer.slice(newline + 1);
        // SSE 空行表示当前事件结束。
        if (!line) {
          if (data.length) {
            // 多条 data 行按规范合并后向调用方产出一个事件。
            yield data.join('\n');
            // 清空已产出的事件内容，准备收集下一个事件。
            data = [];
          }
        } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      // 限制没有换行的残留数据大小，避免异常响应无限占用内存。
      if (buffer.length > 1024 * 1024) throw new Error('流式事件超过大小限制');
      // 连接结束后仍需处理最后一个没有空行结尾的事件。
      if (done) {
        if (buffer.startsWith('data:')) data.push(buffer.slice(5).trimStart());
        if (data.length) yield data.join('\n');
        break;
      }
    }
  } finally {
    // 成功、取消或异常退出时都释放读取锁。
    reader.releaseLock();
  }
}

/**
 * 从尚未结束的 JSON 中读取 answer 字符串。
 * 尾部转义序列可能被网络分块拆开，只回退不完整尾部，不执行或修补任意脚本。
 */
export function partialAnswer(json: string): string {
  // 只定位公开回答 answer 字段，不读取其他模型输出字段。
  const match = /"answer"\s*:\s*"/.exec(json);
  // answer 字段还没有到达时不向页面输出内容。
  if (!match) return '';
  // 从 answer 字符串起始引号之后开始读取。
  const start = match.index + match[0].length;
  // 记录字符串结束位置，并跟踪前一字符是否为转义符。
  let end = start,
    escaped = false;
  for (; end < json.length; end++) {
    // 逐字符检查，不能直接把转义引号当作字符串结束。
    const char = json[end];
    // 仅未转义的引号可以结束 answer 字符串。
    if (!escaped && char === '"') break;
    if (char === '\\' && !escaped) escaped = true;
    else escaped = false;
  }
  // 取得当前已到达的字符串片段，保留 JSON 转义格式。
  let encoded = json.slice(start, end);
  // 最多回退六个尾字符，覆盖被拆开的反斜杠和 Unicode 转义序列。
  for (let i = 0; i <= 6; i++, encoded = encoded.slice(0, -1)) {
    try {
      // 交给 JSON 解析器还原转义字符，不能使用脚本求值。
      return JSON.parse('"' + encoded + '"') as string;
    } catch {
      /* 当前分块可能恰好截在转义序列中间，等待后续内容。 */
    }
  }
  // 当前内容仍无法完整解析时等待下一个网络分块。
  return '';
}
