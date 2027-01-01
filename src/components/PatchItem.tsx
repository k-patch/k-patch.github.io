import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { GamePatch, PatchDetailState } from '../types';
import { safeMarkdownUrlTransform } from '../utils/urlSafety';
import { resolvePatchLink } from '../utils/patchLinks';
import {
  buildGamePostAddress,
  buildGamePostPath,
  matchesGamePostPath,
  normalizePathname,
  patchPanelId,
} from '../utils/gameRoutes';
import {
  Sparkles,
  ExternalLink,
  X,
  Link as LinkIcon,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Download,
} from 'lucide-react';

type TabId = 'description' | 'installation' | 'changelog';

interface PatchMarkdownImageProps {
  src?: string;
  alt?: string;
  title?: string;
  onOpen: (src: string, caption: string, el: HTMLButtonElement | null) => void;
}

const PatchMarkdownImage: React.FC<PatchMarkdownImageProps> = ({
  src,
  alt,
  title,
  onOpen,
}) => {
  const safeSrc = typeof src === 'string' ? src.trim() : '';
  const caption = typeof title === 'string' ? title.trim() : '';

  if (!safeSrc) return null;

  return (
    <span className="patch-figure">
      <button
        type="button"
        onClick={(e) => onOpen(safeSrc, caption, e.currentTarget)}
        aria-label={`${alt || '이미지'} 확대 보기`}
        className="patch-figure-button focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2"
      >
        <img src={safeSrc} alt={alt || ''} loading="lazy" decoding="async" />
      </button>
      {caption ? <span className="patch-figure-caption">{caption}</span> : null}
    </span>
  );
};

function findPatchToggle(patch: GamePatch): HTMLButtonElement | null {
  const item = document.querySelector<HTMLElement>(
    `[data-patch-item="${CSS.escape(patch.patchKey)}"]`
  );
  if (!item) return null;
  const panelId = patchPanelId(patch.gameId, patch.slug);
  for (const button of item.querySelectorAll<HTMLButtonElement>('button[aria-controls]')) {
    if (button.getAttribute('aria-controls') === panelId) return button;
  }
  return null;
}

// The row toggle already pushed `/games/<game>/<slug>/`; add the linked tab hash
// to that same history entry and let the target row's hash listener select it.
function applyTargetHash(patch: GamePatch, hash: string): void {
  if (!hash) return;
  const target = buildGamePostAddress(patch.gameTitle, patch.slug);
  if (
    normalizePathname(window.location.pathname) === normalizePathname(target) &&
    window.location.hash === `#${hash}`
  ) {
    return;
  }
  window.history.replaceState(window.history.state, '', `${target}#${hash}`);
  window.dispatchEvent(new Event('hashchange'));
}

interface PatchItemProps {
  patch: GamePatch;
  detailState?: PatchDetailState;
  isExpanded: boolean;
  isDimmed: boolean;
  isDropdownOpen: boolean;
  hashSyncTick: number;
  onExpand: () => void;
  onClose: () => void;
  onToggleDropdown: (open: boolean) => void;
  onDownload: (url: string, fileName: string) => void;
  onRequestDetail: (key: string) => void;
  onResolvePatchLink: (gameSegment: string, slug: string) => GamePatch | undefined;
}

