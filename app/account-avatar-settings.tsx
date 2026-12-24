import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AVATAR_STATUS_LABELS, OwnAvatarPreview } from './user-avatar';
import type { AccountAvatarView } from './v2-types';

const edge = 512;
const noAvatar: AccountAvatarView = { status: 'none', url: null, note: null };

async function pngHasSeparatePoster(file: File, signal: AbortSignal) {
  let animated = false;
  for (let offset = 8; offset + 12 <= file.size;) {
    signal.throwIfAborted();
    const header = new DataView(await file.slice(offset, offset + 8).arrayBuffer());
    const type = header.getUint32(4);
    if (type === 0x6163544c) animated = true; // acTL
    if (type === 0x6663544c) return false; // fcTL before IDAT
    if (type === 0x49444154) return animated; // IDAT
    offset += 12 + header.getUint32(0);
  }
  return false;
}

async function decodeAvatar(source: Blob, separatePoster: boolean, signal: AbortSignal) {
  if (!separatePoster) return createImageBitmap(source, { imageOrientation: 'from-image' });
  // ImageBitmap may select an APNG poster that is outside the animation.
  const decoder = new ImageDecoder({
    type: 'image/png',
    data: source.stream(),
    preferAnimation: true,
  });
  const cancel = () => decoder.close();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const { image } = await decoder.decode({ frameIndex: 0 });
    try {
      return await createImageBitmap(image);
    } finally {
      image.close();
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!signal.aborted) decoder.close();
  }
}

// Only create a canvas from recognised raster containers. Other files still go to the
// server for actual format detection. In particular, never turn an SVG into a valid upload.
async function prepareAvatar(file: File, signal: AbortSignal) {
  let preview: Blob | null = null;
  try {
    const header = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    const ascii = new TextDecoder('latin1').decode(header);
    const png = header[0] === 137 && ascii.slice(1, 8) === 'PNG\r\n\x1a\n';
    const raster =
      (header[0] === 255 && header[1] === 216 && header[2] === 255) ||
      png ||
      ascii.startsWith('GIF87a') ||
      ascii.startsWith('GIF89a') ||
      (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') ||
      /^(II[\x2a\x2b]\x00|MM\x00[\x2a\x2b])/.test(ascii) ||
      (ascii.slice(4, 8) === 'ftyp' &&
        /avif|avis|heic|heix|hevc|hevx|mif1|msf1/.test(ascii.slice(8)));
    if (!raster || signal.aborted) return { upload: file, preview };

    const source = new Blob([file]);
    const separatePoster = png && (await pngHasSeparatePoster(file, signal));
    signal.throwIfAborted();
    const bitmap = await decodeAvatar(source, separatePoster, signal);
    try {
      signal.throwIfAborted();
      preview = source;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = edge;
      const context = canvas.getContext('2d');
      if (!context) return { upload: file, preview };
      const size = Math.min(bitmap.width, bitmap.height);
      context.drawImage(
        bitmap,
        Math.floor((bitmap.width - size) / 2),
        Math.floor((bitmap.height - size) / 2),
        size,
        size,
        0,
        0,
        edge,
        edge,
      );
      const square = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/webp', 0.92),
      );
      return square ? { upload: square, preview: square } : { upload: file, preview };
    } finally {
      bitmap.close();
    }
  } catch {
    return { upload: file, preview };
  }
}

