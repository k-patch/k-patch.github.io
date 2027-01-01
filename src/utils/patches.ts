import type { GameGroup, GamePatch, PatchDetail, PatchKind } from '../types.ts';
import { patchKey, patchPanelId } from './gameRoutes.ts';
import { getFileNameFromUrl } from './fileHelpers.ts';
import {
  extractPlainSummary,
  isRecentVersionDate,
  parsePatchSections,
} from './patchShared.ts';
import {
  sanitizeOptionalUrl,
  sanitizeRequiredUrl,
  validateSlug,
} from './urlSafety.ts';

export { extractPlainSummary, isRecentVersionDate, parsePatchSections };
export type { ParsedPatchSections } from './patchShared.ts';

export interface GameCollectionEntry {
  id: string;
  data: {
    title: string;
    titleEn?: string;
    url?: string;
    imageUrl: string;
    order?: number;
  };
}

export interface PatchCollectionEntry {
  id: string;
  body?: string;
  data: {
    slug?: string;
    legacySlug?: string;
    title: string;
    summary?: string;
    order?: number;
    kind?: PatchKind;
    url?: string;
    imageUrl?: string;
    versionDate?: string;
    downloadCount?: number;
    files?: Array<{ name?: string; url?: string }>;
    sources?: Array<{ name: string; url: string }>;
    images?: string[];
  };
}

