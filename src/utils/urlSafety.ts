// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const RELATIVE_SAFE_RE = /^\/(?![/\\])/;

export interface SafeUrlOptions {
  allowMailto?: boolean;
}

export function isSafeUrl(value: string, options: SafeUrlOptions = {}): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return false;

  if (RELATIVE_SAFE_RE.test(trimmed)) {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:') {
      return true;
    }
    if (options.allowMailto && protocol === 'mailto:') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function sanitizeRequiredUrl(value: string, fieldLabel: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!isSafeUrl(trimmed)) {
    throw new Error(`Unsafe or invalid URL in ${fieldLabel}: ${String(value)}`);
  }
  return trimmed;
}

export function sanitizeOptionalUrl(
  value: string | undefined,
  fieldLabel: string
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!isSafeUrl(trimmed)) {
    throw new Error(`Unsafe or invalid URL in ${fieldLabel}: ${value}`);
  }
  return trimmed;
}

export function isExternalHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

export function safeMarkdownUrlTransform(url: string): string {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  if (trimmed.startsWith('#')) return trimmed;
  return isSafeUrl(trimmed, { allowMailto: true }) ? trimmed : '';
}

export function validateSlug(rawSlug: string, sourceId: string): string {
  const trimmed = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  const normalized = trimmed.normalize('NFC');
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    !/^[^\s/\\?#%]+$/.test(normalized)
  ) {
    throw new Error(`Invalid slug "${rawSlug}" for "${sourceId}"`);
  }
  return normalized;
}
