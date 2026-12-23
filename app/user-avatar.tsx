'use client';

import { createContext, useContext, useState } from 'react';
import type { AccountAvatarView, AvatarReviewStatus } from './v2-types';

export const OwnAvatar = createContext<{ userId?: string; avatar?: AccountAvatarView | null }>({});

export type AvatarPalette = {
  id: string;
  from: string;
  to: string;
  gradient: string;
};

/**
 * 与小程序 miniprogram/utils/avatar.ts 完全一致的 8 组清爽渐变色板。
 */
export const AVATAR_PALETTES: readonly AvatarPalette[] = [
  {
    id: 'sapphire',
    from: '#2563eb',
    to: '#60a5fa',
    gradient: 'linear-gradient(135deg, #2563eb 0%, #60a5fa 100%)',
  },
  {
    id: 'sky',
    from: '#0284c7',
    to: '#38bdf8',
    gradient: 'linear-gradient(135deg, #0284c7 0%, #38bdf8 100%)',
  },
  {
    id: 'teal',
    from: '#0d9488',
    to: '#2dd4bf',
    gradient: 'linear-gradient(135deg, #0d9488 0%, #2dd4bf 100%)',
  },
  {
    id: 'indigo',
    from: '#4f46e5',
    to: '#818cf8',
    gradient: 'linear-gradient(135deg, #4f46e5 0%, #818cf8 100%)',
  },
  {
    id: 'violet',
    from: '#7c3aed',
    to: '#a78bfa',
    gradient: 'linear-gradient(135deg, #7c3aed 0%, #a78bfa 100%)',
  },
  {
    id: 'emerald',
    from: '#059669',
    to: '#34d399',
    gradient: 'linear-gradient(135deg, #059669 0%, #34d399 100%)',
  },
  {
    id: 'ocean',
    from: '#1d4ed8',
    to: '#22d3ee',
    gradient: 'linear-gradient(135deg, #1d4ed8 0%, #22d3ee 100%)',
  },
  {
    id: 'amber',
    from: '#d97706',
    to: '#fbbf24',
    gradient: 'linear-gradient(135deg, #d97706 0%, #fbbf24 100%)',
  },
] as const;

export const GUEST_AVATAR_PALETTE: AvatarPalette = {
  id: 'guest',
  from: '#64748b',
  to: '#94a3b8',
  gradient: 'linear-gradient(135deg, #64748b 0%, #94a3b8 100%)',
};

export const AVATAR_ALLOWED_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
export const AVATAR_MIN_EDGE = 64;
export const AVATAR_MAX_EDGE = 4096;
export const AVATAR_MAX_PIXELS = 16_777_216;

export const AVATAR_STATUS_LABELS: Record<AvatarReviewStatus, string> = {
  none: '未上传',
  pending: '已提交，审核中，通过后展示',
  approved: '头像已通过审核',
  rejected: '已驳回',
};

export type AvatarIdentityInput = {
  userId?: string | null;
  username?: string | null;
  realName?: string | null;
  displayName?: string | null;
  guest?: boolean;
};

function stripDisambiguatedDisplayName(raw?: string | null): string {
  if (!raw) return '';
  return String(raw)
    .replace(/[（(]@[^）)]+[）)]/g, '')
    .replace(/\s+/g, '');
}

/**
 * 取字规则（Web 与小程序完全一致）：
 * 1. 游客固定返回「知」；
 * 2. 优先取「真实姓名」去空白后的首字（英文字母大写）；
 * 3. 否则取「用户名」首字（英文字母大写）；
 * 4. 仅当以上均缺失时尝试从 displayName 提取首字；仍无则返回「知」。
 */
export function resolveAvatarInitial(input: AvatarIdentityInput): string {
  if (input.guest) return '知';
  const cleanedReal = String(input.realName ?? '').replace(/\s+/g, '');
  if (cleanedReal) {
    const ch = Array.from(cleanedReal)[0];
    return ch ? ch.toUpperCase() : '知';
  }
  const cleanedUser = String(input.username ?? '')
    .trim()
    .replace(/^@+/, '');
  if (cleanedUser) {
    const ch = Array.from(cleanedUser)[0];
    return ch ? ch.toUpperCase() : '知';
  }
  const cleanedDisplay = stripDisambiguatedDisplayName(input.displayName);
  if (cleanedDisplay) {
    const ch = Array.from(cleanedDisplay)[0];
    return ch ? ch.toUpperCase() : '知';
  }
  return '知';
}

/**
 * 稳定标识优先级：userId -> 小写 username -> 去空白 realName -> 去后缀 displayName。
 */
