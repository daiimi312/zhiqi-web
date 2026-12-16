// 判断容器内的实际音频类型，上传者的扩展名和 MIME 仅供客户端展示。
function audioMp4(bytes: Buffer) {
  function atoms(start: number, end: number, depth: number): number {
    let audioTracks = 0;
    for (let position = start; position + 8 <= end;) {
      const size32 = bytes.readUInt32BE(position);
      const header = size32 === 1 ? 16 : 8;
      if (position + header > end) return -1;
      const size =
        size32 === 1 ? Number(bytes.readBigUInt64BE(position + 8)) : size32 || end - position;
      if (size < header || size > end - position) return -1;
      const kind = bytes.toString('ascii', position + 4, position + 8);
      if (kind === ['moov', 'trak', 'mdia'][depth]) {
        const result = atoms(position + header, position + size, depth + 1);
        if (result < 0) return -1;
        audioTracks += result;
      } else if (depth === 3 && kind === 'hdlr') {
        if (size < header + 12) return -1;
        const handler = bytes.toString('ascii', position + header + 8, position + header + 12);
        if (handler === 'vide') return -1;
        if (handler === 'soun') audioTracks++;
      }
      position += size;
    }
    return audioTracks;
  }
  return atoms(0, bytes.length, 0) > 0;
}

function isMp3(bytes: Buffer) {
  let offset = 0;
  if (bytes.toString('ascii', 0, 3) === 'ID3') {
    if (bytes.length < 14 || bytes.subarray(6, 10).some((b) => b & 128)) return false;
    offset = bytes.subarray(6, 10).reduce((size, b) => (size << 7) | b, 0) + 10;
    if (bytes[5] & 16) offset += 10;
  }
  if (offset + 4 > bytes.length) return false;
  const [, second, third] = bytes.subarray(offset, offset + 3);
  return (
    bytes[offset] === 255 &&
    (second & 0xe0) === 0xe0 &&
    (second & 0x18) !== 0x08 &&
    (second & 0x06) === 0x02 &&
    third >> 4 > 0 &&
    third >> 4 < 15 &&
    (third & 0x0c) !== 0x0c
  );
}

export function audioFormat(bytes: Buffer) {
  if (bytes.length < 12) return;
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE')
    return { mime: 'audio/wav', extension: 'wav' };
  if (bytes.toString('ascii', 4, 8) === 'ftyp' && audioMp4(bytes))
    return { mime: 'audio/mp4', extension: 'm4a' };
  if (bytes.toString('ascii', 0, 4) === 'fLaC') return { mime: 'audio/flac', extension: 'flac' };
  if (bytes.toString('ascii', 0, 4) === 'OggS') {
    const body = 27 + (bytes[26] || 0);
    if (
      bytes.subarray(body, body + 8).equals(Buffer.from('OpusHead')) ||
      bytes.subarray(body, body + 7).equals(Buffer.from([1, 118, 111, 114, 98, 105, 115]))
    )
      return { mime: 'audio/ogg', extension: 'ogg' };
  }
  if (bytes.readUInt32BE(0) === 0x1a45dfa3) {
    const cluster = bytes.indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
    const header = bytes.subarray(0, Math.min(cluster < 0 ? bytes.length : cluster, 64 * 1024));
    if (
      header.includes('webm') &&
      (header.includes('A_OPUS') || header.includes('A_VORBIS')) &&
      !header.includes('V_')
    )
      return { mime: 'audio/webm', extension: 'webm' };
  }
  if (isMp3(bytes)) return { mime: 'audio/mpeg', extension: 'mp3' };
}
