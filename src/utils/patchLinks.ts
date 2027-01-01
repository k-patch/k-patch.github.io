import { parseGamePostPath } from './gameRoutes.ts';

export interface PatchLinkOptions {
  /** Origin used to accept absolute same-site hrefs; defaults to `import.meta.env.SITE`. */
  siteOrigin?: string;
}

export interface PatchLinkTarget {
  /** Game title segment carried by the URL (not the catalog id). */
  game: string;
  slug: string;
  hash: string;
}

function getSiteOrigin(): string {
  const env = (import.meta as ImportMeta & { env?: { SITE?: string } }).env;
  if (!env?.SITE) return '';
  try {
    return new URL(env.SITE).origin;
  } catch {
    return '';
  }
}

const UNSAFE_SLUG_CHARS = /[\\/?#%\s\u0000-\u001F\u007F]/;

/**
 * Resolves a same-site `/games/<game>/<slug>` href to the game title segment,
 * the patch slug and the optional `#tab` hash it points at. Anything else
 * (external, hash-only, query, the game hub, a legacy `/patches/...` URL,
 * malformed) returns null so the caller can keep that link's normal navigation.
 */
export function resolvePatchLink(
  href: string | undefined,
  options: PatchLinkOptions = {}
): PatchLinkTarget | null {
  const trimmed = typeof href === 'string' ? href.trim() : '';
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('\\') ||
    /^\/[\\/]/.test(trimmed)
  ) {
    return null;
  }
  // The URL parser strips inner tabs/newlines, which would make the resolved
  // slug differ from the literal href.
  if (/[\t\n\r]/.test(trimmed)) return null;

  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  if (absolute) {
    if (!/^https?:/i.test(trimmed)) return null;
    let expectedOrigin: string;
    try {
      expectedOrigin = new URL(options.siteOrigin ?? getSiteOrigin()).origin;
    } catch {
      return null;
    }
    if (!expectedOrigin) return null;
    try {
      if (new URL(trimmed).origin !== expectedOrigin) return null;
    } catch {
      return null;
    }
  } else if (!trimmed.startsWith('/')) {
    // Only root-relative paths are stable across routes; relative paths would
    // resolve against whatever patch page the link happens to live on.
    return null;
  }

  let url: URL;
  try {
    url = new URL(trimmed, 'http://patch.local');
  } catch {
    return null;
  }
  if (url.search) return null;

  const target = parseGamePostPath(url.pathname);
  // The slug is catalog-validated at build; the decode step above can still
  // surface a separator or whitespace, which `UNSAFE_SLUG_CHARS` rejects.
  if (!target || UNSAFE_SLUG_CHARS.test(target.slug)) return null;
  return {
    game: target.game,
    slug: target.slug,
    hash: url.hash.replace(/^#/, ''),
  };
}