export function resolveAvatarSeed(input: AvatarIdentityInput): string {
  if (input.guest) return '';
  const uid = String(input.userId ?? '').trim();
  if (uid) return uid;
  const uname = String(input.username ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
  if (uname) return uname;
  const rname = String(input.realName ?? '').replace(/\s+/g, '');
  if (rname) return rname;
  const dname = stripDisambiguatedDisplayName(input.displayName);
  if (dname) return dname;
  return '';
}

/**
 * FNV-1a 32 位确定性无符号哈希，确保跨端同标识取色一致。
 */
export function hashAvatarSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function resolveAvatarPalette(input: AvatarIdentityInput): AvatarPalette {
  if (input.guest) return GUEST_AVATAR_PALETTE;
  const seed = resolveAvatarSeed(input);
  if (!seed) return GUEST_AVATAR_PALETTE;
  const index = hashAvatarSeed(seed) % AVATAR_PALETTES.length;
  return AVATAR_PALETTES[index] || AVATAR_PALETTES[0];
}

/**
 * 公开展示位严格只接受已通过审核（approved）的站内公开头像路径 /api/avatars/:id。
 */
export function resolveApprovedAvatarUrl(
  url?: string | null,
  status?: AvatarReviewStatus | string | null,
  guest?: boolean,
): string | null {
  if (guest) return null;
  if (status != null && status !== '' && status !== 'approved') return null;
  const trimmed = String(url ?? '').trim();
  if (!trimmed) return null;
  if (!/^\/api\/avatars\/[a-f0-9-]{36}$/.test(trimmed)) return null;
  return trimmed;
}

/**
 * 前端上传前预校验：保护用户上传频次配额（每 60 秒 1 次、24 小时 5 次）。
 */
export async function validateAvatarFileClient(
  file: File,
): Promise<{ ok: true; width: number; height: number } | { ok: false; error: string }> {
  if (!file || file.size <= 0) {
    return { ok: false, error: '请选择有效的头像图片文件' };
  }
  if (!AVATAR_ALLOWED_MIMES.includes(file.type as (typeof AVATAR_ALLOWED_MIMES)[number])) {
    return { ok: false, error: '头像仅支持 JPG、PNG、WebP 静态图片格式' };
  }
  if (file.size > AVATAR_MAX_BYTES) {
    return { ok: false, error: '头像文件不能超过 5 MB，请压缩或裁剪后重试' };
  }

  if (typeof window === 'undefined' || typeof Image === 'undefined') {
    return { ok: true, width: 0, height: 0 };
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const dims = await new Promise<{ width: number; height: number }>((resolve, reject) => {
      const img = new Image();
      img.onload = () =>
        resolve({ width: img.naturalWidth || img.width, height: img.naturalHeight || img.height });
      img.onerror = () => reject(new Error('invalid_image'));
      img.src = objectUrl;
    });
    if (
      dims.width < AVATAR_MIN_EDGE ||
      dims.height < AVATAR_MIN_EDGE ||
      dims.width > AVATAR_MAX_EDGE ||
      dims.height > AVATAR_MAX_EDGE ||
      dims.width * dims.height > AVATAR_MAX_PIXELS
    ) {
      return {
        ok: false,
        error: `头像宽高须在 ${AVATAR_MIN_EDGE}–${AVATAR_MAX_EDGE} 像素之间（当前 ${dims.width}×${dims.height}）`,
      };
    }
    return { ok: true, width: dims.width, height: dims.height };
  } catch {
    return { ok: false, error: '无法解析所选图片，请确认是完整未损坏的静态 JPG/PNG/WebP 图片' };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const SIZE_MAP = {
  xs: 24,
  sm: 28,
  md: 34,
  lg: 48,
  xl: 68,
} as const;

export type UserAvatarProps = AvatarIdentityInput & {
  avatarUrl?: string | null;
  status?: AvatarReviewStatus | string | null;
  size?: keyof typeof SIZE_MAP | number;
  shape?: 'rounded' | 'circle';
  className?: string;
  alt?: string;
  title?: string;
};

export default function UserAvatar({
  userId,
  username,
  realName,
  displayName,
  guest,
  avatarUrl,
  status,
  size = 'md',
  shape = 'rounded',
  className = '',
  alt = '',
  title,
}: UserAvatarProps) {
  const px = typeof size === 'number' ? size : SIZE_MAP[size];
  const radius = shape === 'circle' ? '50%' : `${Math.max(7, Math.round(px * 0.29))}px`;
  const fontSize = `${Math.max(11, Math.round(px * 0.43))}px`;

  const initial = resolveAvatarInitial({ realName, username, displayName, guest });
  const palette = resolveAvatarPalette({ userId, username, realName, displayName, guest });
  const own = useContext(OwnAvatar);
  const current = userId && userId === own.userId ? own.avatar : null;
  const validSrc = resolveApprovedAvatarUrl(
    current ? current.url : avatarUrl,
    current ? current.status : status,
    guest,
  );
  return (
    <AvatarFace
      key={validSrc || ''}
      src={validSrc}
      initial={initial}
      gradient={palette.gradient}
      px={px}
      radius={radius}
      fontSize={fontSize}
      className={className}
      alt={alt}
      title={title}
    />
  );
}

function AvatarFace({
  src,
  initial,
  gradient,
  px,
  radius,
  fontSize,
  className,
  alt,
  title,
}: {
  src: string | null;
  initial: string;
  gradient: string;
  px: number;
  radius: string;
  fontSize: string;
  className: string;
  alt: string;
  title?: string;
}) {
  const [failed, setFailed] = useState(false);
  const showImage = Boolean(src && !failed);

  return (
    <span
      className={`zq-user-avatar ${className}`.trim()}
      style={{
        width: `${px}px`,
        height: `${px}px`,
        borderRadius: radius,
        fontSize,
        background: showImage ? '#e2e8f0' : gradient,
      }}
      title={title}
      aria-hidden={alt ? undefined : 'true'}
      role={alt ? 'img' : undefined}
      aria-label={alt || undefined}
    >
      {showImage ? (
        <img
          src={src!}
          alt=""
          width={px}
          height={px}
          loading="lazy"
          decoding="async"
          className="zq-user-avatar-img"
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="zq-user-avatar-initial">{initial}</span>
      )}
    </span>
  );
}
