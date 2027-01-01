import React, { useState, useEffect, useCallback, useRef } from 'react';
import GameGroupCard from './GameGroupCard';
import type { GameGroup, PatchDetail, PatchDetailState } from '../types';
import { isExternalHttpUrl, isSafeUrl } from '../utils/urlSafety';
import {
  buildDetailUrl,
  buildGamePath,
  buildGamePostAddress,
  parseGameParam,
  normalizePathname,
  parseGamePostPath,
  patchKey,
  resolveGameId,
} from '../utils/gameRoutes';
import { X } from 'lucide-react';

interface AppProps {
  initialGroups?: GameGroup[];
  initialOpenKey?: string;
  initialDetail?: PatchDetail | null;
  initialFocusedGameId?: string;
}

const DEFAULT_TITLE = 'K-Patch | 게임 한글화 & 모드';

// Space above the previous post's title and above a selected post that has no
// row above it inside its game group.
const PREVIOUS_TITLE_OFFSET = 24;
const SELECTED_HEADROOM = 96;

function findPatchItem(slug: string): HTMLElement | null {
  for (const item of document.querySelectorAll<HTMLElement>('[data-patch-item]')) {
    if (item.getAttribute('data-patch-item') === slug) return item;
  }
  return null;
}

// The row directly above the selected one inside the same game group. Across
// group boundaries the next game's card sits in between, so the previous game's
// row is not a useful scroll anchor.
function findPreviousRowTitle(item: HTMLElement): HTMLElement | null {
  const group = item.closest('[data-game-group]');
  if (!group) return null;
  let previous: HTMLElement | null = null;
  for (const candidate of group.querySelectorAll<HTMLElement>('[data-patch-item]')) {
    if (candidate === item) break;
    previous = candidate;
  }
  return previous?.querySelector<HTMLElement>('[data-patch-row] [data-patch-title]') ?? null;
}