export function groupAndSortPatches(
  games: GameCollectionEntry[],
  patches: PatchCollectionEntry[]
): GameGroup[] {
  const gamesById = new Map<
    string,
    {
      id: string;
      title: string;
      titleEn?: string;
      url?: string;
      imageUrl: string;
      order?: number;
    }
  >();

  for (const gameEntry of games) {
    const sanitizedGameUrl = sanitizeOptionalUrl(
      gameEntry.data.url,
      `games/${gameEntry.id}/_meta.yaml.url`
    );
    const sanitizedGameImage = sanitizeRequiredUrl(
      gameEntry.data.imageUrl,
      `games/${gameEntry.id}/_meta.yaml.imageUrl`
    );

    gamesById.set(gameEntry.id, {
      id: gameEntry.id,
      title: gameEntry.data.title,
      titleEn: gameEntry.data.titleEn,
      url: sanitizedGameUrl,
      imageUrl: sanitizedGameImage,
      order: gameEntry.data.order,
    });
  }

  // Slugs are unique per game only: `모드-로더-설치-방법` exists in three games.
  // Identity is therefore `${gameId}/${slug}`, and the flattened DOM id must not
  // collide across the catalog either.
  const seenKeys = new Map<string, string>();
  const seenLegacySlugs = new Map<string, string>();
  const seenPanelIds = new Map<string, string>();
  const patchesByGame = new Map<string, GamePatch[]>();
  const todayStr = new Date().toISOString().split('T')[0];

  for (const patchEntry of patches) {
    // The folder under `src/content/games` is the game, so the first segment of
    // the entry id is the only game reference a patch has.
    const gameId = patchEntry.id.split('/')[0];

    const parentGame = gamesById.get(gameId);
    if (!parentGame) {
      throw new Error(
        `Patch "${patchEntry.id}" references unknown game "${gameId}"`
      );
    }

    const slug = validateSlug(
      patchEntry.data.slug ?? patchEntry.id,
      patchEntry.id
    );
    const identity = patchKey(parentGame.id, slug);
    const identityKey = identity.toLowerCase();
    if (seenKeys.has(identityKey)) {
      throw new Error(
        `Duplicate patch slug "${slug}" in game "${parentGame.id}" (${seenKeys.get(identityKey)} and ${patchEntry.id})`
      );
    }
    seenKeys.set(identityKey, patchEntry.id);

    const panelId = patchPanelId(parentGame.id, slug);
    if (seenPanelIds.has(panelId)) {
      throw new Error(
        `Patch row id "${panelId}" collides (${seenPanelIds.get(panelId)} and ${patchEntry.id})`
      );
    }
    seenPanelIds.set(panelId, patchEntry.id);

    // The old URL was globally unique, so a retired slug may not be reused by
    // another patch: that would leave two pages claiming the same redirect.
    const legacySlug =
      patchEntry.data.legacySlug === undefined
        ? undefined
        : validateSlug(
            patchEntry.data.legacySlug,
            `${patchEntry.id}.legacySlug`
          );
    if (legacySlug) {
      const legacyKey = legacySlug.toLowerCase();
      if (seenLegacySlugs.has(legacyKey)) {
        throw new Error(
          `Duplicate legacySlug "${legacySlug}" (${seenLegacySlugs.get(legacyKey)} and ${patchEntry.id})`
        );
      }
      seenLegacySlugs.set(legacyKey, patchEntry.id);
    }

    const patchUrl = sanitizeOptionalUrl(
      patchEntry.data.url,
      `patches/${patchEntry.id}.url`
    );
    const patchImage = sanitizeOptionalUrl(
      patchEntry.data.imageUrl,
      `patches/${patchEntry.id}.imageUrl`
    );

    const files = (patchEntry.data.files ?? []).map((file, idx) => {
      const safeFileUrl = sanitizeOptionalUrl(
        file.url,
        `patches/${patchEntry.id}.files[${idx}].url`
      );
      const fileName = getFileNameFromUrl(safeFileUrl ?? '');
      const label = file.name?.trim() || undefined;
      return {
        name: fileName || label || '',
        label: fileName ? label : undefined,
        downloadName: fileName,
        url: safeFileUrl,
      };
    });

    const sources = patchEntry.data.sources?.map((src, idx) => ({
      name: src.name,
      url: sanitizeRequiredUrl(
        src.url,
        `patches/${patchEntry.id}.sources[${idx}].url`
      ),
    }));

    const images = patchEntry.data.images?.map((img, idx) =>
      sanitizeRequiredUrl(img, `patches/${patchEntry.id}.images[${idx}]`)
    );

    const sections = parsePatchSections(patchEntry.body ?? '');
    const versionDate = patchEntry.data.versionDate || todayStr;

    const patchObj: GamePatch = {
      gameId: parentGame.id,
      gameTitle: parentGame.title,
      slug,
      patchKey: identity,
      ...(legacySlug ? { legacySlug } : {}),
      title: patchEntry.data.title,
      summary: patchEntry.data.summary,
      summaryText:
        extractPlainSummary(patchEntry.data.summary?.trim() || '', 110) ||
        extractPlainSummary(sections.description, 110),
      order: patchEntry.data.order,
      kind: patchEntry.data.kind ?? 'mod',
      url: patchUrl ?? parentGame.url,
      imageUrl: patchImage ?? parentGame.imageUrl,
      versionDate,
      isRecent: isRecentVersionDate(versionDate),
      hasInstallation: Boolean(sections.installation),
      hasChangelog: Boolean(sections.changelog),
      downloadCount: patchEntry.data.downloadCount ?? 0,
      files,
      sources,
      images,
      description: sections.description,
      installation: sections.installation,
      changelog: sections.changelog,
    };

    const list = patchesByGame.get(parentGame.id) ?? [];
    list.push(patchObj);
    patchesByGame.set(parentGame.id, list);
  }

  const groups: GameGroup[] = [];
  for (const [gameId, game] of gamesById.entries()) {
    const gamePatches = patchesByGame.get(gameId);
    if (!gamePatches || gamePatches.length === 0) {
      continue;
    }

    gamePatches.sort((a, b) => {
      const aGuide = a.kind === 'guide';
      const bGuide = b.kind === 'guide';
      if (aGuide !== bGuide) return aGuide ? -1 : 1;
      const aOrd = a.order ?? Infinity;
      const bOrd = b.order ?? Infinity;
      if (aOrd !== bOrd) return aOrd < bOrd ? -1 : 1;
      const dateDiff = b.versionDate.localeCompare(a.versionDate);
      if (dateDiff !== 0) return dateDiff;
      return a.slug.localeCompare(b.slug);
    });

    // A guide-only group still needs a date for stable group ordering.
    const datePatches = gamePatches.filter((p) => p.kind !== 'guide');
    const dateSource = datePatches.length > 0 ? datePatches : gamePatches;
    let latestVersionDate = dateSource[0].versionDate;
    for (const p of dateSource) {
      if (p.versionDate > latestVersionDate) {
        latestVersionDate = p.versionDate;
      }
    }

    groups.push({
      id: game.id,
      title: game.title,
      titleEn: game.titleEn,
      url: game.url,
      imageUrl: game.imageUrl,
      order: game.order,
      latestVersionDate,
      isRecent: isRecentVersionDate(latestVersionDate),
      patches: gamePatches,
    });
  }

  groups.sort((a, b) => {
    const aOrd = a.order ?? Infinity;
    const bOrd = b.order ?? Infinity;
    if (aOrd !== bOrd) return aOrd < bOrd ? -1 : 1;
    const dateDiff = b.latestVersionDate.localeCompare(a.latestVersionDate);
    if (dateDiff !== 0) return dateDiff;
    return a.id.localeCompare(b.id);
  });

  return groups;
}

export async function loadPatchCatalog(): Promise<GameGroup[]> {
  const { getCollection } = await import('astro:content');
  const [games, patches] = await Promise.all([
    getCollection('games'),
    getCollection('patches'),
  ]);
  return groupAndSortPatches(
    games as unknown as GameCollectionEntry[],
    patches as unknown as PatchCollectionEntry[]
  );
}

/**
 * Strips per-patch markdown bodies so the list payload stays small on first load.
 * Returns new objects: the input catalog must not be mutated, because detail
 * pages build their `PatchDetail` from the same in-memory catalog.
 */
export function toPatchList(groups: GameGroup[]): GameGroup[] {
  return groups.map((group) => ({
    ...group,
    patches: group.patches.map((patch) => {
      // `legacySlug` belongs to the redirect stub, which builds from the full
      // catalog; the island payload does not need it.
      const { description, installation, changelog, legacySlug, ...rest } = patch;
      return rest;
    }),
  }));
}

export function toPatchDetail(patch: GamePatch): PatchDetail {
  return {
    slug: patch.slug,
    patchKey: patch.patchKey,
    description: patch.description ?? '',
    ...(patch.installation ? { installation: patch.installation } : {}),
    ...(patch.changelog ? { changelog: patch.changelog } : {}),
  };
}
