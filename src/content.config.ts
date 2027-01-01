import { defineCollection } from 'astro:content';
import { z } from 'astro/zod';
import { glob } from 'astro/loaders';
import { GAME_ID_RE } from './utils/gameRoutes.ts';

function isValidCalendarDate(val: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
    const [y, m, d] = val.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
        dt.getUTCFullYear() === y &&
        dt.getUTCMonth() === m - 1 &&
        dt.getUTCDate() === d
    );
}

const versionDateSchema = z
    .union([z.string(), z.date()])
    .transform((val) => {
        if (val instanceof Date) {
            return val.toISOString().split('T')[0];
        }
        return val.trim();
    })
    .refine(isValidCalendarDate, {
        message: 'versionDate must be a valid YYYY-MM-DD calendar date',
    });

/**
 * One game is one folder: `src/content/games/<game>/_meta.yaml` holds its
 * metadata and its patches sit next to it. The folder name is the game id, so
 * the id can never disagree with where the file lives. A folder that is not a
 * valid id would leak into `/data/patches/<id>/` URLs, so it fails the build.
 */
function gameIdFromEntry(entry: string): string {
    const [gameId] = entry.split('/');
    if (!GAME_ID_RE.test(gameId)) {
        throw new Error(
            `Content file "${entry}" must live in src/content/games/<game>/ where <game> matches ${GAME_ID_RE}`
        );
    }
    return gameId;
}

const gamesCollection = defineCollection({
    loader: glob({
        pattern: '*/_meta.{yaml,yml}',
        base: './src/content/games',
        generateId: ({ entry }) => gameIdFromEntry(entry),
    }),
    schema: z.object({
        title: z.string().min(1),
        titleEn: z.string().min(1).optional(),
        url: z.string().optional(),
        imageUrl: z.string().min(1),
        order: z.number().int().optional(),
    }),
});

/**
 * Patches share the games tree: a patch id is `<game>/<file>`, so the game is
 * the first path segment of the id and is never repeated in the frontmatter.
 */
const patchesCollection = defineCollection({
    loader: glob({
        pattern: '**/[^_]*.{md,mdx}',
        base: './src/content/games',
        generateId: ({ entry }) => entry.replace(/\.[^/.]+$/, ''),
    }),
    schema: z.object({
        slug: z.string().optional(),
        legacySlug: z.string().optional(),
        title: z.string().min(1),
        summary: z.string().optional(),
        order: z.number().int().optional(),
        kind: z.enum(['mod', 'guide']).default('mod'),
        url: z.string().optional(),
        imageUrl: z.string().optional(),
        versionDate: versionDateSchema.optional(),
        downloadCount: z.number().default(0),
        files: z
            .array(
                z.object({
                    name: z.string().optional(),
                    size: z.string().optional(),
                    url: z.string().optional(),
                })
            )
            .optional()
            .default([]),
        sources: z
            .array(
                z.object({
                    name: z.string(),
                    url: z.string(),
                })
            )
            .optional(),
        images: z.array(z.string()).optional(),
    }),
});

export const collections = {
    games: gamesCollection,
    patches: patchesCollection,
};