// Height the document is about to lose above `node`: rows before it that are open
// or mid-collapse will settle to height 0 in this same commit, pulling everything
// below them upwards.
function pendingPanelShrink(node: HTMLElement): number {
  let shrink = 0;
  for (const panel of document.querySelectorAll<HTMLElement>('[data-patch-panel]')) {
    const owner = panel.closest<HTMLElement>('[data-patch-item]');
    if (!owner || owner === node) continue;
    if (!(owner.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    const height = panel.getBoundingClientRect().height;
    if (height > 0.5) shrink += height;
  }
  return shrink;
}

// Where the selected post should sit: the previous post's title is kept in view
// instead of leaving the row flush against the viewport top. Returns null when
// the post is not expanded, so a row that is closing is never a scroll target.
function selectionScrollTarget(slug: string): { target: number; item: HTMLElement } | null {
  const item = findPatchItem(slug);
  if (!item || item.getAttribute('data-expanded') !== 'true') return null;
  const anchor = findPreviousRowTitle(item);
  const reference = anchor ?? item;
  const referenceItem = anchor?.closest<HTMLElement>('[data-patch-item]') ?? item;
  const headroom = anchor ? PREVIOUS_TITLE_OFFSET : SELECTED_HEADROOM;
  const referenceTop = window.scrollY + reference.getBoundingClientRect().top;
  return {
    target: Math.max(0, referenceTop - headroom - pendingPanelShrink(referenceItem)),
    item,
  };
}

// Reveal the selected post with the previous post's title still in view instead
// of leaving the row flush against the viewport top. The measurement runs one
// frame after the selection commits: the previous row's summary has re-rendered
// and every collapsing panel's current height is exactly the shrinkage still to
// come, so the final position can be derived without guessing. A target past the
// document end is clamped by the browser, which only ever leaves more headroom.
// Time of the last selection scroll, used to tell a close that interrupted the
// animation apart from an ordinary visit to a game route.
let lastSelectionScrollAt = 0;

function scrollSelectionIntoView(slug: string): void {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.requestAnimationFrame(() => {
    const next = selectionScrollTarget(slug);
    if (!next) return;
    // Always issue the scroll: a second selection must supersede an animation
    // that is still running, even when it is already near this target.
    lastSelectionScrollAt = performance.now();
    window.scrollTo({ top: next.target, behavior: reduceMotion ? 'auto' : 'smooth' });
  });
}

// A direct visit to a post URL (/games/<game>/<slug>) renders that post open but
// starts the reader at the top of the page. Reveal it once, the same way a click
// does, after the webfont settles (bounded) so the measured target cannot drift
// under an instant landing. Any reader input during that wait wins over the
// reveal, and so does a restore that already moved the page. The correction for
// a late font swap stays cancellable and the whole window is bounded.
function revealDeepLinkedPost(slug: string): () => void {
  const startY = window.scrollY;
  let cancelled = false;
  let closed = false;
  let alignedY = -1;
  let timer = 0;
  let hardStop = 0;
  const cancel = () => {
    cancelled = true;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    window.clearTimeout(timer);
    window.clearTimeout(hardStop);
    window.removeEventListener('wheel', cancel);
    window.removeEventListener('touchmove', cancel);
    window.removeEventListener('keydown', cancel);
    window.removeEventListener('pointerdown', cancel);
  };
  window.addEventListener('wheel', cancel, { passive: true });
  window.addEventListener('touchmove', cancel, { passive: true });
  window.addEventListener('keydown', cancel);
  window.addEventListener('pointerdown', cancel, { passive: true });

  const align = () => {
    if (cancelled) return;
    // A restore or programmatic scroll during the wait already placed the
    // reader; do not pull the page away from it.
    if (Math.abs(window.scrollY - startY) > 1) return;
    const next = selectionScrollTarget(slug);
    if (!next) return;
    window.scrollTo({ top: next.target, behavior: 'instant' });
    alignedY = window.scrollY;
    // Put keyboard focus on the revealed row so the first Tab lands inside the
    // post instead of scrolling back to a row above it. The row itself is the
    // target, never its toggle: Space must keep scrolling the page. The landing
    // is not a keyboard cursor, so it carries no focus ring of its own.
    const row = next.item.querySelector<HTMLElement>('[data-patch-row]');
    if (row) {
      row.dataset.revealFocus = 'true';
      row.addEventListener(
        'blur',
        () => {
          delete row.dataset.revealFocus;
        },
        { once: true }
      );
      row.focus({ preventScroll: true });
    }
  };

  const fonts = document.fonts;
  // A rejected font promise must not swallow the reveal (or leave its input
  // listeners attached): treat it like a settled font set.
  const fontsReady = (fonts?.ready ?? Promise.resolve()).catch(() => {});
  const timeout = new Promise<void>((resolve) => {
    timer = window.setTimeout(resolve, 2000);
  });
  Promise.race([fontsReady, timeout]).then(() => {
    if (closed) return;
    align();
    // A font swap that lands after the bounded wait moves the previous row's
    // title: correct the landing once, while the reader is still on it.
    fontsReady.then(() => {
      if (closed) return;
      if (!cancelled && alignedY >= 0 && Math.abs(window.scrollY - alignedY) <= 4) {
        const next = selectionScrollTarget(slug);
        if (next && Math.abs(next.target - alignedY) > 4) {
          window.scrollTo({ top: next.target, behavior: 'instant' });
        }
      }
      close();
    });
  });
  // A font that never settles must not keep the reveal window open forever.
  hardStop = window.setTimeout(close, 5000);

  return () => {
    cancelled = true;
    close();
  };
}

const findGroupSection = (id: string): HTMLElement | null =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-game-group]')).find(
    (element) => element.dataset.gameGroup === id
  ) ?? null;