function usePreviewUrl(blob: Blob | null) {
  const [entry, setEntry] = useState<{ blob: Blob; url: string } | null>(null);
  useLayoutEffect(() => {
    if (!blob) {
      setEntry(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setEntry({ blob, url });
    return () => URL.revokeObjectURL(url);
  }, [blob]);
  return entry && entry.blob === blob ? entry.url : null;
}

type Props = {
  userId: string;
  username: string;
  realName?: string | null;
  avatar?: AccountAvatarView | null;
  canUpload: boolean;
  onChanged: (avatar: AccountAvatarView) => void;
};

export default function AccountAvatarSettings({
  userId,
  username,
  realName,
  avatar,
  canUpload,
  onChanged,
}: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const reading = useRef<AbortController | null>(null);
  const uploading = useRef<AbortController | null>(null);
  const [work, setWork] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [previewStatus, setPreviewStatus] = useState('');
  const [selection, setSelection] = useState<Blob | null>(null);
  const [pendingPreview, setPendingPreview] = useState<{ submittedAt?: number; blob: Blob } | null>(
    null,
  );
  const status = avatar?.status ?? 'none';
  const previewUrl = usePreviewUrl(
    work
      ? selection
      : status === 'pending' && pendingPreview?.submittedAt === avatar?.submittedAt
        ? (pendingPreview?.blob ?? null)
        : null,
  );

  useLayoutEffect(
    () => () => {
      uploading.current?.abort();
      reading.current?.abort();
    },
    [],
  );

  useEffect(() => {
    if (work) return;
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    const options = {
      cache: 'no-store' as const,
      headers: { 'X-Zhiqi-Avatar-Owner': userId },
      signal,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loaded: { submittedAt?: number } | null = null;
    let pending = false;
    const forbidden = (response: Response) => {
      if (response.status !== 401 && response.status !== 403) return false;
      pending = false;
      loaded = null;
      setPendingPreview(null);
      onChanged(noAvatar);
      setPreviewStatus('当前会话无法查看头像');
      if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
      return true;
    };
    async function refresh() {
      try {
        const response = await fetch('/api/account/avatar', options);
        if (signal.aborted || forbidden(response)) return;
        if (!response.ok) throw new Error();
        const data = (await response.json()) as { avatar: AccountAvatarView };
        if (signal.aborted) return;
        onChanged(data.avatar);
        pending = data.avatar.status === 'pending';
        if (!pending) {
          loaded = null;
          setPendingPreview(null);
          setPreviewStatus('');
          return;
        }
        const submittedAt = data.avatar.submittedAt;
        if (loaded && loaded.submittedAt === submittedAt) return;
        setPendingPreview(null);
        setPreviewStatus('正在加载待审头像…');
        const preview = await fetch('/api/account/avatar/preview', options);
        if (signal.aborted || forbidden(preview)) return;
        if (!preview.ok) throw new Error();
        const blob = await preview.blob();
        if (signal.aborted) return;
        loaded = { submittedAt };
        setPendingPreview({ submittedAt, blob });
        setPreviewStatus('');
      } catch {
        if (signal.aborted) return;
        loaded = null;
        setPendingPreview(null);
        setPreviewStatus('暂时无法查看头像，稍后可重新打开重试');
      } finally {
        if (pending && !signal.aborted) timer = setTimeout(() => void refresh(), 5000);
      }
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [userId, onChanged, work]);

  async function upload(file: File) {
    if (!canUpload || uploading.current) return;
    const controller = new AbortController();
    uploading.current = controller;
    reading.current?.abort();
    setWork('正在处理头像…');
    setSelection(null);
    setPendingPreview(null);
    setPreviewStatus('');
    setUploadError('');
    try {
      const prepared = await prepareAvatar(file, controller.signal);
      if (controller.signal.aborted) return;
      setSelection(prepared.preview);
      setWork(prepared.upload === file ? '正在上传原图，由服务器生成头像…' : '正在提交头像…');
      const body = new FormData();
      body.set(
        'file',
        prepared.upload,
        prepared.upload === file ? 'avatar-original' : 'avatar-square',
      );
      const response = await fetch('/api/account/avatar', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'X-Zhiqi-Avatar-Owner': userId },
        body,
        signal: controller.signal,
      });
      const data = (await response.json().catch(() => ({}))) as {
        avatar?: AccountAvatarView;
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
      if (response.status === 403) onChanged(noAvatar);
      if (!response.ok || !data.avatar)
        throw new Error(
          data.error ||
            (response.status === 413
              ? '原图超过当前连接的传输容量，请换用压缩副本后重试'
              : '头像上传未完成，请重试'),
        );
      onChanged(data.avatar);
    } catch (error) {
      if (!controller.signal.aborted)
        setUploadError(
          error instanceof Error && !(error instanceof TypeError)
            ? error.message
            : '连接失败，请检查网络后重试',
        );
    } finally {
      if (!controller.signal.aborted) {
        uploading.current = null;
        setSelection(null);
        setWork('');
      }
    }
  }

  return (
    <section className="account-avatar-settings" aria-label="头像">
      <OwnAvatarPreview
        userId={userId}
        username={username}
        realName={realName}
        avatarUrl={avatar?.url}
        status={status}
        previewUrl={previewUrl}
        size="lg"
        alt="我的头像"
      />
      <div className="account-avatar-controls">
        <strong>头像</strong>
        <div role="status">{work || AVATAR_STATUS_LABELS[status]}</div>
        {!work && previewStatus && <p role="status">{previewStatus}</p>}
        {!work && status === 'rejected' && avatar?.note && <p>驳回原因：{avatar.note}</p>}
        {canUpload && (
          <>
            <button
              type="button"
              className="account-avatar-upload"
              disabled={Boolean(work)}
              onClick={() => fileInput.current?.click()}
            >
              {uploadError || status === 'rejected'
                ? '重新上传头像'
                : status === 'none'
                  ? '上传头像'
                  : '更换头像'}
            </button>
            <input
              ref={fileInput}
              type="file"
              accept="image/*"
              hidden
              disabled={Boolean(work)}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void upload(file);
              }}
            />
          </>
        )}
        {uploadError && (
          <p className="error" role="alert">
            {uploadError}
          </p>
        )}
      </div>
    </section>
  );
}
