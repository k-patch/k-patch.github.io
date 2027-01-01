import type { GameGroup } from '../types';

/**
 * A game's content folder is its internal id (`src/content/games/<game>/`), and
 * that id reaches `/data/patches/<game>/<slug>.json`, so it may only carry the
 * characters a path segment can hold. The build and the UI gate both enforce it
 * from this one definition.
 */
export const GAME_ID_RE = /^[a-z0-9-]+$/;

/**
 * Turns a game title into its `/games` URL segment. The segment is hyphenated
 * like a slug (`더 워킹 트레이드` -> `더-워킹-트레이드`), never percent-encoded
 * whitespace. Returns null when the build must fail instead of emitting a page
 * that resolves outside `dist/games/`, collides with another game, or cannot be
 * addressed.
 */
export function toGameSegment(title: string): string | null {
  const normalized = title.normalize('NFC');
  const trimmed = normalized.trim();
  if (!trimmed || trimmed !== normalized) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const segment = trimmed.replace(/\s+/g, '-');
  if (segment === '.' || segment === '..') return null;
  if (/[/\\#?%]/.test(segment)) return null;
  return segment;
}

/**
 * Builds the `/games/<title>/` hub path. Root-relative and NFC-normalized so the
 * history push in `handleClose` lands on the same string the hub page is built
 * at.
 */
export function buildGamePath(gameTitle: string): string {
  return `/games/${encodeURIComponent(requireGameSegment(gameTitle))}/`;
}

/**
 * Builds the `/games/<segment>/<slug>/` post path from a game title. The title
 * becomes its hyphenated segment (`더 워킹 트레이드` -> `더-워킹-트레이드`); the
 * slug is encoded as-is.
 */
export function buildGamePostPath(gameTitle: string, slug: string): string {
  const game = encodeURIComponent(requireGameSegment(gameTitle));
  const post = encodeURIComponent(slug.normalize('NFC'));
  return `/games/${game}/${post}/`;
}

/**
 * `toGameSegment` for a caller that already knows the title is valid (every
 * catalog title must be). Throws instead of silently dropping the page.
 */
export function requireGameSegment(title: string): string {
  const segment = toGameSegment(title);
  if (!segment) {
    throw new Error(`Game title "${title}" cannot be used as a /games URL segment`);
  }
  return segment;
}

/**
 * The address the app writes into `history` when a post opens: the same path
 * without the trailing slash. GitHub Pages answers the slashless form with a
 * 301 to the canonical slashed one, so this must never be used for a canonical,
 * a sitemap entry, or a redirect target.
 */
export function buildGamePostAddress(gameTitle: string, slug: string): string {
  return buildGamePostPath(gameTitle, slug).replace(/\/$/, '');
}

/**
 * Reads a `/games/<segment>/<slug>` pathname. Returns null for the hub path, any
 * other depth, a malformed escape sequence, or a `.`/`..` segment, so callers
 * can treat "not a post URL" and "unsafe post URL" the same way. The game half
 * is returned as written: the hyphenated segment, or the raw title from an old
 * bookmark (`resolveGameId` accepts both).
 */
export function parseGamePostPath(
  pathname: string
): { game: string; slug: string } | null {
  const match = pathname.match(/^\s*\/games\/([^/]+)\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    const game = decodeURIComponent(match[1]).normalize('NFC').trim();
    const slug = decodeURIComponent(match[2]).normalize('NFC');
    if (!game || !slug) return null;
    if (game === '.' || game === '..' || slug === '.' || slug === '..') return null;
    if (game.includes('/') || slug.includes('/')) return null;
    if (/[\u0000-\u001f\u007f]/.test(game) || /[\u0000-\u001f\u007f]/.test(slug)) {
      return null;
    }
    return { game, slug };
  } catch {
    return null;
  }
}

/**
 * True when `pathname` addresses exactly this game's post. The game half may be
 * the hyphenated segment or the raw title, so both spellings are compared
 * case-insensitively after NFC + trim — the same rules `resolveGameId` uses.
 */
export function matchesGamePostPath(
  pathname: string,
  gameTitle: string,
  slug: string
): boolean {
  const parsed = parseGamePostPath(pathname);
  if (!parsed) return false;
  const needle = parsed.game.toLocaleLowerCase('ko');
  // The segment is hyphenated, but a bookmark or a hand-typed URL may still
  // carry the raw title; both name the same game.
  const game = gameTitle.normalize('NFC').trim();
  const segment = toGameSegment(game);
  return (
    (needle === game.toLocaleLowerCase('ko') ||
      (segment !== null && needle === segment.toLocaleLowerCase('ko'))) &&
    parsed.slug === slug.normalize('NFC')
  );
}

/**
 * Compares two pathnames regardless of percent-encoding or a trailing slash.
 * Used wherever a URL is compared with a path built by `buildGamePostPath`.
 */
export function normalizePathname(path: string): string {
  try {
    return decodeURIComponent(path).normalize('NFC').replace(/\/+$/, '');
  } catch {
    return path.replace(/\/+$/, '');
  }
}

/**
 * Detail payload URL for one patch. Keyed by the game id and the per-game slug —
 * never by the URL's game title — so it must be built from the patch key.
 */
export function buildDetailUrl(key: string): string {
  const parts = key.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid patch key "${key}"`);
  }
  const env = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env;
  const base = (env?.BASE_URL || '/').replace(/\/+$/, '');
  return `${base}/data/patches/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}.json`;
}

/**
 * Identity of one patch across the catalog: the game id (not its title, which is
 * free text) plus the per-game unique slug. Slugs repeat across games, so a bare
 * slug cannot key React state, DOM attributes, or the detail payload.
 */
export function patchKey(gameId: string, slug: string): string {
  return `${gameId}/${slug.normalize('NFC')}`;
}

/**
 * DOM id / `data-patch-panel` value for one patch row. The key contains `/`, so
 * it is flattened; `groupAndSortPatches` rejects any collision this flattening
 * could introduce.
 */
export function patchPanelId(gameId: string, slug: string): string {
  return `patch-panel-${gameId}-${slug.normalize('NFC')}`;
}

/**
 * Reads the game segment out of a `/games/<title>` pathname. The public URL is
 * keyed by the game title, so the segment is decoded and NFC-normalized.
 * Returns null for every other path or for a malformed escape sequence.
 */
export function parseGameParam(pathname: string): string | null {
  const match = pathname.match(/^\s*\/games\/([^/]+)\/?$/);
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1]).normalize('NFC').trim();
    if (!decoded || decoded.includes('/')) return null;
    return decoded;
  } catch {
    return null;
  }
}

/**
 * Resolves a `/games` segment to the catalog id. The public segment is the
 * hyphenated title; the raw title is still accepted so an old bookmark or a
 * hand-typed URL keeps working. Matching is case-insensitive and NFC-normalized
 * on both sides; the internal id is not a public route segment.
 */
export function resolveGameId(
  param: string | null,
  groups: GameGroup[]
): string | null {
  if (!param) return null;
  const needle = param.normalize('NFC').trim().toLocaleLowerCase('ko');
  if (!needle) return null;
  const found = groups.find((group) => {
    const title = group.title.normalize('NFC').trim().toLocaleLowerCase('ko');
    if (title === needle) return true;
    // The public segment is hyphenated; the title itself is not.
    const segment = toGameSegment(group.title);
    return segment !== null && segment.toLocaleLowerCase('ko') === needle;
  });
  return found ? found.id : null;
}
