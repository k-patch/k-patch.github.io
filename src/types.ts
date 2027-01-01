export interface PatchFile {
  name: string;
  label?: string;
  url?: string;
  downloadName?: string;
}

export type PatchKind = 'mod' | 'guide';

export interface GamePatch {
  gameId: string;
  gameTitle: string;
  slug: string;
  /** `${gameId}/${slug}`: the only identity that survives per-game slug reuse. */
  patchKey: string;
  /** The pre-migration globally unique slug, when this patch has an old URL. */
  legacySlug?: string;
  title: string;
  summary?: string;
  summaryText: string;
  order?: number;
  kind: PatchKind;
  imageUrl: string;
  versionDate: string;
  isRecent: boolean;
  hasInstallation: boolean;
  hasChangelog: boolean;
  description?: string;
  installation?: string;
  changelog?: string;
  downloadCount: number;
  files: PatchFile[];
  sources?: { name: string; url: string }[];
  images?: string[];
  url?: string;
}

export interface GameGroup {
  id: string;
  title: string;
  titleEn?: string;
  url?: string;
  imageUrl: string;
  order?: number;
  latestVersionDate: string;
  isRecent: boolean;
  patches: GamePatch[];
}

export interface PatchDetail {
  slug: string;
  patchKey: string;
  description: string;
  installation?: string;
  changelog?: string;
}

export type PatchDetailState =
  | { status: 'loading' }
  | { status: 'ready'; detail: PatchDetail }
  | { status: 'error' };

export interface NewPatchForm {
  title: string;
  description: string;
}