const App: React.FC<AppProps> = ({
  initialGroups = [],
  initialOpenKey,
  initialDetail = null,
  initialFocusedGameId,
}) => {
  const [groups] = useState<GameGroup[]>(initialGroups);
  const [detailStates, setDetailStates] = useState<Record<string, PatchDetailState>>(
    () =>
      initialDetail
        ? { [initialDetail.patchKey]: { status: 'ready', detail: initialDetail } }
        : {}
  );
  const detailStatesRef = useRef(detailStates);
  const inFlightRef = useRef<Set<string>>(new Set());

  const applyDetailState = useCallback(
    (slug: string, state: PatchDetailState) => {
      detailStatesRef.current = { ...detailStatesRef.current, [slug]: state };
      setDetailStates(detailStatesRef.current);
    },
    []
  );

  const requestDetail = useCallback(
    (key: string) => {
      const existing = detailStatesRef.current[key];
      if (existing && existing.status !== 'error') return;
      if (inFlightRef.current.has(key)) return;

      inFlightRef.current.add(key);
      applyDetailState(key, { status: 'loading' });

      let url: string;
      try {
        url = buildDetailUrl(key);
      } catch {
        inFlightRef.current.delete(key);
        applyDetailState(key, { status: 'error' });
        return;
      }

      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 8000);

      fetch(url, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json() as Promise<PatchDetail>;
        })
        .then((detail) => applyDetailState(key, { status: 'ready', detail }))
        .catch(() => applyDetailState(key, { status: 'error' }))
        .finally(() => {
          window.clearTimeout(timeoutId);
          inFlightRef.current.delete(key);
        });
    },
    [applyDetailState]
  );

  // Marks the island as interactive so external checks never click server markup.
  useEffect(() => {
    document.documentElement.dataset.hydrated = '1';
  }, []);

  const findPatchByKey = useCallback(
    (key: string | null) => {
      if (!key) return undefined;
      for (const group of groups) {
        const found = group.patches.find((p) => p.patchKey === key);
        if (found) return found;
      }
      return undefined;
    },
    [groups]
  );

  // Resolves a `/games/<gameTitle>/<slug>` link (authored inside a patch body)
  // to the patch it points at. The URL carries the game title, so the catalog id
  // has to be resolved first: a bare slug may exist in several games.
  const resolvePatchTarget = useCallback(
    (gameSegment: string, slug: string) => {
      const gameId = resolveGameId(gameSegment, groups);
      if (!gameId) return undefined;
      return findPatchByKey(patchKey(gameId, slug));
    },
    [findPatchByKey, groups]
  );

  const [expandedKey, setExpandedKey] = useState<string | null>(() => {
    if (!initialOpenKey) return null;
    const normalized = initialOpenKey.normalize('NFC');
    const exists = initialGroups.some((g) =>
      g.patches.some((p) => p.patchKey === normalized)
    );
    return exists ? normalized : null;
  });

  // The post a direct URL opened, captured once: a later selection owns its own
  // scroll and must not re-run the reveal. The key is already NFC-normalized by
  // the state initializer, so it matches the catalog on every platform.
  const deepLinkKeyRef = useRef(expandedKey);

  // Reveal the post a direct URL opened. A reload or a history restore has
  // already placed the reader mid-page, so only a top-of-page load reveals.
  useEffect(() => {
    const key = deepLinkKeyRef.current;
    deepLinkKeyRef.current = null;
    if (!key) return;
    if (window.scrollY >= 1) return;
    // The key was validated against the catalog by the state initializer above,
    // and the row exposes exactly that key as `data-patch-item`.
    return revealDeepLinkedPost(key);
  }, []);

  // /games/<title> seeds the focused group from props only. Reading the URL here
  // would run during the static SSR pass, where `window` does not exist.
  const [focusedGameId, setFocusedGameId] = useState<string | null>(() => {
    if (!initialFocusedGameId) return null;
    return initialGroups.some((group) => group.id === initialFocusedGameId)
      ? initialFocusedGameId
      : null;
  });

  const focusedGameTitle =
    (focusedGameId && groups.find((group) => group.id === focusedGameId)?.title) ||
    null;
  // The dark focus belongs to the /games/<title> route game. It survives a post
  // opened from that same game, but selecting a post of another game ends the
  // focus instead of dragging the scrim onto the other game.
  const openedPatch = expandedKey ? findPatchByKey(expandedKey) : undefined;
  const isFocusMode =
    focusedGameId !== null &&
    (expandedKey === null || openedPatch?.gameId === focusedGameId);
  const [focusInView, setFocusInView] = useState(false);

  const [openDropdownKey, setOpenDropdownKey] = useState<string | null>(null);
  // Set when a post closes while its selection scroll may still be animating.
  const closeInterruptedScrollRef = useRef(false);
  // Set when a post of another game closes: the reader stays where they were
  // instead of being pulled to the route game's section.
  const keepScrollOnCloseRef = useRef(false);
  const [hashSyncTick, setHashSyncTick] = useState<number>(0);
  const [notice, setNotice] = useState<string | null>(null);

  // Auto-dismiss inline notice after 4 seconds
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Sync document.title with the active patch, then the focused game, then the site.
  useEffect(() => {
    const patch = findPatchByKey(expandedKey);
    if (patch) {
      const seoTitle = patch.title.includes(patch.gameTitle)
        ? patch.title
        : `${patch.gameTitle} - ${patch.title}`;
      document.title = `${seoTitle} | K-Patch`;
    } else if (focusedGameTitle) {
      document.title = `${focusedGameTitle} | K-Patch`;
    } else {
      document.title = DEFAULT_TITLE;
    }
  }, [expandedKey, findPatchByKey, focusedGameTitle]);

  // Deep link scroll: wait for the remote font to settle (bounded) so the
  // focused section does not drift after the first paint, then align. Re-runs
  // when a post closes, so returning to /games/<title> lands on the section. A
  // late font swap is corrected once, but never after the reader has scrolled.
  useEffect(() => {
    // A cross-game close keeps the reader's scroll; the route section is not
    // pulled back into view.
    const keepScroll = keepScrollOnCloseRef.current;
    keepScrollOnCloseRef.current = false;
    if (keepScroll) {
      closeInterruptedScrollRef.current = false;
      return;
    }
    if (!focusedGameId || expandedKey !== null) return;
    let cancelled = false;
    let timer = 0;
    let lateTimer = 0;
    let settleTimer = 0;
    let alignedY = -1;
    let userScrolled = false;
    const scrollKeys = new Set([
      'ArrowDown',
      'ArrowUp',
      'PageDown',
      'PageUp',
      'Home',
      'End',
      ' ',
    ]);
    const markUserScroll = () => {
      userScrolled = true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (scrollKeys.has(event.key)) userScrolled = true;
    };
    let collapseTimer = 0;
    let collapseRetries = 0;
    const align = () => {
      if (cancelled || userScrolled) return;
      const section = findGroupSection(focusedGameId);
      if (!section) return;
      // A panel above the section that is still collapsing will pull the section
      // up after alignment, so land on a position that immediately moves. Wait
      // for the collapse to finish (bounded) instead of projecting its height,
      // which can over-subtract when another column holds the section's height.
      if (pendingPanelShrink(section) > 0.5 && collapseRetries < 12) {
        collapseRetries += 1;
        window.clearTimeout(collapseTimer);
        collapseTimer = window.setTimeout(align, 100);
        return;
      }
      section.scrollIntoView({ block: 'start', behavior: 'instant' });
      alignedY = window.scrollY;
    };
    // Any real reader input during the bounded font wait wins over the deep link.
    window.addEventListener('wheel', markUserScroll, { passive: true });
    window.addEventListener('touchmove', markUserScroll, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    const fonts = document.fonts;
    const timeout = new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, 2000);
    });
    Promise.race([fonts?.ready ?? Promise.resolve(), timeout]).then(align);
    fonts?.ready.then(() => {
      if (cancelled || userScrolled || alignedY < 0) return;
      if (Math.abs(window.scrollY - alignedY) > 4) return;
      const section = findGroupSection(focusedGameId);
      if (!section) return;
      const margin = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
      if (Math.abs(section.getBoundingClientRect().top - margin) <= 4) return;
      lateTimer = window.setTimeout(align, 0);
    });
    // Closing a post right after opening it can leave the selection scroll still
    // animating; it would land after this alignment and push the section off its
    // scroll margin. Only that interrupted close re-checks once - a plain visit to
    // the route or a reader scroll never reaches here.
    const closeInterruptedScroll = closeInterruptedScrollRef.current;
    closeInterruptedScrollRef.current = false;
    if (closeInterruptedScroll) {
      settleTimer = window.setTimeout(() => {
        if (cancelled || userScrolled) return;
        if (document.querySelector('[data-patch-item][data-expanded="true"]')) return;
        const section = findGroupSection(focusedGameId);
        if (!section) return;
        const margin = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
        if (Math.abs(section.getBoundingClientRect().top - margin) <= 4) return;
        align();
      }, 700);
    }
    return () => {
      cancelled = true;
      window.removeEventListener('wheel', markUserScroll);
      window.removeEventListener('touchmove', markUserScroll);
      window.removeEventListener('keydown', onKeyDown);
      window.clearTimeout(timer);
      window.clearTimeout(lateTimer);
      window.clearTimeout(settleTimer);
      window.clearTimeout(collapseTimer);
    };
  }, [focusedGameId, expandedKey]);

  // The scrim only stays on while the focused row is actually on screen: when
  // the reader scrolls it away, the rest of the page returns to full strength.
  useEffect(() => {
    // A new target starts hidden until its own observer reports; otherwise the
    // scrim would stay on for a frame over a section that is still off-screen.
    setFocusInView(false);
    if (!focusedGameId) return;
    const section = findGroupSection(focusedGameId);
    if (!section) return;
    let inBand = false;
    let wholeCard = false;
    // A short game never reaches the central band (it settles under the 40% line
    // at its scroll margin), so it would lose the spotlight entirely. Keep it on
    // while any part of the card is on screen and release it only once it has
    // been scrolled away. Taller cards keep the 40%/60% rule only.
    const isShortCard = () => section.getBoundingClientRect().height < window.innerHeight * 0.4;
    const sync = () => setFocusInView(inBand || (wholeCard && isShortCard()));
    // Release the spotlight once the focused row drifts past the 40%/60% lines:
    // this observer only counts the central 20% of the viewport.
    const bandObserver = new IntersectionObserver(
      ([entry]) => {
        inBand = entry?.isIntersecting ?? false;
        sync();
      },
      { threshold: 0, rootMargin: '-40% 0px -40% 0px' }
    );
    const wholeObserver = new IntersectionObserver(
      ([entry]) => {
        wholeCard = entry?.isIntersecting ?? false;
        sync();
      },
      { threshold: 0 }
    );
    bandObserver.observe(section);
    wholeObserver.observe(section);
    return () => {
      bandObserver.disconnect();
      wholeObserver.disconnect();
    };
  }, [focusedGameId]);

  // Handle browser back/forward. The URL is the single source of truth: a post
  // path expands that patch, a game path focuses that group, anything else clears.
  useEffect(() => {
    const handlePopState = () => {
      const pathname = window.location.pathname;
      const post = parseGamePostPath(pathname);
      const patch = post ? resolvePatchTarget(post.game, post.slug) : undefined;
      setOpenDropdownKey(null);
      if (patch) {
        // Focus stays with the route game; the scrim gate above drops it when
        // the restored post belongs to another game.
        setExpandedKey(patch.patchKey);
      } else {
        setExpandedKey(null);
        // A post URL whose slug no longer exists still names its game: keep the
        // game focus instead of dropping the scrim to the index.
        setFocusedGameId(
          post
            ? resolveGameId(post.game, groups)
            : resolveGameId(parseGameParam(pathname), groups)
        );
      }
      setHashSyncTick((tick) => tick + 1);
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [resolvePatchTarget, groups]);

  const handleExpand = useCallback(
    (key: string) => {
      setExpandedKey(key);
      setOpenDropdownKey(null);
      // The route game keeps the focus. A post of another game leaves it behind,
      // so the scrim never follows onto that game.
      const patch = findPatchByKey(key);
      if (patch) {
        const target = buildGamePostAddress(patch.gameTitle, patch.slug);
        if (normalizePathname(window.location.pathname) !== normalizePathname(target)) {
          window.history.pushState({ key }, '', target);
        }
      }
      scrollSelectionIntoView(key);
    },
    [findPatchByKey]
  );

  const handleClose = useCallback(() => {
    closeInterruptedScrollRef.current = performance.now() - lastSelectionScrollAt < 900;
    const patch = expandedKey ? findPatchByKey(expandedKey) : undefined;
    // Closing a post of another game keeps the reader where they were: only a
    // post of the route game re-aligns to that game's section.
    keepScrollOnCloseRef.current =
      focusedGameId !== null && patch !== undefined && patch.gameId !== focusedGameId;
    setExpandedKey(null);
    setOpenDropdownKey(null);
    // A page entered from /games keeps the game context; a directly opened post
    // still closes to the index. Closing a post of another game never moves the
    // scrim there: it returns to the route game the reader came from.
    const exitGameTitle = focusedGameTitle;
    const exitPath = exitGameTitle ? buildGamePath(exitGameTitle) : '/';
    if (normalizePathname(window.location.pathname) !== normalizePathname(exitPath)) {
      window.history.pushState({}, '', exitPath);
    }
    const exitGame = exitGameTitle
      ? groups.find((group) => group.title === exitGameTitle)
      : undefined;
    setFocusedGameId(exitGame ? exitGame.id : null);
  }, [expandedKey, findPatchByKey, focusedGameId, focusedGameTitle, groups]);

  const handleDownload = useCallback((url: string, fileName: string) => {
    const trimmed = typeof url === 'string' ? url.trim() : '';
    if (!trimmed || trimmed === '#' || !isSafeUrl(trimmed)) {
      setNotice(`'${fileName || '파일'}' 파일이 아직 준비되지 않았습니다.`);
      return;
    }

    const link = document.createElement('a');
    link.href = trimmed;
    if (isExternalHttpUrl(trimmed)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    } else {
      link.download = fileName;
    }
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, []);

  return (
    <div className="flex-1 text-gray-900 font-sans flex flex-col items-center">
      <div
        data-game-scrim
        data-active={isFocusMode && focusInView ? 'true' : 'false'}
        aria-hidden="true"
      />
      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="fixed top-4 right-4 z-50 max-w-sm bg-gray-900 text-white text-sm font-medium px-4 py-3 rounded-xl shadow-lg flex items-center gap-3"
        >
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="알림 닫기"
            className="text-gray-300 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <main className="max-w-5xl mx-auto px-6 w-full my-auto py-12 md:py-20">
        {expandedKey === null && (
          <h1 className="sr-only">
            {focusedGameTitle ? `${focusedGameTitle} | K-Patch` : DEFAULT_TITLE}
          </h1>
        )}
        <div className="flex flex-col">
          {groups.map((group) => (
            <GameGroupCard
              key={group.id}
              group={group}
              detailStates={detailStates}
              expandedKey={expandedKey}
              isGameDimmed={isFocusMode && focusedGameId !== group.id}
              isGameFocused={isFocusMode && focusedGameId === group.id}
              openDropdownKey={openDropdownKey}
              hashSyncTick={hashSyncTick}
              onExpand={handleExpand}
              onClose={handleClose}
              onToggleDropdown={setOpenDropdownKey}
              onDownload={handleDownload}
              onRequestDetail={requestDetail}
              onResolvePatchLink={resolvePatchTarget}
            />
          ))}
        </div>

        {groups.length === 0 && (
          <div className="py-24 text-center">
            <div className="text-gray-400 mb-3 text-5xl">📂</div>
            <div className="text-gray-800 font-bold mb-2 text-xl">
              등록된 패치가 없습니다.
            </div>
            <p className="text-base text-gray-500">
              새로운 게임 패치가 등록되면 이곳에 표시됩니다.
            </p>
          </div>
        )}
      </main>
    </div>
  );
};

export default App;