const PatchItem: React.FC<PatchItemProps> = ({
  patch,
  detailState,
  isExpanded,
  isDimmed,
  isDropdownOpen,
  hashSyncTick,
  onExpand,
  onClose,
  onToggleDropdown,
  onDownload,
  onRequestDetail,
  onResolvePatchLink,
}) => {
  const [activeTab, setActiveTab] = useState<TabId>('description');
  const [lightbox, setLightbox] = useState<{
    images: { src: string; caption: string }[];
    index: number;
  } | null>(null);
  const lightboxOpen = lightbox !== null;

  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const focusContentRef = useRef(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const dropdownBtnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const lightboxCloseBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasExpandedRef = useRef(isExpanded);
  const suppressCollapseFocusRef = useRef(false);

  // Drag to scroll carousel (mouse only; touch keeps native scrolling).
  const carouselRef = useRef<HTMLDivElement>(null);
  const carouselTrackRef = useRef<HTMLDivElement>(null);
  const dragPointerId = useRef<number | null>(null);
  const dragStartX = useRef(0);
  const dragScrollLeft = useRef(0);
  const dragMaxScroll = useRef(0);
  const hasDragged = useRef(false);
  const detachDragListeners = useRef<(() => void) | null>(null);
  const overscrollRef = useRef(0);
  // Fling sampler: recent pointer positions; velocity is derived from the last
  // pointer interval at release so a pause or a decelerating finish cannot carry
  // the earlier speed.
  const pointerSamples = useRef<{ t: number; x: number }[]>([]);
  const flingFrame = useRef<number | null>(null);
  // Stable indirection so `markdownComponents` can keep `[]` deps: a new component
  // identity would remount every markdown image and drop focus.
  const openFigureRef = useRef<
    (src: string, caption: string, el: HTMLElement | null) => void
  >(() => {});
  const openCarouselRef = useRef<(index: number) => void>(() => {});

  const panelId = patchPanelId(patch.gameId, patch.slug);
  const detail = detailState?.status === 'ready' ? detailState.detail : undefined;
  const detailFailed = detailState?.status === 'error';
  const isRecent = patch.isRecent;
  const isGuide = patch.kind === 'guide';
  const summaryText = patch.summaryText;
  const postPath = buildGamePostPath(patch.gameTitle, patch.slug);
  const stepLightbox = useCallback((delta: number) => {
    setLightbox((prev) => {
      if (!prev || prev.images.length < 2) return prev;
      const nextIndex =
        (prev.index + delta + prev.images.length) % prev.images.length;
      return { ...prev, index: nextIndex };
    });
  }, []);

  // Rubber-band resistance for the carousel: 1px of pointer travel beyond an edge
  // maps to a shrinking offset, capped at 80px.
  const resist = (overflow: number) =>
    Math.sign(overflow) * Math.min(80, Math.sqrt(Math.abs(overflow)) * 4);

  const applyOverscroll = (offset: number) => {
    overscrollRef.current = offset;
    const track = carouselTrackRef.current;
    if (!track) return;
    track.style.transform = offset === 0 ? '' : `translate3d(${offset}px, 0, 0)`;
  };

  const cancelGlide = () => {
    if (flingFrame.current !== null) {
      cancelAnimationFrame(flingFrame.current);
      flingFrame.current = null;
    }
    const scroller = carouselRef.current;
    if (scroller) scroller.dataset.flinging = 'false';
  };

  // Inertial glide: exponential decay integrated per frame, clamped to the
  // pre-drag range. A float position is written without reading it back so
  // device-pixel rounding cannot bias the decay. A press, collapse or wheel
  // cancels the loop synchronously.
  const startFling = (initialVelocity: number) => {
    cancelGlide();
    const scroller = carouselRef.current;
    if (!scroller) return;
    const max = dragMaxScroll.current;
    const tau = 325;
    const cap = Math.min(max, scroller.clientWidth * 0.9);
    const cappedVelocity =
      Math.sign(initialVelocity) *
      Math.min(Math.abs(initialVelocity), cap / tau);
    if (Math.abs(cappedVelocity) < 0.05) return;

    let velocity = cappedVelocity;
    let position = scroller.scrollLeft;
    let last = performance.now();
    scroller.dataset.flinging = 'true';

    const step = (now: number) => {
      const dt = Math.min(Math.max(now - last, 0), 64);
      last = now;
      if (dt <= 0) {
        flingFrame.current = requestAnimationFrame(step);
        return;
      }
      const decay = Math.exp(-dt / tau);
      const distance = velocity * tau * (1 - decay);
      velocity *= decay;
      position = Math.min(max, Math.max(0, position + distance));
      scroller.scrollLeft = position;
      if (
        Math.abs(velocity) < 0.02 ||
        position <= 0 ||
        position >= max
      ) {
        cancelGlide();
        return;
      }
      flingFrame.current = requestAnimationFrame(step);
    };

    flingFrame.current = requestAnimationFrame(step);
  };

  const resetCarouselOverscroll = () => {
    cancelGlide();
    detachDragListeners.current?.();
    detachDragListeners.current = null;
    dragPointerId.current = null;
    overscrollRef.current = 0;
    const track = carouselTrackRef.current;
    if (!track) return;
    track.dataset.dragging = 'false';
    track.style.transform = '';
  };

  const settleOverscroll = () => {
    overscrollRef.current = 0;
    const track = carouselTrackRef.current;
    if (!track) return;
    track.dataset.dragging = 'false';
    // Flush the re-enabled transition before dropping the transform so the
    // spring-back animates instead of snapping.
    void track.offsetWidth;
    track.style.transform = '';
  };

  // Open a body figure's lightbox with every figure in its own tab section, so
  // previous/next works without closing and reopening. Runs from the stable ref.
  openFigureRef.current = (src, caption, el) => {
    const section = el?.closest<HTMLElement>('[data-tab-section]') ?? null;
    const figures = section
      ? Array.from(section.querySelectorAll<HTMLElement>('.patch-figure'))
      : [];
    const clicked = el?.closest<HTMLElement>('.patch-figure') ?? null;
    const index = clicked ? figures.indexOf(clicked) : -1;
    if (figures.length > 0 && index >= 0) {
      setLightbox({
        images: figures.map((figure) => ({
          src: figure.querySelector('img')?.getAttribute('src') ?? '',
          caption:
            figure.querySelector('.patch-figure-caption')?.textContent?.trim() ?? '',
        })),
        index,
      });
      return;
    }
    setLightbox({ images: [{ src, caption }], index: 0 });
  };

  openCarouselRef.current = (index) => {
    const images = (patch.images ?? []).map((src) => ({ src, caption: '' }));
    if (images.length === 0) return;
    setLightbox({
      images,
      index: Math.min(Math.max(index, 0), images.length - 1),
    });
  };

  // Stable component map: a new function identity per render would remount every
  // markdown image (and drop focus back to <body> when the lightbox opens).
  const markdownComponents = useMemo<Components>(
    () => ({
      img: ({ src, alt, title }) => (
        <PatchMarkdownImage
          src={src}
          alt={alt}
          title={title}
          onOpen={(src, caption, el) => openFigureRef.current(src, caption, el)}
        />
      ),
      a: ({ href, children }) => {
        const link = resolvePatchLink(href);
        const target = link ? onResolvePatchLink(link.game, link.slug) : undefined;
        if (link && target) {
          return (
            <a
              href={href}
              onClick={(event) => {
                if (
                  event.defaultPrevented ||
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                const toggle = findPatchToggle(target);
                if (!toggle) return;
                event.preventDefault();
                if (toggle.getAttribute('aria-expanded') === 'true') {
                  toggle.focus({ preventScroll: true });
                  applyTargetHash(target, link.hash);
                  return;
                }
                // The target row's own control already handles expansion, the
                // URL push, and scroll-on-select; only suppress the closing
                // row's focus restore so it cannot steal the target's focus.
                if (target.patchKey !== patch.patchKey) {
                  suppressCollapseFocusRef.current = true;
                }
                toggle.click();
                toggle.focus({ preventScroll: true });
                applyTargetHash(target, link.hash);
              }}
              className="text-primary-600 hover:text-primary-800 no-underline"
            >
              {children}
            </a>
          );
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary-600 hover:text-primary-800 inline-flex items-center gap-0.5 no-underline"
          >
            {children}
            <ExternalLink className="w-3 h-3" />
          </a>
        );
      },
    }),
    [onResolvePatchLink, patch.patchKey]
  );

  const tabs = [
    { id: 'description' as const, label: '소개' },
    { id: 'installation' as const, label: '설치 방법', hidden: !patch.hasInstallation },
    { id: 'changelog' as const, label: '변경 이력', hidden: !patch.hasChangelog },
  ].filter((t) => !t.hidden);

  const sectionIds: readonly TabId[] = isGuide
    ? (['description'] as const)
    : tabs.map((t) => t.id);
  const sectionClassName =
    'text-base text-gray-600 leading-relaxed prose prose-sm prose-gray max-w-none focus:outline-none [&>p]:mb-2 last:[&>p]:mb-0 prose-a:no-underline prose-img:rounded-lg prose-headings:font-bold prose-code:text-primary-600 prose-pre:bg-gray-50 prose-pre:text-gray-700';

  const sectionContent = (tabId: TabId): string => {
    if (!detail) return '';
    if (tabId === 'description') {
      if (!isGuide) return detail.description;
      return [
        detail.description,
        detail.installation ? `### 설치 방법\n\n${detail.installation}` : '',
        detail.changelog ? `### 변경 이력\n\n${detail.changelog}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');
    }
    if (tabId === 'installation') return detail.installation || '';
    return detail.changelog || '';
  };

  // Fetch the markdown body only when the row is expanded.
  useEffect(() => {
    if (isExpanded && !detail) onRequestDetail(patch.patchKey);
  }, [isExpanded, detail, onRequestDetail, patch.patchKey]);

  // After an explicit retry, keep keyboard focus in the panel once content lands.
  useEffect(() => {
    if (!detail || !focusContentRef.current) return;
    focusContentRef.current = false;
    panelRef.current
      ?.querySelector<HTMLElement>('[data-tab-section]:not([hidden])')
      ?.focus();
  }, [detail]);

  // Sync activeTab from the URL hash when expanded, on popstate, or after a
  // same-page link applies a tab hash. Only the row matching the current patch
  // path may react to a synthetic hashchange during a cross-row navigation.
  const syncTabFromHash = useCallback(() => {
    if (!isExpanded) return;
    if (!matchesGamePostPath(window.location.pathname, patch.gameTitle, patch.slug)) return;
    if (isGuide) {
      setActiveTab('description');
      return;
    }
    let hash = window.location.hash.replace('#', '');
    try {
      hash = decodeURIComponent(hash);
    } catch {
      // Keep the raw fragment when it is not valid percent-encoding.
    }
    if (hash === 'installation' && patch.hasInstallation) {
      setActiveTab('installation');
    } else if (hash === 'changelog' && patch.hasChangelog) {
      setActiveTab('changelog');
    } else if (hash === 'description') {
      setActiveTab('description');
    }
  }, [isExpanded, isGuide, patch.gameTitle, patch.slug, patch.hasInstallation, patch.hasChangelog]);

  useEffect(() => {
    syncTabFromHash();
  }, [syncTabFromHash, hashSyncTick]);

  useEffect(() => {
    if (!isExpanded) return;
    window.addEventListener('hashchange', syncTabFromHash);
    return () => window.removeEventListener('hashchange', syncTabFromHash);
  }, [isExpanded, syncTabFromHash]);

  // Handle collapse: close lightbox, restore focus if inside panel, reset tab if reduced motion
  useEffect(() => {
    if (isExpanded) suppressCollapseFocusRef.current = false;
    if (wasExpandedRef.current && !isExpanded) {
      setLightbox(null);
      resetCarouselOverscroll();
      if (
        !suppressCollapseFocusRef.current &&
        panelRef.current &&
        document.activeElement &&
        panelRef.current.contains(document.activeElement)
      ) {
        toggleBtnRef.current?.focus();
      }
      suppressCollapseFocusRef.current = false;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        setActiveTab('description');
      }
    }
    wasExpandedRef.current = isExpanded;
  }, [isExpanded]);

  // Outside pointerdown & Escape for dropdown
  useEffect(() => {
    if (!isDropdownOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node)
      ) {
        onToggleDropdown(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onToggleDropdown(false);
        dropdownBtnRef.current?.focus();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isDropdownOpen, onToggleDropdown]);

  // Lightbox lifecycle: body scroll lock, focus trap, Escape/arrow keys, focus
  // restoration. Keyed on the open flag so navigating never re-runs the setup
  // (which would re-capture focus and toggle the scroll lock).
  useEffect(() => {
    if (!lightboxOpen) return;

    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      lightboxCloseBtnRef.current?.focus();
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setLightbox(null);
        return;
      }

      // Leave browser/OS shortcuts (Alt+Left = Back, Cmd/Ctrl+Arrow) alone.
      if (!e.altKey && !e.metaKey && !e.ctrlKey) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          stepLightbox(-1);
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          stepLightbox(1);
          return;
        }
      }

      if (e.key === 'Tab' && lightboxRef.current) {
        const focusables = lightboxRef.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = prevOverflow;
      previousFocusRef.current?.focus();
    };
  }, [lightboxOpen, stepLightbox]);

  // Never leave a drag listener or a mid-flight overscroll behind on unmount.
  useEffect(() => () => resetCarouselOverscroll(), []);

  const handleTabClick = (tabId: TabId) => {
    setActiveTab(tabId);
    if (matchesGamePostPath(window.location.pathname, patch.gameTitle, patch.slug)) {
      window.history.replaceState(
        null,
        '',
        `${buildGamePostAddress(patch.gameTitle, patch.slug)}#${tabId}`
      );
    }
  };

  const handlePanelTransitionEnd = (e: React.TransitionEvent<HTMLDivElement>) => {
    if (
      e.target === e.currentTarget &&
      e.propertyName === 'grid-template-rows' &&
      !isExpanded
    ) {
      setActiveTab('description');
    }
  };

  const handleCarouselPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Whatever the pointer type or button, a new press stops an in-flight glide
    // before anything is measured.
    cancelGlide();

    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Every new pointer gesture clears the drag flag, touch included: otherwise a
    // tap right after a mouse drag would be swallowed as a drag-release click.
    // A second pointer during an active gesture is ignored.
    if (dragPointerId.current !== null) return;
    hasDragged.current = false;
    pointerSamples.current = [];
    // Desktop-only elasticity: touch keeps the browser's native momentum scroll.
    if (e.pointerType !== 'mouse') return;

    const scroller = carouselRef.current;
    const track = carouselTrackRef.current;
    if (!scroller || !track) return;
    if (scroller.scrollWidth - scroller.clientWidth <= 0) return;

    dragPointerId.current = e.pointerId;
    dragStartX.current = e.clientX;
    dragScrollLeft.current = scroller.scrollLeft;
    overscrollRef.current = 0;
    track.dataset.dragging = 'true';
    track.style.transform = '';
    // A transformed track enlarges `scrollWidth`, so snapshot the true range
    // before the drag and keep it for the whole gesture.
    void track.offsetWidth;
    dragMaxScroll.current = Math.max(0, scroller.scrollWidth - scroller.clientWidth);

    const finishDrag = (reason: 'release' | 'cancel') => {
      if (dragPointerId.current === null) return;
      dragPointerId.current = null;
      detachDragListeners.current?.();
      detachDragListeners.current = null;

      const el = carouselRef.current;
      const wasDragged = hasDragged.current;
      const reducedMotion = window.matchMedia(
        '(prefers-reduced-motion: reduce)'
      ).matches;
      const left = el ? el.scrollLeft : 0;
      // A transformed track inflates scrollWidth, so the pre-drag snapshot is the
      // only honest range for the edge guard and the distance cap.
      const max = dragMaxScroll.current;

      // Release velocity is the most recent pointer interval, not an average:
      // an average keeps a share of the earlier speed when the user decelerates.
      // Flinging needs at least 4px of recent travel at >= 0.3 px/ms.
      const samples = pointerSamples.current;
      const last = samples[samples.length - 1];
      const idle = !last || performance.now() - last.t > 80;
      let velocity = 0;
      if (!idle && last) {
        const previous = [...samples]
          .reverse()
          .find((sample) => last.t - sample.t >= 4 && sample !== last);
        const dt = previous ? last.t - previous.t : 0;
        const dx = previous ? last.x - previous.x : 0;
        if (previous && Math.abs(dx) >= 4) {
          velocity = Math.max(-4, Math.min(4, -dx / dt));
        }
      }

      settleOverscroll();

      if (
        reason !== 'release' ||
        !wasDragged ||
        idle ||
        reducedMotion ||
        !el ||
        Math.abs(velocity) < 0.3 ||
        left <= 0.5 ||
        left >= max - 0.5
      ) {
        return;
      }

      startFling(velocity);
    };

    const handleMove = (event: PointerEvent) => {
      if (event.pointerId !== dragPointerId.current) return;
      // A swallowed pointerup (native drag, OS dialog) must not keep moving.
      if (event.buttons === 0) {
        finishDrag('cancel');
        return;
      }
      const el = carouselRef.current;
      const trackEl = carouselTrackRef.current;
      if (!el || !trackEl) return;

      const dx = event.clientX - dragStartX.current;
      if (!hasDragged.current) {
        if (Math.abs(dx) <= 4) return;
        hasDragged.current = true;
      }

      // Keep a short window of real pointer samples; a delta that spans the dead
      // zone only enters through the first sample and is diluted by the window.
      const now = performance.now();
      const samples = pointerSamples.current;
      samples.push({ t: now, x: event.clientX });
      while (samples.length > 0 && samples[0].t < now - 120) {
        samples.shift();
      }

      const max = dragMaxScroll.current;
      const ideal = dragScrollLeft.current - dx;
      if (ideal < 0) {
        el.scrollLeft = 0;
        applyOverscroll(-resist(ideal));
      } else if (ideal > max) {
        el.scrollLeft = max;
        applyOverscroll(-resist(ideal - max));
      } else {
        el.scrollLeft = ideal;
        if (overscrollRef.current !== 0) applyOverscroll(0);
      }
    };

    const handleEnd = (event: PointerEvent) => {
      if (event.pointerId !== dragPointerId.current) return;
      finishDrag(event.type === 'pointerup' ? 'release' : 'cancel');
    };

    const handleCancel = () => finishDrag('cancel');

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') finishDrag('cancel');
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
    // A release outside the browser window never reaches the document; blur ends
    // the gesture so the track cannot stay stretched with its transition off.
    window.addEventListener('blur', handleCancel);
    document.addEventListener('visibilitychange', handleVisibility);
    detachDragListeners.current = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);
      window.removeEventListener('blur', handleCancel);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  };

  const currentImage = lightbox ? lightbox.images[lightbox.index] : null;
  const hasMultipleImages = (lightbox?.images.length ?? 0) > 1;

  return (
    <article
      data-patch-item={patch.patchKey}
      data-patch-kind={patch.kind}
      data-expanded={isExpanded ? 'true' : 'false'}
      className={`py-4 first:pt-0 last:pb-0 ${
        isDropdownOpen ? 'relative z-30' : 'relative'
      }`}
    >
      {/* Header Row */}
      <div
        data-patch-row
        data-dimmed={isDimmed ? 'true' : 'false'}
        tabIndex={-1}
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"
      >
        <button
          ref={toggleBtnRef}
          type="button"
          aria-expanded={isExpanded}
          aria-controls={panelId}
          onClick={() => (isExpanded ? onClose() : onExpand())}
          className="flex-1 min-w-0 text-left group/toggle flex items-start gap-2.5 rounded-lg p-1.5 -m-1.5 hover:bg-gray-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2"
        >
          <span className="mt-1 flex-shrink-0 text-gray-400 group-hover/toggle:text-primary-600 transition-colors">
            {isExpanded ? (
              <ChevronDown className="w-5 h-5" />
            ) : (
              <ChevronRight className="w-5 h-5" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              {isGuide && (
                <span
                  data-patch-guide-badge
                  className="inline-flex items-center rounded-full bg-primary-50 px-2 py-0.5 text-[11px] font-bold text-primary-700"
                >
                  필수
                </span>
              )}
              {isExpanded ? (
                <h1
                  data-patch-title
                  className="text-base md:text-lg font-bold text-gray-900 group-hover/toggle:text-primary-700 transition-colors"
                >
                  {!patch.title.includes(patch.gameTitle) && (
                    <span className="sr-only">{patch.gameTitle} - </span>
                  )}
                  {patch.title}
                </h1>
              ) : (
                <h3
                  data-patch-title
                  className="text-base md:text-lg font-bold text-gray-900 group-hover/toggle:text-primary-700 transition-colors"
                >
                  {patch.title}
                </h3>
              )}
              {patch.kind !== 'guide' && (
                <span
                  data-patch-version-date={patch.versionDate}
                  className="inline-flex items-center gap-1 text-xs font-mono text-gray-500"
                >
                  {isRecent && (
                    <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  {patch.versionDate}
                </span>
              )}
            </div>
            {!isExpanded && summaryText && (
              <p className="mt-1 text-sm text-gray-500 truncate">
                {summaryText}
              </p>
            )}
          </div>
        </button>

        {/* Sibling Download Control */}
        <div className="flex items-center gap-2 flex-shrink-0 pl-7 sm:pl-0">
          {patch.files.length === 0 ? (
            <button
              type="button"
              disabled
              className="bg-gray-200 text-gray-500 text-sm font-semibold py-2 px-4 rounded-full cursor-not-allowed"
            >
              준비 중
            </button>
          ) : patch.files.length === 1 ? (
            <button
              type="button"
              onClick={() =>
                onDownload(
                  patch.files[0].url || '',
                  patch.files[0].downloadName || patch.files[0].name
                )
              }
              className="bg-primary-600 hover:bg-primary-700 active:bg-primary-800 text-white text-sm font-bold py-2 px-4 rounded-full transition-colors shadow-sm hover:shadow flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2"
            >
              <Download className="w-4 h-4" />
              <span>다운로드</span>
            </button>
          ) : (
            <div
              className="relative"
              ref={dropdownRef}
              onBlur={(e) => {
                if (
                  e.relatedTarget !== null &&
                  !dropdownRef.current?.contains(e.relatedTarget as Node)
                ) {
                  onToggleDropdown(false);
                }
              }}
            >
              <button
                ref={dropdownBtnRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={isDropdownOpen}
                onClick={() => onToggleDropdown(!isDropdownOpen)}
                className={`bg-primary-600 hover:bg-primary-700 active:bg-primary-800 text-white text-sm font-bold py-2 px-4 rounded-full transition-colors shadow-sm hover:shadow flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 ${
                  isDropdownOpen ? 'bg-primary-800 ring-2 ring-primary-300' : ''
                }`}
              >
                <span>파일 선택</span>
                <ChevronDown
                  className={`w-4 h-4 transition-transform duration-200 ${
                    isDropdownOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {isDropdownOpen && (
                <div
                  role="menu"
                  data-file-menu
                  className="absolute top-full mt-2 left-0 sm:left-auto sm:right-0 w-max min-w-[min(16rem,calc(100vw-4rem))] max-w-[calc(100vw-4rem)] sm:max-w-[32rem] bg-white rounded-xl shadow-xl border border-gray-100 overflow-hidden z-40"
                >
                  <div className="py-1">
                    {patch.files.map((file, idx) => (
                      <button
                        key={idx}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onDownload(
                            file.url || '',
                            file.downloadName || file.name
                          );
                          onToggleDropdown(false);
                        }}
                        className="w-full text-left px-4 py-3 hover:bg-gray-50 flex flex-col items-stretch gap-0.5 group/item transition-colors border-b border-gray-50 last:border-0 focus-visible:outline-none focus-visible:bg-gray-50"
                        title={file.label ? `${file.label} — ${file.name}` : file.name}
                      >
                        {file.label && (
                          <span
                            data-file-label
                            className="block w-full min-w-0 text-[11px] leading-4 text-gray-500 truncate"
                          >
                            {file.label}
                          </span>
                        )}
                        <span
                          data-file-name
                          className="block w-full min-w-0 text-sm font-semibold text-gray-800 truncate group-hover/item:text-primary-600"
                        >
                          {file.name}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {/* Visually hidden link keeps the index page crawler-discoverable. */}
          <a
            href={postPath}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
          >
            {patch.title}
          </a>
        </div>
      </div>

      {/* Expandable Accordion Panel */}
      <div
        id={panelId}
        data-patch-panel={panelId}
        className="patch-panel-grid"
        data-open={isExpanded ? 'true' : 'false'}
        onTransitionEnd={handlePanelTransitionEnd}
      >
        <div
          ref={panelRef}
          className="overflow-hidden min-h-0"
          inert={!isExpanded}
          aria-hidden={!isExpanded}
        >
          <div className="pt-4 mt-3 border-t border-gray-200/80 pl-0 sm:pl-6">
            {/* Tabs */}
            {!isGuide && tabs.length > 1 && (
              <div
                data-patch-tabs
                data-active-tab={activeTab}
                className="flex items-center gap-1 bg-gray-100 p-1 rounded-lg w-fit mx-auto mb-4"
              >
                {tabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => handleTabClick(tab.id)}
                    className={`px-3 py-1.5 text-xs font-bold rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${
                      activeTab === tab.id
                        ? 'bg-white text-primary-700 shadow-sm'
                        : 'text-gray-500 hover:text-gray-700 hover:bg-gray-200/60'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            )}

            {/* Frontmatter Images Carousel */}
            {patch.images && patch.images.length > 0 && (
              <div
                ref={carouselRef}
                data-carousel
                onPointerDown={handleCarouselPointerDown}
                onWheel={cancelGlide}
                onClickCapture={(e) => {
                  // A mouse drag ends on a button; do not treat it as a click.
                  // `detail === 0` is a keyboard/programmatic activation.
                  if (hasDragged.current && e.detail !== 0) {
                    e.stopPropagation();
                  }
                }}
                className="overflow-x-auto pb-4 mb-4 hide-scrollbar overscroll-x-contain max-w-full cursor-grab active:cursor-grabbing select-none"
              >
                <div
                  ref={carouselTrackRef}
                  data-carousel-track
                  className="flex w-max gap-3"
                >
                  {patch.images.map((imgUrl, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={(e) => {
                        if (!hasDragged.current || e.detail === 0) {
                          openCarouselRef.current(idx);
                        }
                      }}
                      aria-label={`${patch.title} 스크린샷 ${idx + 1} 확대 보기`}
                      className="flex-shrink-0 rounded-lg overflow-hidden border border-gray-200 shadow-sm hover:opacity-90 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                    >
                      <img
                        src={imgUrl}
                        alt={`${patch.title} 이미지 ${idx + 1}`}
                        loading="lazy"
                        decoding="async"
                        draggable={false}
                        className="h-48 w-auto object-cover"
                      />
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Markdown Body: every available section is rendered so the static
                page carries its full text; only the active one is visible. */}
            {detail ? (
              isGuide ? (
                <div
                  data-tab-section="description"
                  data-guide-merged="true"
                  tabIndex={-1}
                  className={sectionClassName}
                >
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    urlTransform={safeMarkdownUrlTransform}
                    components={markdownComponents}
                  >
                    {sectionContent('description')}
                  </ReactMarkdown>
                </div>
              ) : (
                sectionIds.map((tabId) => (
                  <div
                    key={tabId}
                    data-tab-section={tabId}
                    hidden={activeTab !== tabId}
                    tabIndex={-1}
                    className={sectionClassName}
                  >
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      urlTransform={safeMarkdownUrlTransform}
                      components={markdownComponents}
                    >
                      {sectionContent(tabId)}
                    </ReactMarkdown>
                  </div>
                ))
              )
            ) : isExpanded ? (
              <p
                role="status"
                aria-live="polite"
                className="text-sm text-gray-400"
              >
                {detailFailed ? (
                  <>
                    내용을 불러오지 못했습니다.{' '}
                    <button
                      type="button"
                      onClick={() => {
                        focusContentRef.current = true;
                        onRequestDetail(patch.patchKey);
                      }}
                      className="text-primary-600 hover:text-primary-800 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 rounded"
                    >
                      다시 시도
                    </button>
                  </>
                ) : (
                  '내용을 불러오는 중…'
                )}
              </p>
            ) : null}

            {/* Per-patch Sources */}
            {patch.sources && patch.sources.length > 0 && (
              <div className="mt-4 pt-3 border-t border-gray-100 flex flex-wrap gap-x-4 gap-y-1.5">
                {patch.sources.map((source, idx) => (
                  <a
                    key={idx}
                    href={source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-primary-600 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 rounded"
                  >
                    <LinkIcon className="w-3 h-3 text-gray-400 shrink-0" />
                    <span>{source.name}</span>
                  </a>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Lightbox Portal */}
      {lightbox &&
        currentImage &&
        isExpanded &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={lightboxRef}
            role="dialog"
            aria-modal="true"
            aria-label="이미지 확대 보기"
            aria-describedby={
              currentImage.caption ? `${panelId}-lightbox-caption` : undefined
            }
            className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-fade-in"
            onClick={() => setLightbox(null)}
          >
            <div className="relative max-w-7xl max-h-screen w-full h-full flex items-center justify-center">
              <button
                ref={lightboxCloseBtnRef}
                type="button"
                aria-label="확대 이미지 닫기"
                className="absolute top-4 right-4 p-2 bg-black/50 text-white rounded-full hover:bg-black/70 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                onClick={(e) => {
                  e.stopPropagation();
                  setLightbox(null);
                }}
              >
                <X className="w-6 h-6" />
              </button>
              {hasMultipleImages && (
                <button
                  type="button"
                  aria-label="이전 이미지"
                  onClick={(e) => {
                    e.stopPropagation();
                    stepLightbox(-1);
                  }}
                  className="absolute left-2 sm:left-4 top-1/2 z-10 -translate-y-1/2 p-2 bg-black/50 text-white rounded-full hover:bg-black/70 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <ChevronLeft className="w-7 h-7" />
                </button>
              )}
              <div className="flex max-h-full max-w-full flex-col items-center gap-3">
                <img
                  key={`${lightbox.index}-${currentImage.src}`}
                  src={currentImage.src}
                  alt={currentImage.caption || '확대 이미지'}
                  className="max-w-full max-h-[85vh] object-contain rounded-lg shadow-2xl"
                  onClick={(e) => e.stopPropagation()}
                />
                {currentImage.caption && (
                  <p
                    id={`${panelId}-lightbox-caption`}
                    className="text-sm font-medium text-white/90"
                  >
                    {currentImage.caption}
                  </p>
                )}
                {hasMultipleImages && (
                  <span
                    data-lightbox-counter
                    aria-live="polite"
                    className="text-xs font-medium tabular-nums text-white/80"
                  >
                    {lightbox.index + 1} / {lightbox.images.length}
                  </span>
                )}
              </div>
              {hasMultipleImages && (
                <button
                  type="button"
                  aria-label="다음 이미지"
                  onClick={(e) => {
                    e.stopPropagation();
                    stepLightbox(1);
                  }}
                  className="absolute right-2 sm:right-4 top-1/2 z-10 -translate-y-1/2 p-2 bg-black/50 text-white rounded-full hover:bg-black/70 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <ChevronRight className="w-7 h-7" />
                </button>
              )}
            </div>
          </div>,
          document.body
        )}
    </article>
  );
};

export default PatchItem;
