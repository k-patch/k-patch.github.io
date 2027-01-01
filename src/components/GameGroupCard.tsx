import React from 'react';
import type { GameGroup, GamePatch, PatchDetailState } from '../types';
import PatchItem from './PatchItem';
import { Sparkles } from 'lucide-react';

interface GameGroupCardProps {
  group: GameGroup;
  detailStates: Record<string, PatchDetailState>;
  expandedKey: string | null;
  isGameDimmed: boolean;
  isGameFocused: boolean;
  openDropdownKey: string | null;
  hashSyncTick: number;
  onExpand: (key: string) => void;
  onClose: () => void;
  onToggleDropdown: (key: string | null) => void;
  onDownload: (url: string, fileName: string) => void;
  onRequestDetail: (key: string) => void;
  onResolvePatchLink: (gameSegment: string, slug: string) => GamePatch | undefined;
}

const GameGroupCard: React.FC<GameGroupCardProps> = ({
  group,
  detailStates,
  expandedKey,
  isGameDimmed,
  isGameFocused,
  openDropdownKey,
  hashSyncTick,
  onExpand,
  onClose,
  onToggleDropdown,
  onDownload,
  onRequestDetail,
  onResolvePatchLink,
}) => {
  const headingId = `game-group-heading-${group.id}`;
  const isRecent = group.isRecent;
  const modCount = group.patches.filter((patch) => patch.kind !== 'guide').length;

  const thumbnailImg = (
    <img
      src={group.imageUrl}
      alt={group.title}
      className="w-full h-full object-cover transition-transform duration-200 ease-out motion-reduce:transition-none group-hover/thumb:scale-105"
    />
  );

  return (
    <section
      data-game-group={group.id}
      data-game-group-dimmed={isGameDimmed ? 'true' : 'false'}
      data-game-focus={isGameFocused ? 'true' : 'false'}
      aria-labelledby={headingId}
      className="py-8 border-b border-gray-200 last:border-0 flex flex-col md:flex-row items-start gap-6"
    >
      {/* Left Column: Game Thumbnail & Metadata */}
      <div className="w-full md:w-[230px] flex-shrink-0">
        <div
          data-game-thumbnail
          className="w-full aspect-[460/215] rounded-xl overflow-hidden bg-gray-200 shadow-md group/thumb"
        >
          {group.url ? (
            <a
              href={group.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block w-full h-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 rounded-xl"
            >
              {thumbnailImg}
            </a>
          ) : (
            thumbnailImg
          )}
        </div>

        {group.titleEn && (
          <p
            data-game-title-en
            className="mt-3 text-xs font-medium tracking-wide text-gray-500 leading-tight"
          >
            {group.titleEn}
          </p>
        )}
        <h2
          id={headingId}
          className={`${group.titleEn ? 'mt-0' : 'mt-3'} text-lg font-bold text-gray-900 leading-snug`}
        >
          {group.title}
        </h2>

        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-gray-500">
          <span data-mod-count={modCount}>모드·패치 {modCount}개</span>
          <div className="flex items-center gap-1 font-mono font-semibold text-gray-700">
            {isRecent && <Sparkles className="w-3.5 h-3.5 text-amber-400" />}
            <span data-group-date={group.latestVersionDate}>
              {group.latestVersionDate}
            </span>
          </div>
        </div>
      </div>

      {/* Right Column: Patch List */}
      <div className="flex-1 min-w-0 w-full flex flex-col divide-y divide-gray-200/80">
        {group.patches.map((patch) => {
          // Rows in the other games already sit under the scrim; only the
          // focused card's siblings take the extra 0.6 row step.
          const isDimmed =
            expandedKey !== null &&
            expandedKey !== patch.patchKey &&
            openDropdownKey !== patch.patchKey &&
            !isGameDimmed;

          return (
            <PatchItem
              key={patch.patchKey}
              patch={patch}
              detailState={detailStates[patch.patchKey]}
              isExpanded={expandedKey === patch.patchKey}
              isDimmed={isDimmed}
              isDropdownOpen={openDropdownKey === patch.patchKey}
              hashSyncTick={hashSyncTick}
              onExpand={() => onExpand(patch.patchKey)}
              onClose={onClose}
              onToggleDropdown={(open) =>
                onToggleDropdown(open ? patch.patchKey : null)
              }
              onDownload={onDownload}
              onRequestDetail={onRequestDetail}
              onResolvePatchLink={onResolvePatchLink}
            />
          );
        })}
      </div>
    </section>
  );
};

export default GameGroupCard;
