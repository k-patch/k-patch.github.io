import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { getFileNameFromUrl, getFileSize } from '../src/utils/fileHelpers.ts';
import {
  groupAndSortPatches,
  toPatchDetail,
  toPatchList,
} from '../src/utils/patches.ts';
import {
  buildDetailUrl,
  GAME_ID_RE,
  buildGamePath,
  buildGamePostAddress,
  buildGamePostPath,
  requireGameSegment,
  matchesGamePostPath,
  normalizePathname,
  parseGameParam,
  parseGamePostPath,
  patchKey,
  patchPanelId,
  resolveGameId,
  toGameSegment,
} from '../src/utils/gameRoutes.ts';
import {
  isRecentVersionDate,
  parsePatchSections,
} from '../src/utils/patchShared.ts';
import {
  isSafeUrl,
  safeMarkdownUrlTransform,
  validateSlug,
} from '../src/utils/urlSafety.ts';
import { resolvePatchLink } from '../src/utils/patchLinks.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const CHROMIUM_BIN = process.env.CHROMIUM_BIN || '/usr/bin/chromium-browser';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.dll': 'application/octet-stream',
  '.pak': 'application/octet-stream',
};

const CONTENT_DIR = path.join(ROOT_DIR, 'src/content');

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function splitFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return {
    frontmatter: match ? match[1] : '',
    body: match ? raw.slice(match[0].length) : raw,
  };
}

function parseScalarFields(frontmatter) {
  const fields = {};
  for (const line of frontmatter.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) fields[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

function stripQuotes(value) {
  return value.replace(/^["']|["']$/g, '');
}

function parseFileEntries(frontmatter) {
  const entries = [];
  let current = null;
  let inFiles = false;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (/^files:\s*(\[\s*\])?\s*$/.test(line)) {
      inFiles = true;
      continue;
    }
    if (!inFiles) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      inFiles = false;
      current = null;
      continue;
    }
    const urlMatch = line.match(/^\s*-\s*url:\s*(.+)$/);
    if (urlMatch) {
      current = { url: stripQuotes(urlMatch[1].trim()) };
      entries.push(current);
      continue;
    }
    const fieldMatch = line.match(/^\s+(name|size|label|downloadName):\s*(.+)$/);
    if (fieldMatch && current) {
      current[fieldMatch[1]] = stripQuotes(fieldMatch[2].trim());
    }
  }
  return entries.map((entry) => {
    const fileName = getFileNameFromUrl(entry.url ?? '');
    const label = fileName ? entry.name?.trim() || undefined : undefined;
    return { url: entry.url, fileName, label, name: fileName || label || '' };
  });
}

function parseImages(frontmatter) {
  const images = [];
  let inImages = false;
  for (const line of frontmatter.split(/\r?\n/)) {
    if (/^images:\s*(\[\s*\])?\s*$/.test(line)) {
      inImages = true;
      continue;
    }
    if (!inImages) continue;
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      inImages = false;
      continue;
    }
    const item = line.match(/^\s*-\s*(.+)$/);
    if (item) images.push(stripQuotes(item[1].trim()));
  }
  return images;
}

function normalizeFileIdentity(url) {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed) return { full: '', base: '', remote: false };
  let full = trimmed;
  try {
    full = decodeURIComponent(trimmed);
  } catch {
    // Keep the raw URL when it is not valid percent-encoding.
  }
  return {
    full,
    base: path.basename(getFileNameFromUrl(trimmed)).toLowerCase(),
    remote: /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed),
  };
}

function assertNoGuideFileDuplicates(group) {
  const guides = group.patches.filter((patch) => patch.kind === 'guide');
  if (guides.length === 0) return;
  const guideFiles = guides.flatMap((patch) =>
    patch.files.map((file) => normalizeFileIdentity(file.url))
  );
  for (const patch of group.patches.filter((p) => p.kind !== 'guide')) {
    for (const file of patch.files) {
      const mod = normalizeFileIdentity(file.url);
      for (const guide of guideFiles) {
        assert.ok(
          !mod.full || mod.full !== guide.full,
          `${patch.key} duplicates guide file ${mod.full}`
        );
        assert.ok(
          !mod.base || mod.base !== guide.base || mod.remote === guide.remote,
          `${patch.key} duplicates guide file ${mod.base}`
        );
      }
    }
  }
}

const FIGURE_PATTERN = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g;

function stripFencedCode(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, '');
}

function collectFolderTreeFiles(markdown) {
  const files = [];
  const fences = /^ {0,3}```[^\r\n]*\r?\n([\s\S]*?)^ {0,3}```[ \t]*$/gm;
  for (const [, block] of markdown.matchAll(fences)) {
    const folders = [];
    for (const line of block.split(/\r?\n/)) {
      const branch = /^((?: {4}|│ {3})*)[├└]── (.+)$/.exec(line);
      if (!branch) continue;
      const [, indent, label] = branch;
      const depth = indent.length / 4;
      if (depth > folders.length) continue;
      folders.length = depth;
      const name = label.replace(/\s+(?:\(|#).*$/, '').trimEnd();
      if (name.endsWith('/')) {
        folders.push(name.slice(0, -1));
      } else {
        files.push([...folders, name].join('/'));
      }
    }
  }
  return files;
}

function collectFigures(markdown) {
  return [...stripFencedCode(markdown).matchAll(FIGURE_PATTERN)].map((match) => ({
    alt: match[1],
    src: match[2],
    caption: match[3] ?? '',
  }));
}

function collectFigurePairs(markdown) {
  return stripFencedCode(markdown)
    .split(/\n\s*\n/)
    .map((paragraph) => collectFigures(paragraph))
    .filter((pair) => pair.length > 1);
}

// Content model: the gate derives every expected value from src/content so that
// editing copy, titles, or slugs never turns the form checks red.
function loadContentModel() {
  // One game is one folder: `<game>/_meta.yaml` plus that game's patches. The
  // folder name is the game id, mirroring `gameIdFromEntry` in content.config.ts.
  const gamesRoot = path.join(CONTENT_DIR, 'games');
  const games = walkFiles(gamesRoot)
    .filter((file) => /^_meta\.ya?ml$/.test(path.basename(file)))
    .filter((file) => path.dirname(path.dirname(file)) === gamesRoot)
    .map((file) => {
      const fields = parseScalarFields(fs.readFileSync(file, 'utf8'));
      const id = path.basename(path.dirname(file));
      // The loader rejects such a folder; without this the gate alone would go
      // green on a tree that `npm run build` rejects.
      assert.match(id, GAME_ID_RE, `Game folder "${id}" must match ${GAME_ID_RE}`);
      return {
        id,
        title: fields.title,
        titleEn: fields.titleEn ?? '',
        order: fields.order === undefined ? undefined : Number(fields.order),
      };
    });

  const patches = walkFiles(gamesRoot)
    .filter((file) => /\.mdx?$/.test(file) && !path.basename(file).startsWith('_'))
    .map((file) => {
      const raw = fs.readFileSync(file, 'utf8');
      const { frontmatter, body } = splitFrontmatter(raw);
      const fields = parseScalarFields(frontmatter);
      const sections = parsePatchSections(body);
      const description = sections.description ?? body;
      const figures = collectFigures(description);
      const figurePairs = collectFigurePairs(description);
      const entryId = path
        .relative(gamesRoot, file)
        .replace(/\.mdx?$/, '')
        .split(path.sep)
        .join('/');
      // The game is the first id segment, exactly as `groupAndSortPatches`
      // derives it from the content entry id.
      const game = entryId.split('/')[0];
      const slug = (fields.slug ?? entryId).normalize('NFC');
      return {
        file,
        // Identity, exactly as the app derives it: the game id plus the
        // per-game slug. Bare slugs repeat across games.
        key: patchKey(game, slug),
        entryId,
        game,
        slug,
        legacySlug: fields.legacySlug ? fields.legacySlug.normalize('NFC') : undefined,
        title: fields.title,
        order: fields.order === undefined ? undefined : Number(fields.order),
        kind: fields.kind || 'mod',
        versionDate: fields.versionDate ?? '',
        frontmatter,
        body,
        sections,
        figures,
        figurePairs,
        images: parseImages(frontmatter),
        files: parseFileEntries(frontmatter),
        hasInstallation: Boolean(sections.installation),
        hasChangelog: Boolean(sections.changelog),
      };
    });

  // `Object.fromEntries` would collapse the pair silently; the loader warns and
  // keeps one, so the gate must not compare against the other one.
  assert.equal(
    new Set(games.map((game) => game.id)).size,
    games.length,
    'A game folder must not define both _meta.yaml and _meta.yml'
  );

  const gamesById = Object.fromEntries(games.map((game) => [game.id, game]));
  const patchKinds = new Set(['mod', 'guide']);
  for (const patch of patches) {
    if (!gamesById[patch.game]) {
      throw new Error(`Patch "${patch.key}" references unknown game "${patch.game}"`);
    }
    assert.ok(
      patchKinds.has(patch.kind),
      `Unknown patch kind "${patch.kind}" in ${patch.key}`
    );
    assert.ok(patch.versionDate, `Missing versionDate in ${patch.key}`);
  }

  const groups = games
    .map((game) => {
      const gamePatches = patches.filter((patch) => patch.game === game.id);
      if (gamePatches.length === 0) return null;
      gamePatches.sort((a, b) => {
        const aGuide = a.kind === 'guide';
        const bGuide = b.kind === 'guide';
        if (aGuide !== bGuide) return aGuide ? -1 : 1;
        const aOrder = a.order ?? Infinity;
        const bOrder = b.order ?? Infinity;
        if (aOrder !== bOrder) return aOrder < bOrder ? -1 : 1;
        const dateDiff = b.versionDate.localeCompare(a.versionDate);
        if (dateDiff !== 0) return dateDiff;
        return a.slug.localeCompare(b.slug);
      });
      const datePatches = gamePatches.filter((patch) => patch.kind !== 'guide');
      const dateSource = datePatches.length > 0 ? datePatches : gamePatches;
      const latestVersionDate = dateSource.reduce(
        (latest, patch) => (patch.versionDate > latest ? patch.versionDate : latest),
        dateSource[0].versionDate
      );
      return { ...game, latestVersionDate, patches: gamePatches };
    })
    .filter(Boolean);
  groups.sort((a, b) => {
    const aOrder = a.order ?? Infinity;
    const bOrder = b.order ?? Infinity;
    if (aOrder !== bOrder) return aOrder < bOrder ? -1 : 1;
    const dateDiff = b.latestVersionDate.localeCompare(a.latestVersionDate);
    if (dateDiff !== 0) return dateDiff;
    return a.id.localeCompare(b.id);
  });

  for (const group of groups) {
    const guides = group.patches.filter((patch) => patch.kind === 'guide');
    assert.ok(guides.length <= 1, `Multiple guide patches in ${group.id}`);
    if (guides.length === 1) {
      assert.equal(
        group.patches[0].key,
        guides[0].key,
        `Guide patch must be first in ${group.id}`
      );
      assertNoGuideFileDuplicates(group);
    }
  }

  // In-body links are authored by hand, so a stale `/games/<game>/<slug>` path
  // must fail here instead of opening a 404 in a new tab at runtime. Fenced code
  // is skipped (it may document a URL), the destination may carry a markdown
  // title, and a same-site absolute URL counts exactly like a root-relative one.
  const markdownLink = /\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  for (const patch of patches) {
    for (const match of stripFencedCode(patch.body).matchAll(markdownLink)) {
      const href = match[1].replace(/^<|>$/g, '');
      if (!/^(?:\/|https?:)/i.test(href)) continue;
      let url;
      try {
        url = new URL(href, 'https://k-patch.github.io');
      } catch {
        continue;
      }
      if (url.origin !== 'https://k-patch.github.io') continue;
      const target = parseGamePostPath(url.pathname);
      if (!target) continue;
      const gameId = resolveGameId(target.game, groups);
      assert.ok(gameId, `In-content link names an unknown game: ${href} in ${patch.key}`);
      const linked = patches.find(
        (candidate) => candidate.game === gameId && candidate.slug === target.slug
      );
      assert.ok(linked, `In-content link names an unknown patch: ${href} in ${patch.key}`);
      // The href must be the readable canonical path, not a percent-encoded
      // title: a Ctrl-click or a pre-hydration click hits the server directly.
      assert.equal(
        normalizePathname(url.pathname),
        normalizePathname(buildGamePostPath(gamesById[gameId].title, linked.slug)),
        `In-content link must use the hyphenated canonical path: ${href} in ${patch.key}`
      );
      assert.ok(
        url.pathname.endsWith('/'),
        `In-content link must include trailing slash to avoid 301 redirect: ${href} in ${patch.key}`
      );
      const hash = decodeURIComponent(url.hash.replace(/^#/, ''));
      if (hash) {
        const tabAvailable =
          hash === 'description' ||
          (hash === 'installation' && linked.sections.installation) ||
          (hash === 'changelog' && linked.sections.changelog);
        assert.ok(tabAvailable, `In-content link targets a missing tab: ${href} in ${patch.key}`);
      }
    }
  }

  return { games, patches, groups, gamesById, byKey: Object.fromEntries(patches.map((patch) => [patch.key, patch])) };
}

const CONTENT = loadContentModel();

function pickFixture(label, predicate) {
  const patch = CONTENT.patches.find(predicate);
  if (!patch) throw new Error(`Gate fixture missing: no patch ${label}`);
  return patch;
}

// Root-relative URL of one patch, built through the same helper the app uses so
// the encoding and the trailing slash cannot drift from the real page.
function patchPostPath(patch) {
  const game = CONTENT.gamesById[patch.game];
  return buildGamePostPath(game.title, patch.slug);
}

// What `decodeURIComponent(window.location.pathname)` reports for that page
// (pathname keeps the trailing slash; the post path always ends with one).
function decodedPostPath(patch) {
  return decodeURIComponent(patchPostPath(patch)).normalize('NFC');
}

// The address the app itself writes with `history.pushState`: same path, no
// trailing slash. Only navigations (typed/shared URLs, redirect targets) carry
// the slashed canonical form.
function patchPostAddress(patch) {
  const game = CONTENT.gamesById[patch.game];
  return buildGamePostAddress(game.title, patch.slug);
}

function decodedPostAddress(patch) {
  return decodeURIComponent(patchPostAddress(patch)).normalize('NFC');
}

const PRIMARY_PATCH = pickFixture('with a description body', (patch) => patch.body.trim().length > 0);
const FIGURE_FLOW_PATCH = pickFixture(
  'with inline figure pairs and a second detail tab',
  (patch) => patch.figurePairs.length > 0 && (patch.hasInstallation || patch.hasChangelog)
);
const MENU_PATCH = CONTENT.patches
  .filter((patch) => patch.files.length >= 2 && patch.key !== FIGURE_FLOW_PATCH.key)
  .sort((a, b) => b.files.length - a.files.length)[0];
if (!MENU_PATCH) throw new Error('Gate fixture missing: no patch with at least two declared files');
const CAROUSEL_PATCH = pickFixture(
  'with a three-image frontmatter carousel',
  (patch) => patch.images.length >= 3
);
const IDLE_PATCH = pickFixture('other than the primary patch', (patch) => patch.key !== PRIMARY_PATCH.key);

// Scroll-on-select fixtures: a group whose first row is a guide followed by at
// least three mod rows, so the previous-title anchor, an adjacent switch, and a
// collapsing panel above the anchor can all be exercised deterministically.
const SCROLL_GROUP = CONTENT.groups.find(
  (group) =>
    group.patches[0]?.kind === 'guide' &&
    group.patches.filter((patch) => patch.kind !== 'guide').length >= 3
);
if (!SCROLL_GROUP) {
  throw new Error('Gate fixture missing: a guide plus three mod rows for the scroll check');
}
assert.ok(
  CONTENT.groups.length >= 2,
  'Gate fixture missing: two game groups for the cross-group scroll check'
);
const SCROLL_ANCHOR_ROW = SCROLL_GROUP.patches[0];
const SCROLL_ROWS = SCROLL_GROUP.patches.slice(1);
const SCROLL_ALPHA_ROW = SCROLL_ROWS[0];
const SCROLL_BETA_ROW = SCROLL_ROWS[1];
const SCROLL_GAMMA_ROW = SCROLL_ROWS[2];
// The first row of a group that is not the page's first group: its previous row
// lives across a group boundary, which must not be used as the scroll anchor.
const SCROLL_FIRST_PATCH = (CONTENT.groups[1] ?? CONTENT.groups[0]).patches[0];

const CONTENT_ASSET_URLS = (() => {
  const urls = new Set();
  for (const patch of CONTENT.patches) {
    for (const file of patch.files) {
      if (file.url && file.url.startsWith('/')) urls.add(file.url);
    }
    for (const figure of patch.figures) {
      if (figure.src.startsWith('/')) urls.add(figure.src);
    }
    for (const image of patch.images) {
      if (image.startsWith('/')) urls.add(image);
    }
  }
  return urls;
})();

function expectedSeoTitle(patch) {
  const game = CONTENT.gamesById[patch.game];
  const seoTitle = patch.title.includes(game.title) ? patch.title : `${game.title} - ${patch.title}`;
  const fullTitle = seoTitle.includes('K-Patch') ? seoTitle : `${seoTitle} | K-Patch`;
  return fullTitle;
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function readDocumentTitle(html) {
  const match = html.match(/<title>([\s\S]*?)<\/title>/);
  return match ? decodeHtmlEntities(match[1]).trim() : '';
}

function sectionCount(patch) {
  return 1 + (patch.hasInstallation ? 1 : 0) + (patch.hasChangelog ? 1 : 0);
}

function decodeIslandProps(html) {
  // Prefer the App island (it carries initialGroups); the Footer is also an
  // island and its props must not be mistaken for the page data.
  const candidates = [...html.matchAll(/props="([^"]*)"/g)].map((match) =>
    match[1]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
  );
  return candidates.find((props) => props.includes('"initialGroups"')) ?? candidates[0] ?? '';
}

function collectDistFiles(dir, pattern, skipUserFiles = true) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipUserFiles && entry.isDirectory() && entry.name === 'files') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectDistFiles(full, pattern, skipUserFiles));
    } else if (pattern.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function readZipCentralDirectory(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, `Invalid ZIP (missing EOCD): ${zipPath}`);

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, `Invalid CD header in ${zipPath}`);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    assert.ok(!name.startsWith('/'), `ZIP entry must not start with /: ${name}`);
    assert.ok(!name.startsWith('./'), `ZIP entry must not start with ./: ${name}`);
    assert.ok(!name.includes('\\'), `ZIP entry must use POSIX /: ${name}`);
    assert.ok(!name.split('/').includes('..'), `ZIP entry must not contain ..: ${name}`);
    assert.ok(
      !name.includes('__MACOSX') && !name.endsWith('.DS_Store'),
      `ZIP entry contains macOS junk: ${name}`
    );

    entries.push({ name, method, compSize, uncompSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return { buf, entries };
}

function extractZipEntryBuffer(buf, entry) {
  assert.equal(
    buf.readUInt32LE(entry.localHeaderOffset),
    0x04034b50,
    `Invalid local file header for ${entry.name}`
  );
  const nameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
  const extraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;
  const compData = buf.subarray(dataStart, dataStart + entry.compSize);
  if (entry.method === 0) return compData;
  if (entry.method === 8) return zlib.inflateRawSync(compData);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

function runUnitAndSecurityChecks() {
  console.log('[1/3] Running unit, security, and dist HTML checks...');

  // getFileSize security & functionality
  const sampleAsset =
    [...CONTENT_ASSET_URLS].find((url) => url.endsWith('.csv')) ?? [...CONTENT_ASSET_URLS][0];
  assert.ok(sampleAsset, 'Content must reference at least one local asset');
  const sampleSize = getFileSize(sampleAsset, path.join(ROOT_DIR, 'public'));
  assert.ok(sampleSize && sampleSize !== '0 B', `Expected non-empty size for ${sampleAsset}`);
  assert.equal(getFileSize('../package.json', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileSize('/../package.json', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileSize('/%2e%2e/package.json', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileSize('//evil.com/a.zip', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileSize('/\\evil.com/a.zip', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileSize('/files/enshrouded/ko_kr.csv\0.txt', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileSize('https://example.com/a.zip', path.join(ROOT_DIR, 'public')), '');
  assert.equal(getFileNameFromUrl('/files/enshrouded/ko_kr.csv?v=1#top'), 'ko_kr.csv');

  // isSafeUrl & safeMarkdownUrlTransform & validateSlug
  assert.equal(isSafeUrl('https://example.com/a'), true);
  assert.equal(isSafeUrl('http://example.com/a'), true);
  assert.equal(isSafeUrl('/files/enshrouded/ko_kr.csv'), true);
  assert.equal(isSafeUrl('javascript:alert(1)'), false);
  assert.equal(isSafeUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeUrl('//evil.com/x'), false);
  assert.equal(isSafeUrl('/\\evil.com/x'), false);
  assert.equal(isSafeUrl('mailto:test@example.com'), false);
  assert.equal(isSafeUrl('mailto:test@example.com', { allowMailto: true }), true);
  assert.equal(isSafeUrl('https://example.com/\nfoo'), false);

  assert.equal(safeMarkdownUrlTransform('#installation'), '#installation');
  assert.equal(safeMarkdownUrlTransform('https://example.com'), 'https://example.com');
  assert.equal(safeMarkdownUrlTransform('javascript:alert(1)'), '');
  assert.equal(safeMarkdownUrlTransform('data:text/html,hi'), '');

  // resolvePatchLink: only same-site /games/<game>/<slug>[#tab] targets are
  // intercepted; a retired /patches/... URL, the hub path, or anything external
  // keeps the normal navigation.
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드')?.game, '아스카');
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드')?.slug, '연속-건설-모드');
  assert.equal(
    resolvePatchLink('/games/%EB%8D%94%20%EC%9B%8C%ED%82%B9%20%ED%8A%B8%EB%A0%88%EC%9D%B4%EB%93%9C/%EB%AA%A8%EB%93%9C')?.game,
    '더 워킹 트레이드'
  );
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드/')?.slug, '연속-건설-모드');
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드#installation')?.hash, 'installation');
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드#changelog')?.hash, 'changelog');
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드')?.hash, '');
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드#')?.hash, '');
  assert.equal(resolvePatchLink('/games/아스카/연속-건설-모드?x=1'), null);
  assert.equal(
    resolvePatchLink('https://k-patch.github.io/games/아스카/연속-건설-모드#installation', {
      siteOrigin: 'https://k-patch.github.io',
    })?.hash,
    'installation'
  );
  assert.equal(resolvePatchLink('/patches/아스카-연속-건설-모드'), null);
  assert.equal(resolvePatchLink('/patches/foo#installation'), null);
  assert.equal(resolvePatchLink('/games/아스카'), null);
  assert.equal(resolvePatchLink('/games/아스카/'), null);
  assert.equal(resolvePatchLink('/games/아스카/a/b'), null);
  assert.equal(resolvePatchLink('/games/아스카/..'), null);
  assert.equal(resolvePatchLink('/games/아스카/%2e%2e'), null);
  assert.equal(resolvePatchLink('/games/아스카/a%2Fb'), null);
  assert.equal(resolvePatchLink('/games/아스카/%5C'), null);
  assert.equal(resolvePatchLink('/games/아스카/%00'), null);
  assert.equal(resolvePatchLink('/games/아스카/%2525'), null);
  assert.equal(resolvePatchLink('/games/%E0%A4%A/x'), null);
  assert.equal(resolvePatchLink('games/아스카/x'), null);
  assert.equal(resolvePatchLink('./games/아스카/x'), null);
  assert.equal(resolvePatchLink('../games/아스카/x'), null);
  assert.equal(resolvePatchLink('\\evil.com/games/아스카/x'), null);
  assert.equal(resolvePatchLink('/\\evil.com/games/아스카/x'), null);
  assert.equal(resolvePatchLink('//evil.com/games/아스카/x'), null);
  assert.equal(resolvePatchLink('mailto:a@b.c'), null);
  assert.equal(resolvePatchLink('javascript:alert(1)'), null);
  assert.equal(resolvePatchLink('#installation'), null);
  assert.equal(resolvePatchLink(''), null);
  assert.equal(resolvePatchLink(undefined), null);
  assert.equal(
    resolvePatchLink('https://k-patch.github.io/games/아스카/x', {
      siteOrigin: 'https://k-patch.github.io',
    })?.slug,
    'x'
  );
  assert.equal(
    resolvePatchLink('https://example.com/games/아스카/x', {
      siteOrigin: 'https://k-patch.github.io',
    }),
    null
  );
  assert.equal(resolvePatchLink('  /games/아스카/x  ')?.slug, 'x');
  assert.equal(
    resolvePatchLink('http://k-patch.github.io/games/아스카/x', {
      siteOrigin: 'https://k-patch.github.io',
    }),
    null
  );
  assert.equal(
    resolvePatchLink('https://K-PATCH.GITHUB.IO/games/아스카/x', {
      siteOrigin: 'https://k-patch.github.io/',
    })?.slug,
    'x'
  );

  // The detail payload path is derived from the key, never from the URL title.
  assert.equal(
    buildDetailUrl('aska/모드-로더-설치-방법'),
    `/data/patches/aska/${encodeURIComponent('모드-로더-설치-방법')}.json`
  );
  for (const invalidKey of ['aska', '/연속-건설-모드', 'aska/', 'aska//연속-건설-모드', 'a/b/c', '']) {
    assert.throws(() => buildDetailUrl(invalidKey), /Invalid patch key/, `Key must be rejected: ${invalidKey}`);
  }

  assert.equal(validateSlug('enshrouded', 'test'), 'enshrouded');
  assert.equal(validateSlug('아스카-aska-한글화-모드', 'test'), '아스카-aska-한글화-모드');
  assert.throws(() => validateSlug('.', 'test'));
  assert.throws(() => validateSlug('..', 'test'));
  assert.throws(() => validateSlug('a/b', 'test'));
  assert.throws(() => validateSlug('a b', 'test'));
  assert.throws(() => validateSlug('a?b', 'test'));

  // parsePatchSections ignores fenced code blocks
  const mdSample = [
    'Intro text',
    '',
    '```markdown',
    '### 설치 방법',
    'Not a real section',
    '```',
    '',
    '~~~',
    '### 변경 이력',
    'Also not real',
    '~~~',
    '',
    '### 설치 방법',
    'Real install steps',
    '',
    '### 변경 이력',
    'Real changelog',
  ].join('\n');
  const parsed = parsePatchSections(mdSample);
  assert.ok(parsed.description.includes('Not a real section'));
  assert.equal(parsed.installation, 'Real install steps');
  assert.equal(parsed.changelog, 'Real changelog');

  // isRecentVersionDate UTC calendar-day diff
  const now = new Date('2026-05-23T12:00:00Z');
  assert.equal(isRecentVersionDate('2026-05-23', now), true);
  assert.equal(isRecentVersionDate('2026-05-09', now), true);
  assert.equal(isRecentVersionDate('2026-05-08', now), false);
  assert.equal(isRecentVersionDate('2026-05-24', now), false);
  assert.equal(isRecentVersionDate('2026-02-30', now), false);

  // Catalog split: list props drop bodies, detail keeps them, input is not mutated
  const fixtureGame = {
    id: 'fixture-game',
    data: {
      title: '픽스처',
      imageUrl: 'https://example.com/header.jpg',
    },
  };
  const fixturePatch = {
    id: 'fixture-game/fixture-patch',
    body: 'Intro body\n\n### 설치 방법\n\nInstall steps\n\n### 변경 이력\n\nChangelog body',
    data: {
      slug: 'fixture-patch',
      title: '픽스처 패치',
      files: [{ url: 'https://example.com/fixture.zip', size: '1.0 MB' }],
    },
  };
  const fixtureCatalog = groupAndSortPatches([fixtureGame], [fixturePatch]);
  const fixturePatchFull = fixtureCatalog[0].patches[0];
  assert.equal(fixturePatchFull.hasInstallation, true);
  assert.equal(fixturePatchFull.hasChangelog, true);
  assert.equal(typeof fixturePatchFull.isRecent, 'boolean');
  assert.equal(typeof fixtureCatalog[0].isRecent, 'boolean');
  const fixtureFile = fixturePatchFull.files[0];
  assert.equal(fixtureFile.name, 'fixture.zip');
  assert.equal(fixtureFile.label, undefined);
  assert.equal(fixtureFile.downloadName, 'fixture.zip');
  assert.ok(!('size' in fixtureFile), 'File payload must not carry size');
  assert.ok(
    fixturePatchFull.summaryText.includes('Intro body'),
    'summaryText must derive from the body when frontmatter summary is absent'
  );

  // The migration relaxes slug uniqueness to one game, so the remaining
  // collision guards must fail closed at build time instead of mis-rendering.
  assert.equal(fixturePatchFull.slug, 'fixture-patch');
  assert.equal(fixturePatchFull.patchKey, 'fixture-game/fixture-patch');
  assert.equal(fixturePatchFull.legacySlug, undefined);
  assert.throws(
    () =>
      groupAndSortPatches(
        [fixtureGame],
        [
          fixturePatch,
          {
            ...fixturePatch,
            id: 'fixture-game/fixture-patch-2',
            data: { ...fixturePatch.data },
          },
        ]
      ),
    /Duplicate patch slug/,
    'Two patches may not share a slug inside one game'
  );
  assert.throws(
    () =>
      groupAndSortPatches(
        [fixtureGame],
        [
          { ...fixturePatch, data: { ...fixturePatch.data, legacySlug: 'retired' } },
          {
            ...fixturePatch,
            id: 'fixture-game/fixture-patch-2',
            data: {
              ...fixturePatch.data,
              slug: 'fixture-patch-2',
              legacySlug: 'retired',
            },
          },
        ]
      ),
    /Duplicate legacySlug/,
    'A retired URL may not be claimed twice'
  );
  const otherGame = {
    id: 'other-game',
    data: { title: '다른 게임', imageUrl: 'https://example.com/b.jpg' },
  };
  const sameSlugElsewhere = groupAndSortPatches(
    [fixtureGame, otherGame],
    [
      { ...fixturePatch, data: { ...fixturePatch.data, legacySlug: 'fixture-patch' } },
      {
        ...fixturePatch,
        id: 'other-game/fixture-patch',
        data: { ...fixturePatch.data },
      },
    ]
  );
  assert.deepEqual(
    sameSlugElsewhere.flatMap((group) => group.patches.map((patch) => patch.patchKey)),
    ['fixture-game/fixture-patch', 'other-game/fixture-patch'],
    'The same slug in another game must produce a distinct identity'
  );
  assert.notEqual(
    sameSlugElsewhere[0].patches[0].legacySlug,
    undefined,
    'A retired slug must survive on the catalog entry'
  );

  // Flattening `<gameId>/<slug>` into a DOM id is not injective in principle, so
  // the collision must fail the build instead of shipping duplicate ids.
  const hyphenGame = {
    id: 'a-b',
    data: { title: '하이픈 게임', imageUrl: 'https://example.com/c.jpg' },
  };
  const plainGame = {
    id: 'a',
    data: { title: '플레인 게임', imageUrl: 'https://example.com/d.jpg' },
  };
  assert.throws(
    () =>
      groupAndSortPatches(
        [plainGame, hyphenGame],
        [
          {
            ...fixturePatch,
            id: 'a/b-c',
            data: { ...fixturePatch.data, slug: 'b-c' },
          },
          {
            ...fixturePatch,
            id: 'a-b/c',
            data: { ...fixturePatch.data, slug: 'c' },
          },
        ]
      ),
    /collides/,
    'A flattened panel id collision must fail the build'
  );

  const fixtureList = toPatchList(fixtureCatalog);
  const fixturePatchList = fixtureList[0].patches[0];
  assert.ok(!('description' in fixturePatchList), 'list payload must drop description');
  assert.ok(!('installation' in fixturePatchList), 'list payload must drop installation');
  assert.ok(!('changelog' in fixturePatchList), 'list payload must drop changelog');
  assert.equal(fixturePatchList.hasInstallation, true);
  assert.equal(fixturePatchList.hasChangelog, true);
  assert.equal(fixturePatchList.summaryText, fixturePatchFull.summaryText);
  assert.equal(fixturePatchList.isRecent, fixturePatchFull.isRecent);
  assert.equal(fixturePatchList.files.length, 1, 'list payload must keep files');
  assert.equal(fixturePatchList.slug, fixturePatchFull.slug);
  assert.ok(
    fixturePatchFull.description.includes('Intro body'),
    'toPatchList must not mutate the source catalog'
  );

  const fixtureDetail = toPatchDetail(fixturePatchFull);
  assert.equal(fixtureDetail.slug, fixturePatchFull.slug);
  assert.ok(fixtureDetail.description.includes('Intro body'));
  assert.equal(fixtureDetail.installation, 'Install steps');
  assert.equal(fixtureDetail.changelog, 'Changelog body');

  // Guide items sort before mods regardless of order; missing kind defaults to mod.
  assert.equal(fixturePatchFull.kind, 'mod', 'Missing kind must default to mod');
  const kindCatalog = groupAndSortPatches(
    [fixtureGame],
    [
      {
        ...fixturePatch,
        id: 'fixture-game/fixture-mod',
        data: {
          ...fixturePatch.data,
          slug: 'fixture-mod',
          order: 0,
          kind: 'mod',
          versionDate: '2020-01-01',
        },
      },
      {
        ...fixturePatch,
        id: 'fixture-game/fixture-guide',
        data: {
          ...fixturePatch.data,
          slug: 'fixture-guide',
          order: 9,
          kind: 'guide',
          versionDate: '2030-01-01',
        },
      },
    ]
  );
  assert.equal(
    kindCatalog[0].patches[0].slug,
    'fixture-guide',
    'Guide must sort before a lower-order mod'
  );
  assert.equal(kindCatalog[0].patches[0].kind, 'guide');
  assert.equal(kindCatalog[0].patches[1].kind, 'mod');
  assert.equal(
    kindCatalog[0].latestVersionDate,
    '2020-01-01',
    'Guide dates must be excluded from the group date'
  );
  const kindList = toPatchList(kindCatalog);
  assert.equal(kindList[0].patches[0].kind, 'guide', 'List payload must retain kind');
  const guideOnlyCatalog = groupAndSortPatches(
    [fixtureGame],
    [
      {
        ...fixturePatch,
        id: 'fixture-game/fixture-guide-only',
        data: {
          ...fixturePatch.data,
          slug: 'fixture-guide-only',
          kind: 'guide',
          versionDate: '2030-01-01',
        },
      },
    ]
  );
  assert.equal(
    guideOnlyCatalog[0].latestVersionDate,
    '2030-01-01',
    'A guide-only group must fall back to the guide date'
  );

  // Guide-file dedup compares decoded full URLs and cross-origin basenames.
  assert.throws(
    () =>
      assertNoGuideFileDuplicates({
        patches: [
          { key: 'guide', kind: 'guide', files: [{ url: '/files/x/dinput8.dll' }] },
          { key: 'mod', kind: 'mod', files: [{ url: 'https://example.com/dinput8.dll' }] },
        ],
      }),
    /duplicates guide file/
  );
  assert.throws(
    () =>
      assertNoGuideFileDuplicates({
        patches: [
          {
            key: 'guide',
            kind: 'guide',
            files: [{ url: 'https://example.com/BepInEx%2Bbuild.zip' }],
          },
          {
            key: 'mod',
            kind: 'mod',
            files: [{ url: 'https://example.com/BepInEx+build.zip' }],
          },
        ],
      }),
    /duplicates guide file/
  );
  assert.doesNotThrow(() =>
    assertNoGuideFileDuplicates({
      patches: [
        { key: 'guide', kind: 'guide', files: [{ url: '/files/x/guide/mod.zip' }] },
        { key: 'mod', kind: 'mod', files: [{ url: '/files/x/mod.zip' }] },
      ],
    })
  );

  // File label handling: basename drives name, frontmatter name becomes the label
  const labelCatalog = groupAndSortPatches(
    [fixtureGame],
    [
      {
        ...fixturePatch,
        data: {
          ...fixturePatch.data,
          files: [{ url: 'https://example.com/x.zip', name: '표시 라벨' }],
        },
      },
    ]
  );
  const labelFile = labelCatalog[0].patches[0].files[0];
  assert.equal(labelFile.name, 'x.zip');
  assert.equal(labelFile.label, '표시 라벨');
  assert.equal(labelFile.downloadName, 'x.zip');

  const noBaseCatalog = groupAndSortPatches(
    [fixtureGame],
    [
      {
        ...fixturePatch,
        data: {
          ...fixturePatch.data,
          files: [{ url: '/', name: '베이스 없음' }],
        },
      },
    ]
  );
  const noBaseFile = noBaseCatalog[0].patches[0].files[0];
  assert.equal(noBaseFile.name, '베이스 없음');
  assert.equal(noBaseFile.label, undefined);

  // Built dist/ HTML checks. Identity is `gameId/slug`: slugs legitimately
  // repeat across games (모드-로더-설치-방법 in three of them).
  const expectedKeys = CONTENT.patches.map((patch) => patch.key);
  assert.equal(
    new Set(expectedKeys.map((key) => key.toLowerCase())).size,
    expectedKeys.length,
    'Content (game, slug) pairs must be unique'
  );
  const expectedLegacySlugs = CONTENT.patches
    .map((patch) => patch.legacySlug)
    .filter(Boolean);
  assert.equal(
    new Set(expectedLegacySlugs.map((slug) => slug.toLowerCase())).size,
    expectedLegacySlugs.length,
    'legacySlug values must be globally unique: they are retired public URLs'
  );
  // The URLs that were actually published before the migration, pinned as
  // legacy -> post pairs. A set would still pass after two values were swapped;
  // a pair map catches a copy-paste that redirects an old URL to the wrong post.
  const PRE_MIGRATION_LEGACY_ROUTES = [
    ['아스카-망치-해체-모드', 'aska/망치-해체-모드'],
    ['아스카-한글화-모드', 'aska/한글화-모드'],
    ['아스카-모드-로더-설치-방법', 'aska/모드-로더-설치-방법'],
    ['아스트로메티카-한글-패치', 'astrometica/한글-패치'],
    ['인슈라오디드-폰트-변경-모드', 'enshrouded/폰트-변경-모드'],
    ['enshrouded', 'enshrouded/한글-개선-모드'],
    ['인슈라오디드-모드-로더-설치-방법', 'enshrouded/모드-로더-설치-방법'],
    ['테디스-헤이븐-한글-패치', 'teddys-haven/한글-패치'],
    ['테디스-헤이븐-짚라인-조준-패치', 'teddys-haven/짚라인-조준-패치'],
    ['더-워킹-트레이드-모드-로더-설치-방법', 'the-walking-trade/모드-로더-설치-방법'],
    ['더-워킹-트레이드-편의성-모드', 'the-walking-trade/편의성-모드'],
    ['더-워킹-트레이드-한글-번역-개선-모드', 'the-walking-trade/한글-번역-개선-모드'],
    ['더-워킹-트레이드-나무-창-카트-개선-모드', 'the-walking-trade/나무-창-카트-개선-모드'],
  ];
  const sortPairs = (pairs) => [...pairs].sort((a, b) => a[0].localeCompare(b[0]));
  assert.deepEqual(
    sortPairs(
      CONTENT.patches
        .filter((patch) => patch.legacySlug)
        .map((patch) => [patch.legacySlug, patch.key])
    ),
    sortPairs(PRE_MIGRATION_LEGACY_ROUTES),
    'Every pre-migration URL must redirect to exactly the post it used to serve'
  );

  const builtPages = new Map();
  for (const patch of CONTENT.patches) {
    const slug = patch.slug;
    const game = CONTENT.gamesById[patch.game];
    assert.ok(game, `Patch ${patch.key} references unknown game`);
    const title = game.title.normalize('NFC').trim();
    assert.equal(validateSlug(slug, patch.key), slug, `Invalid patch slug "${slug}"`);
    const htmlPath = path.join(DIST_DIR, 'games', requireGameSegment(title), slug, 'index.html');
    assert.ok(fs.existsSync(htmlPath), `Missing built page: ${htmlPath}`);
    const html = fs.readFileSync(htmlPath, 'utf8');
    builtPages.set(patch.key, html);
    assert.ok(!html.includes('content="undefined"'), `Undefined meta in ${patch.key}`);
    assert.ok(!html.includes('통합팩'), `Retired "통합팩" label in ${patch.key}`);
    assert.ok(
      readDocumentTitle(html) === expectedSeoTitle(patch),
      `Unexpected SEO title on /games/${title}/${slug}/`
    );
    assert.ok(
      html.includes('<meta name="robots" content="index, follow">'),
      `Patch page must be indexable: ${patch.key}`
    );
    // A post URL must never carry the scrim route's game focus.
    assert.ok(
      !html.includes('initialFocusedGameId'),
      `Patch page must not seed the scrim focus: ${patch.key}`
    );
    assert.ok(
      decodeIslandProps(html).includes(`"initialOpenKey":[0,${JSON.stringify(patch.key)}]`),
      `Patch page must open its own key: ${patch.key}`
    );
    const canonicalMatch = html.match(/<link rel="canonical" href="([^"]+)"/);
    assert.ok(canonicalMatch, `Missing canonical in ${patch.key}`);
    const canonicalUrl = new URL(canonicalMatch[1]);
    assert.equal(canonicalUrl.origin, 'https://k-patch.github.io', `Canonical origin: ${patch.key}`);
    assert.equal(canonicalUrl.search, '', `Canonical must not carry a query: ${patch.key}`);
    assert.equal(
      normalizePathname(canonicalUrl.pathname),
      normalizePathname(buildGamePostPath(title, slug)),
      `Canonical must be the post URL: ${patch.key}`
    );
    assert.equal(
      (html.match(/<h1\b/g) ?? []).length,
      1,
      `Patch page must render exactly one <h1>: ${patch.key}`
    );
    if (patch.figures.length > 0) {
      assert.ok(html.includes('class="patch-figure"'), `Figure markup missing in ${patch.key}`);
    }
    if (/\*\*[^*\n]+\*\*/.test(patch.body)) {
      assert.ok(html.includes('<strong>'), `Bold markdown not rendered in ${patch.key}`);
    }
    for (const file of patch.files) {
      if (file.url && file.url.includes('+')) {
        assert.ok(
          html.includes(file.url.replace(/\+/g, '%2B')),
          `Expected single-encoded %2B for ${file.url} in ${patch.key}`
        );
      }
      if (file.url && file.url.includes('%2B')) {
        assert.ok(
          html.includes(file.url),
          `Expected single-encoded %2B URL for ${file.url} in ${patch.key}`
        );
      }
    }
    assert.ok(
      !html.includes('%252B'),
      `Double-encoded %2B found in ${patch.key}`
    );
    const jsonLdMatch = html.match(
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/
    );
    assert.ok(jsonLdMatch, `Missing JSON-LD in ${patch.key}`);
    assert.ok(!jsonLdMatch[1].includes('<'), `Unescaped < in JSON-LD for ${patch.key}`);

    // Per-patch detail is served as its own JSON file (built by the endpoint),
    // keyed by game id — never by the URL's game title.
    const detailPath = path.join(DIST_DIR, 'data', 'patches', patch.game, `${slug}.json`);
    assert.ok(fs.existsSync(detailPath), `Missing detail JSON: ${detailPath}`);
    const detail = JSON.parse(fs.readFileSync(detailPath, 'utf8'));
    assert.equal(detail.slug, slug, `Detail slug mismatch in ${patch.key}.json`);
    assert.equal(detail.patchKey, patch.key, `Detail patchKey mismatch in ${patch.key}.json`);
    assert.equal(typeof detail.description, 'string');
    if ((patch.sections.description ?? '').trim()) {
      assert.ok(detail.description.trim().length > 0, `Empty description in ${patch.key}.json`);
    }
    for (const section of ['installation', 'changelog']) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(detail, section),
        Boolean(patch.sections[section]),
        `Detail ${section} presence mismatch in ${patch.key}.json`
      );
    }
    for (const key of Object.keys(detail)) {
      assert.ok(
        ['slug', 'patchKey', 'description', 'installation', 'changelog'].includes(key),
        `Unexpected key "${key}" in ${patch.key}.json`
      );
    }

    // The retired URL must still resolve: a 0-second refresh stub with the new
    // canonical and no noindex that could block the signal transfer.
    if (patch.legacySlug) {
      const legacyPath = path.join(DIST_DIR, 'patches', patch.legacySlug, 'index.html');
      assert.ok(fs.existsSync(legacyPath), `Missing legacy redirect page: ${legacyPath}`);
      const legacyHtml = fs.readFileSync(legacyPath, 'utf8');
      assert.ok(
        legacyHtml.includes('http-equiv="refresh"') &&
          legacyHtml.includes(`0; url=${buildGamePostPath(title, slug)}`),
        `Legacy page must refresh to the post URL: ${patch.legacySlug}`
      );
      const legacyCanonical = legacyHtml.match(/<link rel="canonical" href="([^"]+)"/);
      assert.ok(legacyCanonical, `Legacy page must state the new canonical: ${patch.legacySlug}`);
      const legacyCanonicalUrl = new URL(legacyCanonical[1]);
      assert.equal(
        legacyCanonicalUrl.origin,
        'https://k-patch.github.io',
        `Legacy canonical origin: ${patch.legacySlug}`
      );
      assert.equal(legacyCanonicalUrl.search, '', `Legacy canonical query: ${patch.legacySlug}`);
      assert.equal(
        normalizePathname(legacyCanonicalUrl.pathname),
        normalizePathname(buildGamePostPath(title, slug)),
        `Legacy canonical must point at the post URL: ${patch.legacySlug}`
      );
      assert.ok(
        !legacyHtml.includes('noindex'),
        `Legacy page must not noindex itself: ${patch.legacySlug}`
      );
      assert.ok(
        !legacyHtml.includes('application/ld+json'),
        `Legacy page must not claim the article entity: ${patch.legacySlug}`
      );
    }
  }

  // Every /patches/ page in dist must be a redirect stub — nothing may quietly
  // keep serving a full article at a retired URL.
  const legacyDirs = fs.existsSync(path.join(DIST_DIR, 'patches'))
    ? fs.readdirSync(path.join(DIST_DIR, 'patches'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
  assert.deepEqual(
    [...legacyDirs].sort(),
    [...new Set(expectedLegacySlugs)].sort(),
    'dist/patches/ must contain exactly the retired slugs'
  );

  for (const patch of CONTENT.patches.filter((p) => p.kind === 'guide')) {
    const html = builtPages.get(patch.key);
    assert.ok(html, `Missing built page for guide ${patch.slug}`);
    const panelStart = html.indexOf(`data-patch-panel="${patchPanelId(patch.game, patch.slug)}"`);
    const mergedIndex = html.indexOf('data-guide-merged="true"', panelStart);
    assert.ok(
      panelStart >= 0 && mergedIndex > panelStart,
      `Guide page must merge description and installation: ${patch.slug}`
    );
    assert.ok(
      !html.slice(panelStart, mergedIndex).includes('data-patch-tabs'),
      `Guide page must not render tabs in its panel: ${patch.slug}`
    );
  }

  const indexHtml = fs.readFileSync(path.join(DIST_DIR, 'index.html'), 'utf8');
  const indexProps = decodeIslandProps(indexHtml);
  assert.ok(!indexHtml.includes('%252B'), 'Double-encoded %2B found on the index page');
  assert.ok(!indexProps.includes('%252B'), 'Double-encoded %2B found in index props');
  assert.ok(
    indexProps.length > 1000 && indexProps.includes('"initialGroups"'),
    'Failed to decode the App island props from dist/index.html'
  );
  for (const detailKey of ['description', 'installation', 'changelog']) {
    assert.ok(
      !indexProps.includes(`"${detailKey}"`),
      `Index props must not carry patch detail key "${detailKey}"`
    );
  }
  assert.equal(
    (indexHtml.match(/<h1\b/g) ?? []).length,
    1,
    'Index page must render exactly one <h1>'
  );
  for (const patch of CONTENT.patches) {
    const postHref = buildGamePostPath(CONTENT.gamesById[patch.game].title, patch.slug);
    assert.ok(
      indexHtml.includes(`href="${postHref}"`),
      `Index page must include crawlable canonical link for ${patch.key}: ${postHref}`
    );
  }

  // /games/<title> route resolution: encoded titles, NFD shares, malformed escapes.
  assert.equal(parseGameParam('/games/%EC%95%84%EC%8A%A4%EC%B9%B4/'), '아스카');
  assert.equal(parseGameParam('/games/aska'), 'aska');
  assert.equal(parseGameParam('/games/'), null);
  assert.equal(parseGameParam('/patches/foo'), null);
  // The scrim route is exactly one segment: a post URL must fail it closed.
  assert.equal(parseGameParam('/games/아스카/연속-건설-모드'), null);
  assert.equal(parseGameParam('/games/아스카/연속-건설-모드/'), null);
  // The URL segment is hyphenated, so what parses back is the segment, not the
  // raw title; `resolveGameId` accepts either.
  assert.deepEqual(parseGamePostPath(buildGamePostPath('더 워킹 트레이드', '모드-로더-설치-방법')), {
    game: '더-워킹-트레이드',
    slug: '모드-로더-설치-방법',
  });
  assert.equal(resolveGameId('더-워킹-트레이드', CONTENT.groups), 'the-walking-trade');
  assert.equal(resolveGameId('더 워킹 트레이드', CONTENT.groups), 'the-walking-trade');
  assert.deepEqual(parseGamePostPath('/games/%EC%95%84%EC%8A%A4%EC%B9%B4/x'), { game: '아스카', slug: 'x' });
  assert.deepEqual(parseGamePostPath('/games/아스카/x/'), { game: '아스카', slug: 'x' });
  assert.deepEqual(parseGamePostPath('/games/아스카/x'), { game: '아스카', slug: 'x' });
  assert.equal(parseGamePostPath('/games/아스카'), null);
  assert.equal(parseGamePostPath('/games/아스카/'), null);
  assert.equal(parseGamePostPath('/games/아스카/x/y'), null);
  assert.equal(parseGamePostPath('/games//x'), null);
  assert.equal(parseGamePostPath('/games/아스카/x%2Fy'), null);
  assert.deepEqual(parseGamePostPath('/games/' + '아스카'.normalize('NFD') + '/x'), {
    game: '아스카',
    slug: 'x',
  });
  assert.equal(
    buildGamePostPath('더 워킹 트레이드', '모드-로더-설치-방법'),
    '/games/%EB%8D%94-%EC%9B%8C%ED%82%B9-%ED%8A%B8%EB%A0%88%EC%9D%B4%EB%93%9C/%EB%AA%A8%EB%93%9C-%EB%A1%9C%EB%8D%94-%EC%84%A4%EC%B9%98-%EB%B0%A9%EB%B2%95/'
  );
  assert.equal(matchesGamePostPath('/games/아스카/x/', ' 아스카 ', 'x'), true);
  assert.equal(
    matchesGamePostPath(
      '/games/' + encodeURIComponent('더-워킹-트레이드') + '/x/',
      '더 워킹 트레이드',
      'x'
    ),
    true
  );
  assert.equal(
    matchesGamePostPath('/games/' + '아스카'.normalize('NFD') + '/x/', '아스카', 'x'),
    true
  );
  assert.equal(parseGamePostPath('/games/아스카/..'), null);
  assert.equal(parseGamePostPath('/games/%E0%A4%A/x'), null);
  assert.equal(matchesGamePostPath('/games/아스카/연속-건설-모드/', '아스카', '연속-건설-모드'), true);
  assert.equal(matchesGamePostPath('/games/아스카/연속-건설-모드/', '아스카', '망치-해체-모드'), false);
  assert.equal(matchesGamePostPath('/games/인슈라오디드/모드-로더-설치-방법/', '아스카', '모드-로더-설치-방법'), false);
  assert.equal(patchKey('aska', '한글화-모드'), 'aska/한글화-모드');
  assert.equal(patchPanelId('aska', '한글화-모드'), 'patch-panel-aska-한글화-모드');
  assert.equal(parseGameParam('/games/%E0%A4%A'), null);
  for (const group of CONTENT.groups) {
    assert.equal(
      resolveGameId(group.title, CONTENT.groups),
      group.id,
      `Game title must resolve to its id: ${group.title}`
    );
    assert.equal(
      resolveGameId(group.title.normalize('NFD'), CONTENT.groups),
      group.id,
      `NFD game title must resolve: ${group.title}`
    );
  }
  assert.equal(resolveGameId('없는게임', CONTENT.groups), null);

  // /games URL segment safety: a title that is not one clean path segment must
  // fail the build instead of escaping dist/games/ or becoming unreachable.
  assert.equal(toGameSegment('아스카'), '아스카');
  assert.equal(toGameSegment('아스카'.normalize('NFD')), '아스카');
  assert.equal(toGameSegment('테디스 헤이븐'), '테디스-헤이븐');
  assert.equal(toGameSegment('더  워킹 트레이드'), '더-워킹-트레이드');
  // Two different titles may collapse onto one segment; `src/pages/games/[game].astro`
  // throws on that pair before any page is written, which is what keeps
  // `resolveGameId` unambiguous at runtime.
  assert.equal(toGameSegment('A B'), toGameSegment('A-B'));
  assert.equal(toGameSegment('A  B'), 'A-B');
  assert.equal(toGameSegment('A-B'), toGameSegment('A B'));
  for (const unsafe of ['.', '..', '', ' a', 'a ', 'a/b', 'a\\b', 'a#b', 'a?b', 'a%b', 'a\tb', 'a\u007fb']) {
    assert.equal(toGameSegment(unsafe), null, `Unsafe game segment accepted: ${JSON.stringify(unsafe)}`);
  }

  // /games/<title> focus pages: one per catalog group, dim state already in SSR.
  const gamesPages = new Map();
  for (const group of CONTENT.groups) {
    const title = group.title.normalize('NFC').trim();
    const htmlPath = path.join(DIST_DIR, 'games', requireGameSegment(title), 'index.html');
    assert.ok(fs.existsSync(htmlPath), `Missing built game page: ${htmlPath}`);
    const html = fs.readFileSync(htmlPath, 'utf8');
    gamesPages.set(group.id, html);
    assert.ok(!html.includes('content="undefined"'), `Undefined meta on /games/${title}`);
    assert.equal(
      readDocumentTitle(html),
      `${group.title} | K-Patch`,
      `Unexpected SEO title on /games/${title}/`
    );
    assert.ok(
      html.includes('<meta name="robots" content="noindex, follow">'),
      `Game page must stay out of the index: ${group.id}`
    );
    assert.ok(
      !html.includes('"@type":"WebSite"'),
      `Game page must not claim the site entity: ${group.id}`
    );
    const props = decodeIslandProps(html);
    assert.ok(props.includes('"initialGroups"'), `Game page props missing initialGroups: ${group.id}`);
    assert.ok(
      props.includes(`"initialFocusedGameId":[0,"${group.id}"]`),
      `Game page props missing initialFocusedGameId ${group.id}`
    );
    for (const detailKey of ['description', 'installation', 'changelog']) {
      assert.ok(
        !props.includes(`"${detailKey}"`),
        `Game page props must not carry "${detailKey}": ${group.id}`
      );
    }
    const dimAttrs = [...html.matchAll(/data-game-group-dimmed="(true|false)"/g)].map(
      (match) => match[1]
    );
    assert.equal(
      dimAttrs.length,
      CONTENT.groups.length,
      `Every game section must carry a dim state: ${group.id}`
    );
    assert.equal(
      dimAttrs.filter((value) => value === 'false').length,
      1,
      `Exactly one game section must stay bright: ${group.id}`
    );
    assert.equal(
      (html.match(/<div[^>]*data-game-scrim/g) || []).length,
      1,
      `Game page must render exactly one scrim: ${group.id}`
    );
    assert.ok(
      /<div[^>]*data-game-scrim[^>]*data-active="false"/.test(html),
      `Game scrim must start inactive until the focused row is in view: ${group.id}`
    );
    const focusedSection = html.match(
      new RegExp(
        `<section[^>]*data-game-group="${group.id}"[^>]*data-game-group-dimmed="(true|false)"`
      )
    );
    assert.ok(focusedSection, `Focused game section markup missing: ${group.id}`);
    assert.equal(
      focusedSection[1],
      'false',
      `Focused game section must not be dimmed: ${group.id}`
    );
    const focusedCard = html.match(
      new RegExp(
        `<section[^>]*data-game-group="${group.id}"[^>]*data-game-focus="(true|false)"`
      )
    );
    assert.ok(focusedCard, `Focused game card markup missing: ${group.id}`);
    assert.equal(
      focusedCard[1],
      'true',
      `Focused game must be marked as the focus card: ${group.id}`
    );
    assert.equal(
      (html.match(/data-game-focus="true"/g) || []).length,
      1,
      `Exactly one game card may be focused: ${group.id}`
    );
    const canonical = html.match(/<link rel="canonical" href="([^"]+)"/);
    assert.ok(canonical, `Missing canonical on /games/${title}`);
    assert.ok(
      decodeURIComponent(canonical[1]).normalize('NFC').endsWith(`/games/${requireGameSegment(title)}/`),
      `Unexpected canonical on /games/${title}: ${canonical[1]}`
    );
  }

  const sitemapFiles = fs
    .readdirSync(DIST_DIR)
    // The index file only lists the chunk files; reading it would inject
    // `sitemap-0.xml` as if it were a page URL.
    .filter((name) => /^sitemap-\d+\.xml$/.test(name));
  assert.ok(sitemapFiles.length > 0, 'Sitemap must be generated');
  const sitemapText = sitemapFiles
    .map((name) => fs.readFileSync(path.join(DIST_DIR, name), 'utf8'))
    .join('\n');
  // The sitemap is a discovery channel, so it must list exactly the indexed
  // documents: the homepage and one URL per patch. The `/games/<title>/` hub is
  // a noindex focus view and the `/patches/<slug>/` stubs are retired URLs.
  const sitemapUrls = [...sitemapText.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    (match) => match[1]
  );
  const sitemapPaths = sitemapUrls.map((url) => decodeURI(new URL(url).pathname));
  assert.equal(
    sitemapPaths.filter((pathname) => pathname.startsWith('/patches/')).length,
    0,
    'Retired /patches/ URLs must stay out of the sitemap'
  );
  assert.equal(
    sitemapPaths.filter((pathname) => /^\/games\/[^/]+\/?$/.test(pathname)).length,
    0,
    'Game focus hubs must stay out of the sitemap'
  );
  const expectedSitemapPaths = new Set([
    '/',
    ...CONTENT.groups.flatMap((group) => {
      const title = group.title.normalize('NFC').trim();
      return group.patches.map((patch) => decodeURI(new URL(buildGamePostPath(title, patch.slug), 'https://k-patch.github.io').pathname));
    }),
  ]);
  assert.deepEqual(
    [...new Set(sitemapPaths)].sort(),
    [...expectedSitemapPaths].sort(),
    'Sitemap must contain the homepage and exactly one URL per patch'
  );

  for (const [label, html] of [
    ['index', indexHtml],
    ['patch', builtPages.get(PRIMARY_PATCH.key)],
  ]) {
    assert.ok(html, `Missing ${label} HTML for the dim check`);
    const dimAttrs = [...html.matchAll(/data-game-group-dimmed="(true|false)"/g)].map(
      (match) => match[1]
    );
    assert.ok(dimAttrs.length > 0, `${label} must render the game sections`);
    assert.ok(
      dimAttrs.every((value) => value === 'false'),
      `${label} must not dim any game section`
    );
    assert.equal(
      (html.match(/<div[^>]*data-game-scrim/g) || []).length,
      1,
      `${label} must render the inert scrim`
    );
    assert.ok(
      /<div[^>]*data-game-scrim[^>]*data-active="false"/.test(html),
      `${label} must keep the scrim inactive`
    );
    assert.equal(
      (html.match(/data-game-focus="true"/g) || []).length,
      0,
      `${label} must not render a focused card`
    );
  }

  // The CMS/admin surface is gone: no copied admin route, no widget reference in
  // any built HTML/JS/CSS (the widget used to be bundled into a Layout asset chunk).
  assert.ok(
    !fs.existsSync(path.join(DIST_DIR, 'admin')),
    'dist/admin/ must not exist: public/admin was removed'
  );
  assert.ok(
    !fs.existsSync(path.join(DIST_DIR, 'admin.html')),
    'dist/admin.html must not exist: public/admin was removed'
  );

  const adminMarkers = [
    'identity.netlify.com',
    'netlify-identity-widget',
    'netlifyIdentity',
    'decap-cms',
  ];
  for (const asset of collectDistFiles(
    DIST_DIR,
    /\.(?:[cm]?js|css)(?:\.map)?$/i
  )) {
    const text = fs.readFileSync(asset, 'utf8').toLowerCase();
    for (const marker of adminMarkers) {
      assert.ok(
        !text.includes(marker.toLowerCase()),
        `${path.relative(DIST_DIR, asset)} must not reference ${marker}`
      );
    }
  }
  for (const page of collectDistFiles(DIST_DIR, /\.html$/i, false)) {
    const html = fs.readFileSync(page, 'utf8');
    assert.ok(
      !/<script[^>]+src="[^"]*(?:identity\.netlify\.com|decap-cms|netlify-identity-widget)/i.test(
        html
      ),
      `${path.relative(DIST_DIR, page)} must not load the CMS widget`
    );
    assert.ok(
      !/(?:href|src|action|formaction)\s*=\s*["']\/(?!\/)(?:[^"']*\/)?admin(?=["'#?/])/i.test(html),
      `${path.relative(DIST_DIR, page)} must not link to /admin/`
    );
  }

  const enshroudedHtml = builtPages.get(PRIMARY_PATCH.key);

  // The open patch's detail is inlined (props + SSR markup) for crawlability.
  const enshroudedProps = decodeIslandProps(enshroudedHtml);
  assert.ok(
    enshroudedProps.includes('"description"'),
    'Patch page must inline its own detail instead of fetching on first paint'
  );
  for (const section of ['installation', 'changelog']) {
    if (!PRIMARY_PATCH.sections[section]) continue;
    assert.ok(
      enshroudedProps.includes(`"${section}"`),
      `Inlined detail must carry its ${section} section`
    );
  }
  const expectedSectionCount = sectionCount(PRIMARY_PATCH);
  const enshroudedSectionCount = [
    ...enshroudedHtml.matchAll(
      /<div data-tab-section="(?:description|installation|changelog)"/g
    ),
  ].length;
  assert.equal(
    enshroudedSectionCount,
    expectedSectionCount,
    `Patch page must server-render ${expectedSectionCount} detail sections`
  );
  if (PRIMARY_PATCH.body.includes('`')) {
    assert.ok(
      /<code[^>]*>\s*\S/.test(enshroudedHtml),
      'Patch page must server-render its markdown body, not only serialized props'
    );
  }

  // Local asset integrity: every asset the content references must ship, every
  // archive must parse, and any JSON shipped both standalone and inside a ZIP
  // for the same patch must be byte-identical.
  const localAssetUrls = CONTENT_ASSET_URLS;
  assert.ok(localAssetUrls.size > 0, 'Content must reference at least one local asset');
  for (const relUrl of [...localAssetUrls].sort()) {
    const size = getFileSize(relUrl, path.join(ROOT_DIR, 'public'));
    assert.ok(size && size !== '0 B', `Expected non-empty asset for ${relUrl}`);
    const distFile = path.join(DIST_DIR, relUrl.replace(/^\//, ''));
    assert.ok(fs.existsSync(distFile), `Missing dist file: ${distFile}`);
  }

  const zipArchives = new Map();
  for (const relUrl of [...localAssetUrls].filter((url) => /\.zip$/i.test(url)).sort()) {
    const zipPath = path.join(ROOT_DIR, 'public', relUrl.replace(/^\//, ''));
    const archive = readZipCentralDirectory(zipPath);
    assert.ok(archive.entries.length > 0, `ZIP archive has no entries: ${relUrl}`);
    zipArchives.set(relUrl, archive);
  }
  for (const relUrl of [...localAssetUrls].filter((url) => url.endsWith('.json')).sort()) {
    const standalone = fs.readFileSync(path.join(ROOT_DIR, 'public', relUrl.replace(/^\//, '')));
    const jsonText = standalone.toString('utf8');
    assert.ok(jsonText.trim().length > 0, `JSON asset is empty: ${relUrl}`);
    const parsed = JSON.parse(jsonText);
    assert.ok(parsed && typeof parsed === 'object', `JSON asset is not an object: ${relUrl}`);
    const base = path.basename(relUrl).toLowerCase();
    const relatedUrls = new Set(
      CONTENT.patches
        .filter((patch) => patch.files.some((file) => file.url === relUrl))
        .flatMap((patch) => patch.files.map((file) => file.url))
    );
    for (const archiveUrl of relatedUrls) {
      const archive = zipArchives.get(archiveUrl);
      if (!archive) continue;
      const entry = archive.entries.find(
        (candidate) => path.basename(candidate.name).toLowerCase() === base
      );
      if (!entry) continue;
      assert.equal(
        Buffer.compare(extractZipEntryBuffer(archive.buf, entry), standalone),
        0,
        `${base} differs between ${relUrl} and ${archiveUrl}`
      );
    }
  }

  // Match archive contents to paths documented inline or in an install tree.
  for (const patch of CONTENT.patches) {
    const localZips = patch.files.filter(
      (file) => file.url?.startsWith('/') && /\.zip$/i.test(file.url)
    );
    if (localZips.length === 0) continue;
    const archives = localZips.map((file) => ({
      file,
      entries: zipArchives.get(file.url).entries.map((entry) => entry.name),
    }));
    const normalize = (name) => {
      const value = name.replace(/\\/g, '/');
      const index = value.toLowerCase().indexOf('bepinex/');
      return index >= 0 ? value.slice(index) : value;
    };
    const treeArchives = archives.filter((archive) =>
      archive.entries.some((name) => /(^|\/)bepinex\//i.test(name))
    );
    const pluginEntries = archives
      .flatMap((archive) => archive.entries)
      .map((name) => normalize(name).toLowerCase())
      .filter((name) => /^bepinex\/plugins\/.+\.dll$/.test(name));
    const inlinePaths = [
      ...stripFencedCode(patch.body).matchAll(
        /`((?:[^`]*[\\/])?BepInEx[\\/]plugins[\\/][^`]+?\.(?:dll|json|ttc|txt))`/gi
      ),
    ].map((match) => match[1]);
    // Archives containing BepInEx paths can be matched directly to the tree.
    const treePaths = treeArchives.length > 0 ? collectFolderTreeFiles(patch.body) : [];
    const claims = new Set(
      [...inlinePaths, ...treePaths]
        .map((name) => normalize(name).toLowerCase())
        .filter((name) => name.startsWith('bepinex/plugins/'))
    );
    const claimedDlls = [...claims].filter((claim) => claim.endsWith('.dll'));
    if (claimedDlls.length > 0 || pluginEntries.length > 0) {
      assert.deepEqual(
        [...new Set(pluginEntries)].sort(),
        claimedDlls.sort(),
        `Plugin DLL entries in ${localZips
          .map((file) => file.url)
          .join(', ')} must match the install instructions in ${patch.key}`
      );
    }
    // BepInEx-tree archives are closed sets: each may ship only files the post
    // documents, so loader/core files cannot ride along in any archive.
    if (treeArchives.length > 0) {
      const shippedEntries = [];
      for (const archive of treeArchives) {
        const entryNames = archive.entries.map((name) => name.toLowerCase());
        const files = entryNames.filter((name) => !name.endsWith('/'));
        const directories = entryNames.filter((name) => name.endsWith('/'));
        assert.ok(
          directories.every((directory) => files.some((file) => file.startsWith(directory))),
          `Archive ${archive.file.url} contains a directory with no files`
        );
        assert.equal(
          new Set(entryNames).size,
          entryNames.length,
          `Archive ${archive.file.url} must not contain duplicate entries`
        );
        for (const name of files) {
          const key = normalize(name);
          assert.ok(
            claims.has(key),
            `ZIP entry ${name} is not documented in ${patch.key}`
          );
          shippedEntries.push(key);
        }
      }
      assert.deepEqual(
        shippedEntries.sort(),
        [...claims].sort(),
        `Archive entries in ${localZips
          .map((file) => file.url)
          .join(', ')} must match the documented plugin files in ${patch.key}`
      );
    }
  }

  assert.equal(
    getFileNameFromUrl(
      'https://builds.bepinex.dev/projects/bepinex_be/793/BepInEx-Unity.IL2CPP-win-x64-6.0.0-be.793%2Bdbc82f0.zip'
    ),
    'BepInEx-Unity.IL2CPP-win-x64-6.0.0-be.793+dbc82f0.zip'
  );

  // Markdown shape: every patch body and each declared section must carry text,
  // and inline figures must resolve locally and declare alt text.
  for (const patch of CONTENT.patches) {
    assert.ok(patch.body.trim().length > 0, `Empty body in ${patch.key}`);
    const retiredCopy = [
      patch.frontmatter,
      patch.sections.description ?? '',
      patch.sections.installation ?? '',
      patch.sections.changelog ?? '',
    ]
      .join('\n')
      .normalize('NFKC')
      .replace(/\s+/g, '');
    assert.ok(
      !retiredCopy.includes('통합팩'),
      `Patch ${patch.key} still uses the retired "통합팩" label`
    );
    for (const section of ['description', 'installation', 'changelog']) {
      const text = patch.sections[section];
      if (text === undefined) continue;
      assert.ok(text.trim().length > 0, `Empty ${section} section in ${patch.key}`);
    }
    const html = builtPages.get(patch.key);
    const seenFigures = new Set();
    for (const figure of patch.figures) {
      assert.ok(
        figure.alt.trim().length > 0,
        `Figure without alt text in ${patch.key}: ${figure.src}`
      );
      assert.ok(
        figure.src.startsWith('/'),
        `Figure must use a local path in ${patch.key}: ${figure.src}`
      );
      assert.ok(
        !seenFigures.has(figure.src),
        `Duplicate figure src in ${patch.key}: ${figure.src}`
      );
      seenFigures.add(figure.src);
    }
    if (patch.figures.some((figure) => figure.caption)) {
      assert.ok(
        html.includes('patch-figure-caption'),
        `Figure captions missing in ${patch.slug}`
      );
    }
  }

  console.log('  OK: Unit, security, and dist HTML checks passed.');
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname;
      try {
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }

      let filePath = path.join(DIST_DIR, pathname);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, 'index.html');
      } else if (!fs.existsSync(filePath) && fs.existsSync(filePath + '/index.html')) {
        filePath = filePath + '/index.html';
      }

      if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      });
      fs.createReadStream(filePath).pipe(res);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });

    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const h of handlers) h(msg.params);
      }
    });
  }

  on(method, handler) {
    const list = this.listeners.get(method) || [];
    list.push(handler);
    this.listeners.set(method, list);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const detail = typeof params.expression === 'string' ? `: ${params.expression.trim().slice(0, 220)}` : '';
        reject(new Error(`CDP timeout after 20000ms: ${method}${detail}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Page eval exception: ${
          res.exceptionDetails.exception?.description || res.exceptionDetails.text
        }`
      );
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

async function waitForCondition(cdp, expr, timeoutMs = 5000, label = expr) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const ok = await cdp.eval(`Boolean(${expr})`);
      if (ok) return;
    } catch (error) {
      // A navigation can swap documents between the send and the evaluate;
      // retry until the new document is ready instead of failing the gate.
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(
    `Timed out waiting for: ${label}${lastError ? ` (last error: ${lastError.message})` : ''}`
  );
}

async function launchChromium() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k-patch-cdp-'));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
    'about:blank',
  ];

  const proc = spawn(CHROMIUM_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Chromium CDP startup timeout. stderr:\n${stderr}`));
    }, 10000);

    const onData = (chunk) => {
      const text = chunk.toString();
      stderr += text;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };

    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}). stderr:\n${stderr}`));
    });
  });

  const browserPort = new URL(wsUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${browserPort}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === 'page');
  assert.ok(pageTarget && pageTarget.webSocketDebuggerUrl, 'No page CDP target found');

  return {
    proc,
    userDataDir,
    pageWsUrl: pageTarget.webSocketDebuggerUrl,
    browserPort,
  };
}

function decoBandVerticalPercent(backgroundPosition) {
  const parts = backgroundPosition.trim().split(/\s+/);
  const vertical = parts[1] ?? parts[0];
  if (vertical === 'top' || vertical === '0px' || vertical === '0%') return 0;
  if (vertical === 'bottom' || vertical === '100%') return 100;
  return NaN;
}

async function assertDecoBands(cdp, label, expectedWidth = null) {
  const state = await cdp.eval(`(() => {
    const bands = [...document.querySelectorAll('[data-deco-strip]')].map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        width: r.width,
        height: r.height,
        backgroundImage: cs.backgroundImage,
        backgroundSize: cs.backgroundSize,
        backgroundPosition: cs.backgroundPosition,
        position: cs.position,
        ariaHidden: el.getAttribute('aria-hidden')
      };
    });
    const footer = document.querySelector('footer');
    const footerRect = footer ? footer.getBoundingClientRect() : null;
    return {
      bands,
      footerTop: footerRect ? footerRect.top : null,
      footerBottom: footerRect ? footerRect.bottom : null,
      scrollY: window.scrollY,
      clientWidth: document.documentElement.clientWidth,
      scrollHeight: document.documentElement.scrollHeight
    };
  })()`);

  assert.equal(state.bands.length, 2, `${label}: expected a top band and a footer band`);
  if (expectedWidth !== null) {
    assert.equal(
      state.clientWidth,
      expectedWidth,
      `${label}: expected a ${expectedWidth}px layout viewport, got ${state.clientWidth}`
    );
  }
  const [topBand, footerBand] = state.bands;
  for (const [idx, band] of state.bands.entries()) {
    assert.ok(Math.abs(band.height - 10) < 0.01, `${label}: band ${idx} must be 10px tall: ${band.height}`);
    assert.ok(
      Math.abs(band.width - state.clientWidth) <= 0.5,
      `${label}: band ${idx} must span the viewport: ${band.width} vs clientWidth ${state.clientWidth}`
    );
    assert.ok(Math.abs(band.left) <= 0.5, `${label}: band ${idx} must start at the left edge: ${band.left}`);
    assert.ok(
      band.backgroundImage.includes('/images/og-default.png'),
      `${label}: band ${idx} must use the brand image: ${band.backgroundImage}`
    );
    assert.equal(
      band.backgroundSize,
      'cover',
      `${label}: band ${idx} must keep the image aspect ratio: ${band.backgroundSize}`
    );
    assert.equal(band.ariaHidden, 'true', `${label}: band ${idx} must be aria-hidden`);
    assert.equal(
      band.position,
      'static',
      `${label}: band ${idx} must stay in normal flow: ${band.position}`
    );
  }
  assert.equal(
    decoBandVerticalPercent(topBand.backgroundPosition),
    0,
    `${label}: top band must reveal the image top: ${topBand.backgroundPosition}`
  );
  assert.equal(
    decoBandVerticalPercent(footerBand.backgroundPosition),
    100,
    `${label}: footer band must reveal the image bottom: ${footerBand.backgroundPosition}`
  );
  assert.ok(
    Math.abs(topBand.top + state.scrollY) <= 0.5,
    `${label}: top band must sit at the document top: ${topBand.top + state.scrollY}`
  );
  assert.ok(state.footerTop !== null, `${label}: footer must render`);
  assert.ok(
    Math.abs(footerBand.bottom - state.footerTop) <= 0.5,
    `${label}: footer band must sit directly above the footer: bandBottom ${footerBand.bottom} vs footerTop ${state.footerTop}`
  );
  assert.ok(
    Math.abs(state.footerBottom + state.scrollY - state.scrollHeight) <= 1,
    `${label}: footer must end the document: ${state.footerBottom + state.scrollY} vs ${state.scrollHeight}`
  );
  if (label === 'index desktop') {
    const decoded = await cdp.eval(`fetch('/images/og-default.png')
      .then((res) => res.ok ? res.blob() : Promise.reject(new Error('status ' + res.status)))
      .then((blob) => createImageBitmap(blob))
      .then((bitmap) => ({ width: bitmap.width, height: bitmap.height }))`);
    assert.ok(
      decoded.width > 0 && decoded.height > 0,
      `${label}: brand image must decode: ${decoded.width}x${decoded.height}`
    );
  }
  console.log(
    `  ${label} bands: top ${topBand.height}px, footer ${footerBand.height}px, bandBottom/footerTop ${(footerBand.bottom - state.footerTop).toFixed(1)}px`
  );
}

async function runBrowserChecks(baseUrl) {
  console.log('[2/3] Launching headless Chromium CDP...');
  const { proc, userDataDir, pageWsUrl, browserPort } = await launchChromium();
  const cdp = new CDPClient(pageWsUrl);

  const consoleErrors = [];
  const pageExceptions = [];
  const localHttpErrors = [];
  const dialogs = [];
  const detailRequests = new Map();
  const detailRequestStarts = new Map();

  try {
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push(params.args.map((a) => a.value ?? a.description).join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      pageExceptions.push(params.exceptionDetails?.text || 'exceptionThrown');
    });
    cdp.on('Network.requestWillBeSent', (params) => {
      const url = params.request?.url || '';
      if (url.includes('/data/patches/')) {
        const name = decodeURIComponent(url.split('/').slice(-2).join('/'));
        detailRequestStarts.set(name, (detailRequestStarts.get(name) || 0) + 1);
      }
    });
    cdp.on('Network.responseReceived', (params) => {
      const url = params.response?.url || '';
      if (url.includes('/data/patches/')) {
        const name = decodeURIComponent(url.split('/').slice(-2).join('/'));
        detailRequests.set(name, (detailRequests.get(name) || 0) + 1);
      }
      if (url.startsWith(baseUrl) && params.response.status >= 400) {
        localHttpErrors.push(`${params.response.status} ${url}`);
      }
    });
    cdp.on('Page.javascriptDialogOpening', (params) => {
      dialogs.push(`${params.type}: ${params.message}`);
    });

    // Desktop 1280x800
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await waitForCondition(
      cdp,
      `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
      8000,
      'all content game groups rendered'
    );

    assert.equal(detailRequests.size, 0, 'First paint must not fetch any patch detail');
    assert.equal(detailRequestStarts.size, 0, 'First paint must not start any patch detail request');
    const indexCardGeometry = await cdp.eval(
      `[...document.querySelectorAll('[data-game-group]')].map((el) => ({
        focus: el.getAttribute('data-game-focus'),
        radius: getComputedStyle(el).borderTopLeftRadius,
        paddingLeft: getComputedStyle(el).paddingLeft,
        marginLeft: getComputedStyle(el).marginLeft,
        borderTopWidth: getComputedStyle(el).borderTopWidth,
      }))`
    );
    assert.ok(
      indexCardGeometry.every(
        (entry) =>
          entry.focus === 'false' &&
          entry.radius === '0px' &&
          entry.paddingLeft === '0px' &&
          entry.marginLeft === '0px' &&
          entry.borderTopWidth === '0px'
      ),
      'The index must not render a focus card'
    );

    const titleEnGroupId = CONTENT.groups.find((group) => group.titleEn)?.id ?? null;
    const layoutSummary = await cdp.eval(`(() => {
      const groups = [...document.querySelectorAll('[data-game-group]')];
      const patches = [...document.querySelectorAll('[data-patch-item]')];
      const patchesByGroup = {};
      for (const group of groups) {
        patchesByGroup[group.getAttribute('data-game-group')] = [...group.querySelectorAll('[data-patch-item]')].map((el) => el.getAttribute('data-patch-item'));
      }
      const groupTitles = groups.map((group) => {
        const en = group.querySelector('[data-game-title-en]');
        const ko = group.querySelector('h2');
        return { id: group.getAttribute('data-game-group'), en: en ? en.textContent.trim() : '', ko: ko ? ko.textContent.trim() : '' };
      });
      const titleEnGroupId = ${JSON.stringify(titleEnGroupId)};
      const titleEnGroup = titleEnGroupId
        ? groups.find((group) => group.getAttribute('data-game-group') === titleEnGroupId)
        : null;
      const titleEn = titleEnGroup ? titleEnGroup.querySelector('[data-game-title-en]') : null;
      const titleKo = titleEnGroup ? titleEnGroup.querySelector('h2') : null;
      const enRect = titleEn ? titleEn.getBoundingClientRect() : null;
      const koRect = titleKo ? titleKo.getBoundingClientRect() : null;
      return {
        groupIds: groups.map((group) => group.getAttribute('data-game-group')),
        groupCount: groups.length,
        patchCount: patches.length,
        thumbsPerGroup: groups.map((group) => group.querySelectorAll('[data-game-thumbnail]').length),
        patchesByGroup,
        guideRows: groups.map((group) => {
          const rows = [...group.querySelectorAll('[data-patch-item]')];
          const guide = rows.find((row) => row.getAttribute('data-patch-kind') === 'guide');
          return {
            id: group.getAttribute('data-game-group'),
            firstSlug: rows[0]?.getAttribute('data-patch-item') ?? null,
            guideSlug: guide?.getAttribute('data-patch-item') ?? null,
          };
        }),
        modCounts: groups.map((group) => {
          const el = group.querySelector('[data-mod-count]');
          return {
            id: group.getAttribute('data-game-group'),
            value: Number(el?.getAttribute('data-mod-count') ?? NaN),
            text: el?.textContent?.trim() ?? null,
          };
        }),
        groupDates: groups.map((group) => {
          const el = group.querySelector('[data-group-date]');
          return {
            id: group.getAttribute('data-game-group'),
            value: el?.getAttribute('data-group-date') ?? null,
            text: el?.textContent?.trim() ?? null,
          };
        }),
        groupTitles,
        titleEnText: titleEn ? titleEn.textContent.trim() : null,
        titleKoText: titleKo ? titleKo.textContent.trim() : null,
        titleEnBottom: enRect ? enRect.bottom : null,
        titleKoTop: koRect ? koRect.top : null,
        titleEnGap: enRect && koRect ? koRect.top - enRect.bottom : null,
        titleEnFontSize: titleEn ? parseFloat(getComputedStyle(titleEn).fontSize) : null,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      };
    })()`);

    assert.equal(layoutSummary.groupCount, CONTENT.groups.length);
    assert.equal(layoutSummary.patchCount, CONTENT.patches.length);
    assert.deepEqual(
      layoutSummary.groupIds,
      CONTENT.groups.map((group) => group.id),
      'Game group order must follow the content order'
    );
    assert.equal(layoutSummary.thumbsPerGroup.length, CONTENT.groups.length);
    assert.ok(
      layoutSummary.thumbsPerGroup.every((count) => count === 1),
      'Each game group must render exactly one thumbnail'
    );
    for (const group of CONTENT.groups) {
      assert.deepEqual(
        layoutSummary.patchesByGroup[group.id],
        group.patches.map((patch) => patch.key),
        `Patch order mismatch for ${group.id}`
      );
      const guide = group.patches.find((patch) => patch.kind === 'guide');
      const guideRow = layoutSummary.guideRows.find((entry) => entry.id === group.id);
      assert.ok(guideRow, `Missing guide row summary for ${group.id}`);
      if (guide) {
        assert.equal(
          guideRow.firstSlug,
          guide.key,
          `Guide must be the first row in ${group.id}`
        );
        assert.equal(
          guideRow.guideSlug,
          guide.key,
          `Guide row missing in ${group.id}`
        );
      } else {
        assert.equal(guideRow.guideSlug, null, `Unexpected guide row in ${group.id}`);
      }
      const expectedModCount = group.patches.filter(
        (patch) => patch.kind !== 'guide'
      ).length;
      const modCount = layoutSummary.modCounts.find((entry) => entry.id === group.id);
      assert.equal(
        modCount.value,
        expectedModCount,
        `Mod count attribute mismatch for ${group.id}`
      );
      assert.equal(
        modCount.text,
        `모드·패치 ${expectedModCount}개`,
        `Mod count label mismatch for ${group.id}`
      );
      const groupDate = layoutSummary.groupDates.find(
        (entry) => entry.id === group.id
      );
      const modDates = group.patches
        .filter((patch) => patch.kind !== 'guide')
        .map((patch) => patch.versionDate);
      const expectedGroupDate =
        modDates.length > 0
          ? modDates.reduce((latest, date) => (date > latest ? date : latest))
          : group.patches[0].versionDate;
      assert.equal(
        groupDate.value,
        expectedGroupDate,
        `Group date mismatch for ${group.id}`
      );
      assert.equal(
        groupDate.text,
        expectedGroupDate,
        `Group date label mismatch for ${group.id}`
      );
    }
    for (const t of layoutSummary.groupTitles) {
      const expectedGroup = CONTENT.groups.find((group) => group.id === t.id);
      assert.ok(expectedGroup, `Unexpected game group in the DOM: ${t.id}`);
      assert.equal(t.en, expectedGroup.titleEn ?? '', `English title mismatch for ${t.id}`);
      assert.equal(t.ko, expectedGroup.title, `Korean title mismatch for ${t.id}`);
    }
    const titleEnGroup = CONTENT.groups.find((group) => group.titleEn);
    if (titleEnGroup) {
      assert.equal(layoutSummary.titleEnText, titleEnGroup.titleEn);
      assert.equal(layoutSummary.titleKoText, titleEnGroup.title);
      assert.ok(
        layoutSummary.titleEnBottom <= layoutSummary.titleKoTop + 0.5,
        `English title must sit above Korean: enBottom ${layoutSummary.titleEnBottom} vs koTop ${layoutSummary.titleKoTop}`
      );
      assert.ok(
        layoutSummary.titleEnFontSize <= 12,
        `English title should stay compact: ${layoutSummary.titleEnFontSize}px`
      );
      assert.ok(
        layoutSummary.titleEnGap <= 4,
        `English/Korean row gap should stay tight: ${layoutSummary.titleEnGap}px`
      );
      console.log(
        `  Title stack: EN ${layoutSummary.titleEnFontSize}px, gap ${layoutSummary.titleEnGap.toFixed(1)}px`
      );
    }
    assert.ok(
      layoutSummary.scrollWidth <= layoutSummary.innerWidth,
      `Desktop horizontal overflow: ${layoutSummary.scrollWidth} > ${layoutSummary.innerWidth}`
    );

    const guidePatches = CONTENT.patches.filter((patch) => patch.kind === 'guide');
    assert.ok(guidePatches.length > 0, 'Need at least one guide patch');
    for (const guidePatch of guidePatches) {
      assert.equal(
        guidePatch.files.length,
        1,
        `Guide ${guidePatch.slug} must declare exactly one download`
      );
      const guideRowState = await cdp.eval(`(() => {
        const row = document.querySelector('[data-patch-item="${guidePatch.key}"]');
        const badge = row?.querySelector('button[aria-expanded] [data-patch-guide-badge]');
        const title = row?.querySelector('h3');
        return {
          found: Boolean(row),
          badgeText: badge?.textContent?.trim() ?? null,
          badgePrecedesTitle: Boolean(
            badge &&
              title &&
              (badge.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING)
          ),
          hasDateSpan: Boolean(row?.querySelector('[data-patch-version-date]')),
          hasMenu: Boolean(row?.querySelector('button[aria-haspopup="menu"]')),
          hasDownload: [...(row?.querySelectorAll('button') ?? [])].some((btn) =>
            btn.textContent?.includes('다운로드')
          ),
        };
      })()`);
      assert.equal(guideRowState.found, true, `Guide row must render: ${guidePatch.slug}`);
      assert.equal(
        guideRowState.hasMenu,
        false,
        `A single-file guide must not render a file menu: ${guidePatch.slug}`
      );
      assert.equal(
        guideRowState.hasDownload,
        true,
        `A single-file guide must render a download button: ${guidePatch.slug}`
      );
      assert.equal(
        guideRowState.badgeText,
        '필수',
        `Guide row must show the exact 필수 badge: ${guidePatch.slug}`
      );
      assert.equal(
        guideRowState.badgePrecedesTitle,
        true,
        `Guide badge must precede the title: ${guidePatch.slug}`
      );
      assert.equal(
        guideRowState.hasDateSpan,
        false,
        `Guide row must hide its date span: ${guidePatch.slug}`
      );
    }

    const modPatch = CONTENT.patches.find((patch) => patch.kind === 'mod');
    assert.ok(modPatch, 'Need a mod patch for the rendered-date check');
    const modRowState = await cdp.eval(`(() => {
      const row = document.querySelector('[data-patch-item="${modPatch.key}"]');
      const date = row?.querySelector('[data-patch-version-date]');
      return {
        kind: row?.getAttribute('data-patch-kind') ?? null,
        hasGuideBadge: Boolean(row?.querySelector('[data-patch-row] [data-patch-guide-badge]')),
        dateAttr: date?.getAttribute('data-patch-version-date') ?? null,
        dateText: date?.textContent?.trim() ?? null,
      };
    })()`);
    assert.equal(modRowState.kind, 'mod', 'Mod row must keep data-patch-kind="mod"');
    assert.equal(
      modRowState.hasGuideBadge,
      false,
      'Mod row must not render the guide badge'
    );
    assert.equal(
      modRowState.dateAttr,
      modPatch.versionDate,
      'Mod row must expose its version date'
    );
    assert.equal(
      modRowState.dateText,
      modPatch.versionDate,
      'Mod row must render its version date'
    );

    await assertDecoBands(cdp, 'index desktop');

    // Steady-state rect invariants before & after expanding the first patch
    const rectGroupIds = [
      PRIMARY_PATCH.game,
      ...CONTENT.groups
        .filter((group) => group.id !== PRIMARY_PATCH.game)
        .slice(0, 2)
        .map((group) => group.id),
    ];
    assert.equal(rectGroupIds.length, 3, 'Need three game groups for the layout invariant');
    const rectExpr = `(() => {
      const ids = ${JSON.stringify(rectGroupIds)};
      const thumb = document.querySelector('[data-game-group="' + ids[0] + '"] [data-game-thumbnail]').getBoundingClientRect();
      const others = ids.slice(1).map((id) => document.querySelector('[data-game-group="' + id + '"]').getBoundingClientRect().width);
      return { thumbWidth: thumb.width, thumbHeight: thumb.height, others };
    })()`;
    const beforeRects = await cdp.eval(rectExpr);

    await cdp.eval(`document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"]').getAttribute('data-expanded') === 'true'`,
      3000,
      'first patch expanded'
    );

    // Lazy path: a row that was not inlined must fetch its body and render it.
    await waitForCondition(
      cdp,
      `(() => {
        const section = document.querySelector('[data-patch-panel="${patchPanelId(PRIMARY_PATCH.game, PRIMARY_PATCH.slug)}"] [data-tab-section="description"]');
        return Boolean(section && section.textContent.trim().length > 20);
      })()`,
      5000,
      'lazy detail rendered in the expanded panel'
    );
    const lazySections = await cdp.eval(`(() => {
      const parts = [...document.querySelectorAll('[data-patch-panel="${patchPanelId(PRIMARY_PATCH.game, PRIMARY_PATCH.slug)}"] [data-tab-section]')];
      return { count: parts.length, hidden: parts.filter((el) => !el.checkVisibility()).length };
    })()`);
    assert.equal(
      lazySections.count,
      sectionCount(PRIMARY_PATCH),
      'Expanded patch must render its declared detail sections'
    );
    assert.equal(lazySections.hidden, lazySections.count - 1, 'Only the active detail section may be visible');

    await new Promise((r) => setTimeout(r, 320));

    const afterRects = await cdp.eval(`(() => {
      const ids = ${JSON.stringify(rectGroupIds)};
      const thumb = document.querySelector('[data-game-group="' + ids[0] + '"] [data-game-thumbnail]').getBoundingClientRect();
      const others = ids.slice(1).map((id) => document.querySelector('[data-game-group="' + id + '"]').getBoundingClientRect().width);
      const panel = document.querySelector('[data-patch-panel="${patchPanelId(PRIMARY_PATCH.game, PRIMARY_PATCH.slug)}"] > div');
      return {
        thumbWidth: thumb.width,
        thumbHeight: thumb.height,
        others,
        panelInert: panel.hasAttribute('inert'),
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      };
    })()`);

    assert.ok(Math.abs(afterRects.thumbWidth - beforeRects.thumbWidth) < 0.5);
    assert.ok(Math.abs(afterRects.thumbHeight - beforeRects.thumbHeight) < 0.5);
    for (let i = 0; i < beforeRects.others.length; i += 1) {
      assert.ok(
        Math.abs(afterRects.others[i] - beforeRects.others[i]) < 0.5,
        `Other group width shifted after expanding ${PRIMARY_PATCH.key}`
      );
    }
    assert.equal(afterRects.panelInert, false);
    assert.ok(afterRects.scrollWidth <= afterRects.innerWidth);

    // Focus dimming: while one post is open, the other rows step back so the active one
    // reads first. Opacity is animated, so every read waits for the settled value.
    await cdp.eval(`document.activeElement instanceof HTMLElement && document.activeElement.blur()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none' });
    await waitForCondition(
      cdp,
      `(() => {
        const heads = [...document.querySelectorAll('[data-patch-item][data-expanded="false"] [data-patch-row]')];
        return heads.length > 0 && heads.every((head) => Math.abs(parseFloat(getComputedStyle(head).opacity) - 0.6) < 0.01);
      })()`,
      1500,
      'collapsed rows faded while enshrouded is open'
    );

    const dimState = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('[data-patch-item]')];
      return rows.map((row) => {
        const head = row.querySelector('[data-patch-row]');
        return {
          slug: row.getAttribute('data-patch-item'),
          expanded: row.getAttribute('data-expanded') === 'true',
          dimmed: head.getAttribute('data-dimmed'),
          opacity: parseFloat(getComputedStyle(head).opacity),
          height: row.getBoundingClientRect().height,
        };
      });
    })()`);
    const activeRow = dimState.find((row) => row.expanded);
    const fadedRows = dimState.filter((row) => !row.expanded);
    assert.ok(activeRow, 'Expected one expanded row for the dim check');
    assert.equal(activeRow.slug, PRIMARY_PATCH.key, 'Unexpected active row for dim check');
    assert.ok(Math.abs(activeRow.opacity - 1) < 0.01, `Active row must stay opaque, got ${activeRow.opacity}`);
    assert.equal(fadedRows.length, dimState.length - 1, 'Only the active row may keep full strength');
    assert.ok(fadedRows.every((row) => row.dimmed === 'true'), 'Every other row must be marked dimmed');
    assert.ok(fadedRows.every((row) => Math.abs(row.opacity - 0.6) < 0.01), 'Every other row must fade to 0.6');
    console.log(`  Focus dim: ${fadedRows.length} rows at ${fadedRows[0]?.opacity}`);
    const rowHeadExpr = (slug) =>
      `[...document.querySelectorAll('[data-patch-item]')].find((row) => row.getAttribute('data-patch-item') === ${JSON.stringify(
        slug
      )}).querySelector('[data-patch-row]')`;
    const settledOpacityExpr = (slug, value) =>
      `Math.abs(parseFloat(getComputedStyle(${rowHeadExpr(slug)}).opacity) - ${value}) < 0.01`;
    const panelOpacity = await cdp.eval(`parseFloat(getComputedStyle(${rowHeadExpr(
      activeRow.slug
    )}.closest('[data-patch-item]').querySelector('.patch-panel-grid')).opacity)`);
    assert.ok(Math.abs(panelOpacity - 1) < 0.01, `The open panel must never be dimmed, got ${panelOpacity}`);

    // Hovering a faded row restores it; leaving fades it again.
    const probeSlug = fadedRows[fadedRows.length - 1].slug;
    const dimTiming = await cdp.eval(`(() => {
      const head = ${rowHeadExpr(probeSlug)};
      const activeHead = ${rowHeadExpr(activeRow.slug)};
      const cs = getComputedStyle(head);
      const activeCs = getComputedStyle(activeHead);
      return {
        property: cs.transitionProperty,
        duration: cs.transitionDuration,
        activeProperty: activeCs.transitionProperty,
        activeDuration: activeCs.transitionDuration,
      };
    })()`);
    assert.ok(dimTiming.property.includes('opacity'), `Dim transition must target opacity, got ${dimTiming.property}`);
    assert.equal(dimTiming.duration, '0.2s', `Dim transition must run 200ms, got ${dimTiming.duration}`);
    assert.ok(dimTiming.activeProperty.includes('opacity'), 'Active row must keep the opacity transition');
    assert.equal(dimTiming.activeDuration, '0.2s', `Active row transition must run 200ms, got ${dimTiming.activeDuration}`);
    const fadedProbe = await cdp.eval(`(() => {
      const head = ${rowHeadExpr(probeSlug)};
      head.scrollIntoView({ block: 'center', inline: 'nearest' });
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          const r = head.getBoundingClientRect();
          resolve({ x: Math.round(r.left + Math.min(r.width / 2, 80)), y: Math.round(r.top + r.height / 2) });
        });
      });
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fadedProbe.x, y: fadedProbe.y, button: 'none' });
    await waitForCondition(
      cdp,
      settledOpacityExpr(probeSlug, 1),
      1500,
      'hovered faded row restored'
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none' });
    await waitForCondition(
      cdp,
      settledOpacityExpr(probeSlug, 0.6),
      1500,
      'faded row re-faded after the pointer left'
    );

    // Focusing a faded row restores it too (keyboard path).
    await cdp.eval(`${rowHeadExpr(probeSlug)}.querySelector('button[aria-expanded]').focus()`);
    await waitForCondition(
      cdp,
      settledOpacityExpr(probeSlug, 1),
      1500,
      'focused faded row restored'
    );
    await cdp.eval(`document.activeElement instanceof HTMLElement && document.activeElement.blur()`);
    await waitForCondition(
      cdp,
      settledOpacityExpr(probeSlug, 0.6),
      1500,
      'faded row re-faded after focus left'
    );

    // A row with an open file menu is exempt: opacity would also fade the floating menu.
    const menuSlug = await cdp.eval(`(() => {
      const row = [...document.querySelectorAll('[data-patch-item][data-expanded="false"]')].find((el) => el.querySelector('button[aria-haspopup="menu"]'));
      return row ? row.getAttribute('data-patch-item') : null;
    })()`);
    assert.ok(menuSlug, 'Need a multi-file row to verify the dim exemption');
    await cdp.eval(`${rowHeadExpr(menuSlug)}.querySelector('button[aria-haspopup="menu"]').click()`);
    await waitForCondition(
      cdp,
      `Boolean(${rowHeadExpr(menuSlug)}.querySelector('[role="menu"]'))`,
      2000,
      'menu opened on a faded row'
    );
    await waitForCondition(
      cdp,
      settledOpacityExpr(menuSlug, 1),
      1500,
      'menu row returned to full strength'
    );
    const menuRowState = await cdp.eval(`(() => {
      const head = ${rowHeadExpr(menuSlug)};
      const article = head.closest('[data-patch-item]');
      const menu = head.querySelector('[role="menu"]');
      const item = menu.querySelector('[role="menuitem"]');
      menu.scrollIntoView({ block: 'center', inline: 'nearest' });
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          const rect = item.getBoundingClientRect();
          const hit = document.elementFromPoint(
            Math.round(rect.left + rect.width / 2),
            Math.round(rect.top + rect.height / 2)
          );
          resolve({
            dimmed: head.getAttribute('data-dimmed'),
            opacity: parseFloat(getComputedStyle(head).opacity),
            menuTransition: getComputedStyle(head).transitionDuration,
            zIndex: getComputedStyle(article).zIndex,
            hitInside: Boolean(hit && (item.contains(hit) || hit === item)),
            fadedSiblings: [...document.querySelectorAll('[data-patch-item][data-expanded="false"] [data-patch-row]')]
              .filter((node) => node !== head)
              .map((node) => ({
                dimmed: node.getAttribute('data-dimmed'),
                opacity: parseFloat(getComputedStyle(node).opacity),
              })),
          });
        });
      });
    })()`);
    assert.equal(menuRowState.dimmed, 'false', 'A row with an open menu must not be dimmed');
    assert.ok(Math.abs(menuRowState.opacity - 1) < 0.01, `Menu row must stay opaque, got ${menuRowState.opacity}`);
    assert.equal(
      menuRowState.zIndex,
      '30',
      `A row with an open menu must keep its stacking position, got z-index ${menuRowState.zIndex}`
    );
    assert.ok(
      menuRowState.menuTransition === '0s' || menuRowState.menuTransition === '0ms',
      `An open menu must snap its row to full opacity, got transition ${menuRowState.menuTransition}`
    );
    assert.equal(menuRowState.hitInside, true, 'Menu items must stay hit-testable while other rows are faded');
    assert.ok(
      menuRowState.fadedSiblings.length > 0 &&
        menuRowState.fadedSiblings.every(
          (sibling) => sibling.dimmed === 'true' && Math.abs(sibling.opacity - 0.6) < 0.01
        ),
      'Sibling rows must stay faded while the menu is open'
    );
    await cdp.eval(`${rowHeadExpr(menuSlug)}.querySelector('button[aria-haspopup="menu"]').click()`);
    await waitForCondition(
      cdp,
      `!${rowHeadExpr(menuSlug)}.querySelector('[role="menu"]')`,
      2000,
      'menu closed after the dim exemption check'
    );
    await waitForCondition(
      cdp,
      settledOpacityExpr(menuSlug, 0.6),
      2000,
      'menu row faded again after the menu closed'
    );

    // Print and forced-colors stay legible: the dim is a screen focus cue only.
    await cdp.send('Emulation.setEmulatedMedia', { media: 'print', features: [] });
    await waitForCondition(cdp, settledOpacityExpr(probeSlug, 1), 1500, 'print output keeps rows opaque');
    const printBandDisplay = await cdp.eval(
      `[...document.querySelectorAll('[data-deco-strip]')].map((el) => getComputedStyle(el).display)`
    );
    assert.deepEqual(printBandDisplay, ['none', 'none'], 'Brand bands must be hidden in print');
    await cdp.send('Emulation.setEmulatedMedia', {
      media: 'screen',
      features: [{ name: 'forced-colors', value: 'active' }],
    });
    await waitForCondition(cdp, settledOpacityExpr(probeSlug, 1), 1500, 'forced-colors keeps rows opaque');
    await cdp.send('Emulation.setEmulatedMedia', { media: 'screen', features: [] });
    await waitForCondition(cdp, settledOpacityExpr(probeSlug, 0.6), 1500, 'dim returns after media overrides clear');

    // Dimming is presentation-only: faded rows keep their size, and collapsing the
    // active row returns every row to full strength.
    await cdp.eval(`document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"]').getAttribute('data-expanded') === 'false'`,
      3000,
      'enshrouded collapsed for the dim restore check'
    );
    await waitForCondition(
      cdp,
      `(() => {
        const heads = [...document.querySelectorAll('[data-patch-row]')];
        return heads.every((head) => Math.abs(parseFloat(getComputedStyle(head).opacity) - 1) < 0.01);
      })()`,
      1500,
      'all rows restored to full strength after collapse'
    );
    const restoredHeights = await cdp.eval(`(() => {
      const rows = [...document.querySelectorAll('[data-patch-item]')];
      return rows.map((row) => ({
        slug: row.getAttribute('data-patch-item'),
        dimmed: row.querySelector('[data-patch-row]').getAttribute('data-dimmed'),
        height: row.getBoundingClientRect().height,
      }));
    })()`);
    assert.ok(restoredHeights.every((row) => row.dimmed === 'false'), 'No row may stay dimmed after collapse');
    const fadedHeights = new Map(fadedRows.map((row) => [row.slug, row.height]));
    for (const row of restoredHeights) {
      const previous = fadedHeights.get(row.slug);
      if (previous === undefined) continue;
      assert.ok(
        Math.abs(row.height - previous) < 0.5,
        `Dimming shifted ${row.slug} height: ${previous} -> ${row.height}`
      );
    }

    await cdp.eval(`document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"]').getAttribute('data-expanded') === 'true'`,
      3000,
      'enshrouded re-expanded after the dim restore check'
    );

    // Tab bar is horizontally centered within its panel column
    const tabCenter = await cdp.eval(`(() => {
      const tabs = document.querySelector('[data-patch-panel="${patchPanelId(PRIMARY_PATCH.game, PRIMARY_PATCH.slug)}"] [data-patch-tabs]');
      const host = tabs.parentElement;
      const cs = getComputedStyle(host);
      const t = tabs.getBoundingClientRect();
      const h = host.getBoundingClientRect();
      const contentLeft = h.left + parseFloat(cs.paddingLeft);
      const contentRight = h.right - parseFloat(cs.paddingRight);
      return {
        tabCount: tabs.children.length,
        leftGap: t.left - contentLeft,
        rightGap: contentRight - t.right,
        tabWidth: t.width
      };
    })()`);

    assert.ok(tabCenter.tabCount > 1, 'Expected more than one tab');
    assert.ok(
      tabCenter.tabWidth < 300,
      `Tab bar should hug its content, got width ${tabCenter.tabWidth}`
    );
    assert.ok(
      Math.abs(tabCenter.leftGap - tabCenter.rightGap) < 1,
      `Tab bar not centered: left ${tabCenter.leftGap} vs right ${tabCenter.rightGap}`
    );
    console.log(
      `  Tabs centered: width ${tabCenter.tabWidth.toFixed(1)}px, gaps ${tabCenter.leftGap.toFixed(1)}/${tabCenter.rightGap.toFixed(1)}px`
    );

    // Hovering or focusing a collapsed row must not prefetch its body.
    const idleRow = await cdp.eval(`(() => new Promise((resolve) => {
      const btn = document.querySelector('[data-patch-item="${IDLE_PATCH.key}"] button[aria-expanded]');
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      requestAnimationFrame(() => {
        const r = btn.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const hit = document.elementFromPoint(x, y);
        resolve({
          x,
          y,
          hitsToggle: Boolean(hit && hit.closest('button[aria-expanded]') === btn),
          focused: (btn.focus(), document.activeElement === btn),
        });
      });
    }))()`);
    assert.equal(idleRow.hitsToggle, true, 'Hover probe point must land on a collapsed row toggle');
    assert.equal(idleRow.focused, true, 'Focus probe must move focus to a collapsed row toggle');
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: idleRow.x,
      y: idleRow.y,
      button: 'none',
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
      detailRequestStarts.has(`${IDLE_PATCH.key}.json`),
      false,
      'Collapsed rows must not start a detail request on hover or focus'
    );
    assert.equal(
      detailRequests.has(`${IDLE_PATCH.key}.json`),
      false,
      'Collapsed rows must not receive detail on hover or focus'
    );

    // Bidirectional open & close rAF height sampling (normal motion)
    const openCloseSamples = await cdp.eval(`(async () => {
      const targetKey = ${JSON.stringify(CAROUSEL_PATCH.key)};
      const targetPanel = ${JSON.stringify(
        patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)
      )};
      const panelGrid = document.querySelector('[data-patch-panel="' + targetPanel + '"]');
      const toggleBtn = document.querySelector('[data-patch-item="' + targetKey + '"] button[aria-expanded]');

      function sampleDuring(actionFn) {
        return new Promise((resolve) => {
          const heights = [];
          const start = performance.now();
          actionFn();
          function step(now) {
            heights.push(Math.round(panelGrid.getBoundingClientRect().height * 10) / 10);
            if (now - start < 340) {
              requestAnimationFrame(step);
            } else {
              resolve(heights);
            }
          }
          requestAnimationFrame(step);
        });
      }

      const openHeights = await sampleDuring(() => toggleBtn.click());
      const maxOpen = Math.max(...openHeights);
      const openMid = [...new Set(openHeights.filter(h => h > 0 && h < maxOpen))];

      const closeHeights = await sampleDuring(() => toggleBtn.click());
      const maxClose = Math.max(...closeHeights);
      const closeMid = [...new Set(closeHeights.filter(h => h > 0 && h < maxClose))];

      return { openMidCount: openMid.length, closeMidCount: closeMid.length, finalClose: closeHeights[closeHeights.length - 1] };
    })()`);

    assert.ok(
      openCloseSamples.openMidCount >= 2,
      `Expected >=2 intermediate heights on open, got ${openCloseSamples.openMidCount}`
    );
    assert.ok(
      openCloseSamples.closeMidCount >= 2,
      `Expected >=2 intermediate heights on close, got ${openCloseSamples.closeMidCount}`
    );
    assert.equal(openCloseSamples.finalClose, 0);

    // Reduced motion check (an open row proves the dimmed state also drops the transition)
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await cdp.eval(`document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"]').getAttribute('data-expanded') === 'true'`,
      3000,
      'enshrouded expanded for the reduced-motion dim check'
    );
    const reducedMotionResult = await cdp.eval(`(() => {
      const targetPanel = ${JSON.stringify(
        patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)
      )};
      const panelGrid = document.querySelector('[data-patch-panel="' + targetPanel + '"]');
      const dimHead = document.querySelector('[data-patch-row][data-dimmed="true"]');
      const activeHead = document.querySelector('[data-patch-item][data-expanded="true"] [data-patch-row]');
      const carouselTrack = document.querySelector('[data-patch-panel="' + targetPanel + '"] [data-carousel-track]');
      return {
        transitionDuration: getComputedStyle(panelGrid).transitionDuration,
        dimRowTransitionDuration: getComputedStyle(dimHead).transitionDuration,
        activeRowTransitionDuration: getComputedStyle(activeHead).transitionDuration,
        carouselTransitionDuration: carouselTrack
          ? getComputedStyle(carouselTrack).transitionDuration
          : 'missing',
      };
    })()`);
    assert.ok(
      reducedMotionResult.transitionDuration === '0s' ||
        reducedMotionResult.transitionDuration === '0ms',
      `Expected 0s transition under reduced motion, got ${reducedMotionResult.transitionDuration}`
    );
    assert.ok(
      reducedMotionResult.dimRowTransitionDuration === '0s' ||
        reducedMotionResult.dimRowTransitionDuration === '0ms',
      `Expected 0s dim transition under reduced motion, got ${reducedMotionResult.dimRowTransitionDuration}`
    );
    assert.ok(
      reducedMotionResult.activeRowTransitionDuration === '0s' ||
        reducedMotionResult.activeRowTransitionDuration === '0ms',
      `Expected 0s row transition under reduced motion, got ${reducedMotionResult.activeRowTransitionDuration}`
    );
    assert.ok(
      reducedMotionResult.carouselTransitionDuration === '0s' ||
        reducedMotionResult.carouselTransitionDuration === '0ms',
      `Expected 0s carousel spring-back under reduced motion, got ${reducedMotionResult.carouselTransitionDuration}`
    );
    await cdp.eval(`document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${PRIMARY_PATCH.key}"]').getAttribute('data-expanded') === 'false'`,
      3000,
      'enshrouded collapsed after the reduced-motion dim check'
    );
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    // Pointer: dropdown hit-test + outside click
    const dropdownButton = await cdp.eval(`(() => {
      const btn = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-haspopup="menu"]');
      if (!btn) return { missing: true };
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      const btnRect = btn.getBoundingClientRect();
      return {
        missing: false,
        inViewport: btnRect.top >= 0 && btnRect.bottom <= window.innerHeight && btnRect.left >= 0 && btnRect.right <= window.innerWidth,
      };
    })()`);
    assert.equal(dropdownButton.missing, false, 'File menu button missing');
    assert.equal(dropdownButton.inViewport, true, 'Desktop dropdown button not in viewport');
    await cdp.eval(`document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-haspopup="menu"]').click()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]'))`,
      2000,
      'desktop file menu opened'
    );
    const dropdownHit = await cdp.eval(`(() => {
      const menu = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]');
      const item = menu.querySelector('[role="menuitem"]');
      const rect = item.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const hitEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const outsideX = menuRect.left > 20 ? 10 : Math.min(window.innerWidth - 10, Math.round(menuRect.right + 20));
      const outsideY = menuRect.top > 20 ? 10 : Math.min(window.innerHeight - 10, Math.round(menuRect.bottom + 20));
      return {
        hitInside: Boolean(hitEl && (item.contains(hitEl) || hitEl === item)),
        menuItemCount: menu.querySelectorAll('[role="menuitem"]').length,
        outsideX,
        outsideY,
      };
    })()`);
    assert.equal(dropdownHit.hitInside, true, 'Dropdown menuitem failed elementFromPoint hit-test');
    assert.equal(
      dropdownHit.menuItemCount,
      MENU_PATCH.files.length,
      'File menu must list every declared download'
    );

    // Outside pointerdown closes dropdown
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dropdownHit.outsideX, y: dropdownHit.outsideY, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dropdownHit.outsideX, y: dropdownHit.outsideY, button: 'left', clickCount: 1 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]')`,
      2000,
      'dropdown closed on outside click'
    );

    // Keyboard: Tab -> :focus-visible, Enter, Escape, focus loss
    await cdp.eval(`document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-expanded]').focus()`);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const focusVisibleOk = await cdp.eval(`document.activeElement && document.activeElement.matches(':focus-visible')`);
    assert.equal(focusVisibleOk, true, 'Expected :focus-visible on tabbed button');

    // Open dropdown with Enter, close with Escape
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]'))`,
      2000,
      'dropdown opened via keyboard Enter'
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]')`,
      2000,
      'dropdown closed via Escape'
    );

    // Focus loss closes dropdown
    await cdp.eval(`document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-haspopup="menu"]').click()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]'))`,
      2000,
      'dropdown reopened for focus-loss check'
    );
    await cdp.eval(`document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-expanded]').focus()`);
    await waitForCondition(
      cdp,
      `!document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]')`,
      2000,
      'dropdown closed on focus loss'
    );

    // Lightbox open & Escape close
    await cdp.eval(`document.querySelector('[data-patch-item="${CAROUSEL_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${CAROUSEL_PATCH.key}"]').getAttribute('data-expanded') === 'true'`,
      2000,
      'font-changer expanded for lightbox check'
    );
    await cdp.eval(`document.querySelector('[data-patch-item="${CAROUSEL_PATCH.key}"] button[aria-label*="확대 보기"]').click()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))`,
      2000,
      'lightbox opened'
    );
    const carouselLightboxCaptions = await cdp.eval(
      `document.querySelector('[role="dialog"][aria-modal="true"]').querySelectorAll('p').length`
    );
    assert.equal(
      carouselLightboxCaptions,
      0,
      'Carousel images have no before/after caption, so the lightbox must not render one'
    );

    const readCarouselLightbox = () =>
      cdp.eval(`(() => {
        const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
        return {
          open: Boolean(dialog),
          src: dialog?.querySelector('img')?.getAttribute('src') ?? '',
          imageCount: dialog?.querySelectorAll('img').length ?? 0,
          prev: Boolean(dialog?.querySelector('button[aria-label="이전 이미지"]')),
          next: Boolean(dialog?.querySelector('button[aria-label="다음 이미지"]')),
          counter: dialog?.querySelector('[data-lightbox-counter]')?.textContent?.trim() ?? '',
          captionCount: dialog?.querySelectorAll('p').length ?? 0,
          describedBy: dialog?.getAttribute('aria-describedby') ?? '',
        };
      })()`);

    const carouselNav = await readCarouselLightbox();
    assert.equal(
      carouselNav.src,
      CAROUSEL_PATCH.images[0],
      'Carousel lightbox must open at the clicked image'
    );
    assert.equal(carouselNav.imageCount, 1, 'Lightbox must render exactly one image');
    assert.equal(carouselNav.prev, true, 'Multi-image lightbox must offer previous navigation');
    assert.equal(carouselNav.next, true, 'Multi-image lightbox must offer next navigation');
    assert.equal(
      carouselNav.counter,
      `1 / ${CAROUSEL_PATCH.images.length}`,
      'Lightbox counter must show the current position'
    );

    await cdp.eval(`document.querySelector('[role="dialog"][aria-modal="true"] button[aria-label="다음 이미지"]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') === ${JSON.stringify(CAROUSEL_PATCH.images[1])}`,
      2000,
      'next carousel image shown'
    );
    const carouselNext = await readCarouselLightbox();
    assert.equal(carouselNext.open, true, 'Clicking next must keep the lightbox open');
    assert.equal(
      carouselNext.counter,
      `2 / ${CAROUSEL_PATCH.images.length}`,
      'Counter must follow next navigation'
    );
    assert.equal(carouselNext.captionCount, 0, 'Carousel images must stay captionless');
    assert.equal(
      carouselNext.describedBy,
      '',
      'A captionless image must not keep aria-describedby'
    );

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await waitForCondition(
      cdp,
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') === ${JSON.stringify(CAROUSEL_PATCH.images[2])}`,
      2000,
      'ArrowRight advances the lightbox'
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await waitForCondition(
      cdp,
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') === ${JSON.stringify(CAROUSEL_PATCH.images[0])}`,
      2000,
      'ArrowRight wraps to the first image'
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await waitForCondition(
      cdp,
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') === ${JSON.stringify(CAROUSEL_PATCH.images[CAROUSEL_PATCH.images.length - 1])}`,
      2000,
      'ArrowLeft wraps to the last image'
    );

    // Modified arrow keys belong to the browser (Ctrl+Arrow), not the lightbox.
    const beforeModifier = await readCarouselLightbox();
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 2 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 2 });
    const afterModifier = await readCarouselLightbox();
    assert.equal(
      afterModifier.src,
      beforeModifier.src,
      'Ctrl+Arrow must not navigate the lightbox'
    );

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
      2000,
      'lightbox closed via Escape'
    );

    // Opening a non-first thumbnail must start at that image, not at index 0.
    await cdp.eval(`document.querySelectorAll('[data-patch-item="${CAROUSEL_PATCH.key}"] button[aria-label*="스크린샷"]')[1].click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') === ${JSON.stringify(CAROUSEL_PATCH.images[1])}`,
      2000,
      'second carousel thumbnail opens at its own index'
    );
    const secondThumbNav = await readCarouselLightbox();
    assert.equal(
      secondThumbNav.counter,
      `2 / ${CAROUSEL_PATCH.images.length}`,
      'Counter must reflect the clicked thumbnail index'
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
      2000,
      'lightbox closed after the index check'
    );

    // Desktop-only carousel elasticity, measured at 375px so the strip overflows:
    // drag past each edge, assert the resisted offset and spring-back. The patch is
    // still expanded here, so this adds no extra detail fetch.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 2, mobile: true });
    // Let the 375px relayout settle before measuring.
    await new Promise((r) => setTimeout(r, 250));
    await waitForCondition(
      cdp,
      `(() => {
        const imgs = [...document.querySelectorAll('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel] img')];
        return imgs.length === ${CAROUSEL_PATCH.images.length} && imgs.every((img) => img.complete && img.naturalWidth > 0);
      })()`,
      8000,
      'carousel images loaded for the drag check'
    );
    const carouselGeometry = await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
      const track = scroller?.querySelector('[data-carousel-track]');
      if (!scroller || !track) return { missing: true };
      scroller.scrollLeft = 0;
      scroller.scrollIntoView({ block: 'center', inline: 'nearest' });
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          const r = scroller.getBoundingClientRect();
          resolve({
            missing: false,
            x: Math.round(r.left + 24),
            y: Math.round(r.top + Math.min(48, r.height / 2)),
            max: scroller.scrollWidth - scroller.clientWidth,
            height: r.height,
            contentWidth: scroller.scrollWidth,
            clientWidth: scroller.clientWidth,
            scrollLeft: scroller.scrollLeft,
          });
        });
      });
    })()`);
    assert.equal(carouselGeometry.missing, false, 'Carousel scroller and track must render');
    assert.ok(
      carouselGeometry.max > 0,
      `Carousel must overflow at 375px to test the edges, got max ${carouselGeometry.max}`
    );
    assert.equal(carouselGeometry.scrollLeft, 0, 'Carousel must start at the first edge');

    const readTrackTransform = () =>
      cdp.eval(`(() => {
        const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
        const track = scroller.querySelector('[data-carousel-track]');
        const matrix = getComputedStyle(track).transform;
        return {
          offset: matrix === 'none' ? 0 : new DOMMatrix(matrix).m41,
          scrollLeft: scroller.scrollLeft,
          max: scroller.scrollWidth - scroller.clientWidth,
          height: scroller.getBoundingClientRect().height,
          contentWidth: scroller.scrollWidth,
          clientWidth: scroller.clientWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          transitionDuration: getComputedStyle(track).transitionDuration,
          dragging: track.dataset.dragging ?? '',
          flinging: scroller.dataset.flinging ?? '',
          open: Boolean(document.querySelector('[role="dialog"][aria-modal="true"]')),
        };
      })()`);

    const readCarouselScrollLeft = () =>
      cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]').scrollLeft`);
    const awaitScrollIdle = async (timeout = 6000) => {
      const start = Date.now();
      let last = await readCarouselScrollLeft();
      while (Date.now() - start < timeout) {
        await new Promise((r) => setTimeout(r, 120));
        const next = await readCarouselScrollLeft();
        if (Math.abs(next - last) < 0.5) return next;
        last = next;
      }
      throw new Error('Timed out waiting for the carousel glide to settle');
    };

    const expectResist = (dx) => Math.min(80, Math.sqrt(dx) * 4);
    const springBackExpr = `(() => {
      const track = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel-track]');
      const matrix = getComputedStyle(track).transform;
      return matrix === 'none' || Math.abs(new DOMMatrix(matrix).m41) < 0.01;
    })()`;
    const hitPointExpr = (scrollLeft = null) => `(() => {
      const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
      ${scrollLeft === null ? '' : `scroller.scrollLeft = ${scrollLeft};`}
      scroller.scrollIntoView({ block: 'center', inline: 'nearest' });
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          const r = scroller.getBoundingClientRect();
          const x = Math.round(r.left + 24);
          const y = Math.round(r.top + Math.min(48, r.height / 2));
          const btn = document.elementFromPoint(x, y)?.closest('button[aria-label*="확대 보기"]');
          resolve({ x, y, src: btn?.querySelector('img')?.getAttribute('src') ?? '' });
        });
      });
    })()`;

    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    // Below the 4px threshold nothing may move.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + 3, y: carouselGeometry.y, button: 'left', buttons: 1 });
    const belowThreshold = await readTrackTransform();
    assert.equal(belowThreshold.offset, 0, 'A sub-threshold move must not stretch the track');
    assert.equal(belowThreshold.scrollLeft, 0, 'A sub-threshold move must not scroll');

    // The resistance curve is damped, not linear: sample three points.
    const resistanceSamples = [];
    for (const dx of [20, 60, 120]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      resistanceSamples.push((await readTrackTransform()).offset);
    }
    [20, 60, 120].forEach((dx, i) => {
      assert.ok(
        Math.abs(resistanceSamples[i] - expectResist(dx)) <= 1.5,
        `First-edge resistance at ${dx}px: ${resistanceSamples[i]} vs ${expectResist(dx)}`
      );
    });
    const firstEdge = await readTrackTransform();
    assert.equal(firstEdge.scrollLeft, 0, 'First edge must not scroll past the start');
    assert.equal(firstEdge.dragging, 'true', 'Track must disable its transition while dragging');
    assert.ok(
      Math.abs(firstEdge.height - carouselGeometry.height) < 0.5,
      `Drag must not change the carousel height: ${carouselGeometry.height} -> ${firstEdge.height}`
    );
    assert.equal(
      firstEdge.clientWidth,
      carouselGeometry.clientWidth,
      'Drag must not change the visible carousel width'
    );
    assert.ok(
      firstEdge.docScrollWidth <= firstEdge.innerWidth,
      `Drag must not create horizontal page overflow: ${firstEdge.docScrollWidth} > ${firstEdge.innerWidth}`
    );

    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x + 120, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await waitForCondition(cdp, springBackExpr, 2000, 'first edge springs back to rest');
    const firstSettled = await readTrackTransform();
    assert.ok(Math.abs(firstSettled.offset) <= 1, `First edge must spring back to rest, got ${firstSettled.offset}`);
    assert.equal(firstSettled.dragging, 'false', 'Track must re-enable its transition after release');
    assert.equal(firstSettled.scrollLeft, 0, 'First edge must stay at the start');
    assert.equal(firstSettled.open, false, 'Dragging must not open the lightbox');
    assert.equal(
      firstSettled.transitionDuration,
      '0.32s',
      `Normal motion must animate the spring-back, got ${firstSettled.transitionDuration}`
    );
    assert.equal(firstSettled.flinging, 'false', 'An edge release must not launch a glide');

    // In-range drag: 1:1 scroll from the cumulative pointer delta, no transform.
    const inRangeDelta = Math.min(60, Math.max(1, Math.floor(carouselGeometry.max / 2)));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x - inRangeDelta, y: carouselGeometry.y, button: 'left', buttons: 1 });
    const inRange = await readTrackTransform();
    assert.ok(
      Math.abs(inRange.scrollLeft - inRangeDelta) <= 1,
      `In-range drag must scroll by the pointer delta, got ${inRange.scrollLeft} vs ${inRangeDelta}`
    );
    assert.equal(inRange.offset, 0, 'In-range drag must not stretch the track');
    assert.equal(inRange.dragging, 'true', 'In-range drag must still own the gesture');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - inRangeDelta, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await waitForCondition(cdp, springBackExpr, 2000, 'in-range drag releases at rest');
    assert.equal(
      (await readTrackTransform()).flinging,
      'false',
      'A single slow move must not launch a glide'
    );

    // A fast flick must glide after release, then settle without leaving the
    // range. Tight spacing keeps the launch velocity high enough that a removed
    // travel cap would visibly overshoot, so the cap assertion can fail.
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: 0, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-40, -80, -120]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 10));
    }
    const flickReleaseLeft = await readCarouselScrollLeft();
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 120, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    assert.equal(
      (await readTrackTransform()).flinging,
      'true',
      'A flick must start the glide'
    );
    await new Promise((r) => setTimeout(r, 150));
    const flickGlided = await readTrackTransform();
    assert.ok(
      flickGlided.scrollLeft > flickReleaseLeft + 20,
      `A flick must glide after release: ${flickReleaseLeft} -> ${flickGlided.scrollLeft}`
    );
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]').dataset.flinging !== 'true'`,
      4000,
      'the glide reaches its terminal state'
    );
    const flickEnd = await awaitScrollIdle();
    await new Promise((r) => setTimeout(r, 150));
    const flickRest = await readCarouselScrollLeft();
    assert.ok(
      Math.abs(flickRest - flickEnd) <= 0.5,
      `The glide must reach a final rest: ${flickEnd} -> ${flickRest}`
    );
    assert.ok(
      flickEnd <= carouselGeometry.max + 1,
      `The glide must land inside the range: ${flickEnd} vs ${carouselGeometry.max}`
    );
    const glideCap = Math.min(
      carouselGeometry.max,
      Math.round(carouselGeometry.clientWidth * 0.9)
    );
    assert.ok(
      flickEnd - flickReleaseLeft <= glideCap + 2,
      `The glide must respect the travel cap: travel ${flickEnd - flickReleaseLeft} vs cap ${glideCap}`
    );

    // A fast drag that decelerates linearly to a stop must not glide from the
    // earlier speed. (The plain flick above is the positive control.)
    const decelStartLeft = 120;
    const decelOffsets = [-20, -38, -56, -72, -88, -102, -114, -124, -132, -138, -142, -144];
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: ${decelStartLeft}, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of decelOffsets) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 20));
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 144, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 250));
    const decelEnd = await readTrackTransform();
    assert.equal(
      decelEnd.flinging,
      'false',
      'A decelerating finish must not glide from the earlier speed'
    );
    assert.ok(
      Math.abs(decelEnd.scrollLeft - (decelStartLeft + 144)) <= 1,
      `A decelerating finish must stop at the release position, got ${decelEnd.scrollLeft}`
    );

    // Wheel input must stop an in-flight glide instead of fighting it.
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: 0, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-30, -60, -90, -120]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 25));
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 120, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await readTrackTransform()).flinging, 'true', 'The wheel test needs a live glide');
    const wheelBefore = await readCarouselScrollLeft();
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: carouselGeometry.x,
      y: carouselGeometry.y,
      deltaX: 40,
      deltaY: 0,
    });
    await new Promise((r) => setTimeout(r, 250));
    const wheelState = await readTrackTransform();
    assert.equal(wheelState.flinging, 'false', 'A wheel must stop the glide');
    assert.ok(
      wheelState.scrollLeft >= wheelBefore + 15,
      `The wheel must still scroll natively: ${wheelBefore} -> ${wheelState.scrollLeft}`
    );
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(
      Math.abs((await readCarouselScrollLeft()) - wheelState.scrollLeft) <= 1,
      'A wheel must stop the glide without restarting it'
    );

    // Aborting an in-flight glide with a new press must stop it at once.
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: 0, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-30, -60, -90, -120]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 25));
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 120, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 80));
    const abortPoint = await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
      const r = scroller.getBoundingClientRect();
      return { x: Math.round(r.left + 24), y: Math.round(r.bottom - 4) };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: abortPoint.x, y: abortPoint.y, button: 'left', clickCount: 1 });
    const abortStart = await readCarouselScrollLeft();
    await new Promise((r) => setTimeout(r, 250));
    const abortSettled = await readCarouselScrollLeft();
    assert.ok(
      Math.abs(abortSettled - abortStart) <= 1,
      `A new press must stop the glide: ${abortStart} -> ${abortSettled}`
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: abortPoint.x, y: abortPoint.y, button: 'left', clickCount: 1 });
    assert.equal(
      (await readTrackTransform()).flinging,
      'false',
      'The aborting press must clear the glide state'
    );

    // Pausing before release must suppress the glide entirely.
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: 120, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-20, -40, -60]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 160));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 60, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      (await readTrackTransform()).flinging,
      'false',
      'A pause before release must suppress the glide'
    );

    // A cancel (window blur) during an in-range fast drag must not glide.
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: 120, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-20, -40, -60]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 20));
    }
    await cdp.eval(`window.dispatchEvent(new Event('blur'))`);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      (await readTrackTransform()).flinging,
      'false',
      'A cancelled drag must not glide'
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 60, y: carouselGeometry.y, button: 'left', clickCount: 1 });

    // Reduced motion must stop at the release position instead of gliding.
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]')
      .scrollTo({ left: 0, behavior: 'instant' })`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-30, -60, -90, -120]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
      await new Promise((r) => setTimeout(r, 25));
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x - 120, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    const reducedRelease = await readTrackTransform();
    await new Promise((r) => setTimeout(r, 300));
    const reducedSettled = await readTrackTransform();
    assert.ok(
      Math.abs(reducedSettled.scrollLeft - reducedRelease.scrollLeft) <= 1,
      `Reduced motion must not glide: ${reducedRelease.scrollLeft} -> ${reducedSettled.scrollLeft}`
    );
    assert.equal(
      reducedSettled.flinging,
      'false',
      'Reduced motion must not start a glide'
    );
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    // Recovery paths: losing the button or the window mid-drag must settle the track.
    await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
      scroller.scrollLeft = 0;
    })()`);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + 40, y: carouselGeometry.y, button: 'left', buttons: 1 });
    // CDP mouseMoved cannot report buttons=0 while a button is held, so drive the
    // same PointerEvent the window listener would receive when the button is lost.
    await cdp.eval(`window.dispatchEvent(new PointerEvent('pointermove', {
      pointerId: 1,
      clientX: ${carouselGeometry.x + 80},
      clientY: ${carouselGeometry.y},
      buttons: 0,
      bubbles: true,
    }))`);
    await waitForCondition(cdp, springBackExpr, 2000, 'a buttonless move settles the track');
    const buttonless = await readTrackTransform();
    assert.equal(buttonless.dragging, 'false', 'A buttonless move must end the gesture');
    assert.equal(buttonless.scrollLeft, 0, 'A buttonless move must not leave the track scrolled');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x + 80, y: carouselGeometry.y, button: 'left', clickCount: 1 });

    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + 60, y: carouselGeometry.y, button: 'left', buttons: 1 });
    assert.equal((await readTrackTransform()).dragging, 'true', 'Blur recovery test needs an armed drag');
    await cdp.eval(`window.dispatchEvent(new Event('blur'))`);
    await waitForCondition(cdp, springBackExpr, 2000, 'window blur settles the track');
    const blurred = await readTrackTransform();
    assert.equal(blurred.dragging, 'false', 'Window blur must end the gesture');
    assert.equal(blurred.scrollLeft, 0, 'Window blur must not leave the track scrolled');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x + 60, y: carouselGeometry.y, button: 'left', clickCount: 1 });

    await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
      scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
    })()`);
    await new Promise((r) => setTimeout(r, 60));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: carouselGeometry.x + 120, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    for (const dx of [-20, -60, -120]) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: carouselGeometry.x + 120 + dx, y: carouselGeometry.y, button: 'left', buttons: 1 });
    }
    const lastEdge = await readTrackTransform();
    assert.ok(
      Math.abs(lastEdge.offset - -expectResist(120)) <= 1.5,
      `Last-edge resistance mismatch: ${lastEdge.offset} vs ${-expectResist(120)}`
    );
    assert.ok(
      Math.abs(lastEdge.scrollLeft - carouselGeometry.max) <= 1,
      `Last edge must pin the pre-drag end: ${lastEdge.scrollLeft} vs ${carouselGeometry.max}`
    );
    assert.equal(lastEdge.dragging, 'true', 'Track must disable its transition while dragging at the last edge');
    assert.ok(
      Math.abs(lastEdge.height - carouselGeometry.height) < 0.5,
      `Last-edge drag must not change the carousel height`
    );
    assert.equal(
      lastEdge.clientWidth,
      carouselGeometry.clientWidth,
      'Last-edge drag must not change the visible carousel width'
    );

    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: carouselGeometry.x, y: carouselGeometry.y, button: 'left', clickCount: 1 });
    await waitForCondition(cdp, springBackExpr, 2000, 'last edge springs back to rest');
    const lastSettled = await readTrackTransform();
    assert.ok(Math.abs(lastSettled.offset) <= 1, `Last edge must spring back to rest, got ${lastSettled.offset}`);
    assert.ok(
      Math.abs(lastSettled.scrollLeft - lastSettled.max) <= 1,
      `Last edge must stay at the end after release: ${lastSettled.scrollLeft} vs ${lastSettled.max}`
    );
    assert.equal(lastSettled.open, false, 'Dragging at the last edge must not open the lightbox');
    assert.equal(lastSettled.flinging, 'false', 'A last-edge release must not launch a glide');

    // Touch must stay native: a tap right after a mouse drag still opens the lightbox.
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const touchTarget = await cdp.eval(hitPointExpr());
    assert.ok(touchTarget.src, 'A carousel image must sit under the touch point');
    await cdp.eval(`(() => {
      const scroller = document.querySelector('[data-patch-panel="${patchPanelId(CAROUSEL_PATCH.game, CAROUSEL_PATCH.slug)}"] [data-carousel]');
      window.__carouselPointerTypes = [];
      window.__carouselClickDetail = null;
      scroller.addEventListener('pointerdown', (e) => window.__carouselPointerTypes.push(e.pointerType), { once: true, capture: true });
      document.addEventListener('click', (e) => { window.__carouselClickDetail = e.detail; }, { once: true, capture: true });
    })()`);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touchTarget.x, y: touchTarget.y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))`,
      2000,
      'touch tap opens the carousel lightbox after a mouse drag'
    );
    const touchOpenedSrc = await cdp.eval(
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') ?? ''`
    );
    assert.equal(touchOpenedSrc, touchTarget.src, 'Touch tap must open the image under the pointer');
    const touchTrace = await cdp.eval(
      `({ types: window.__carouselPointerTypes, detail: window.__carouselClickDetail })`
    );
    assert.deepEqual(
      touchTrace.types,
      ['touch'],
      `The post-drag tap must exercise the touch pointer branch, got ${JSON.stringify(touchTrace.types)}`
    );
    assert.ok(
      touchTrace.detail !== 0,
      'A tap click must carry a non-zero detail, otherwise the drag guard is untested'
    );
    assert.equal(
      (await readTrackTransform()).flinging,
      'false',
      'A touch tap must not launch a glide'
    );
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
      2000,
      'lightbox closed after the touch tap'
    );
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });

    // A clean mouse click after a drag still opens the image under the pointer.
    const cleanClick = await cdp.eval(hitPointExpr(0));
    assert.ok(cleanClick.src, 'A carousel image must sit under the drag origin');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cleanClick.x, y: cleanClick.y, button: 'left', clickCount: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cleanClick.x, y: cleanClick.y, button: 'left', clickCount: 1 });
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))`,
      2000,
      'clean click opens the carousel lightbox after a drag'
    );
    const openedSrc = await cdp.eval(
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') ?? ''`
    );
    assert.equal(openedSrc, cleanClick.src, 'Clean click must open the image under the pointer');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
      2000,
      'lightbox closed after the clean-click check'
    );

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

    // Deep link #installation & History pushState/popstate
    const deepLinkPatch = CONTENT.patches.find((patch) => patch.hasInstallation && patch.hasChangelog);
    if (!deepLinkPatch) {
      console.log('  SKIP: no patch declares both installation and changelog sections');
    } else {
      await cdp.send('Page.navigate', {
        url: `${baseUrl}${patchPostPath(deepLinkPatch)}#installation`,
      });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelector('[data-patch-item="${deepLinkPatch.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'deep link expanded the fixture patch'
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-panel="${patchPanelId(deepLinkPatch.game, deepLinkPatch.slug)}"] [data-patch-tabs]')?.getAttribute('data-active-tab') === 'installation'`,
        2000,
        'installation tab active after deep link'
      );

      const installSection = await cdp.eval(`(() => {
        const section = document.querySelector('[data-patch-panel="${patchPanelId(deepLinkPatch.game, deepLinkPatch.slug)}"] [data-tab-section="installation"]');
        return section ? section.textContent : '';
      })()`);
      assert.ok(
        installSection.trim().length > 0,
        'Expected #installation tab section to hold the installation steps'
      );

      // Hidden sections keep the content crawlable; only the active one may be visible.
      const activeTabState = await cdp.eval(`(() => {
        const panel = document.querySelector('[data-patch-panel="${patchPanelId(deepLinkPatch.game, deepLinkPatch.slug)}"]');
        const tabs = panel.querySelector('[data-patch-tabs]');
        const sections = [...panel.querySelectorAll('[data-tab-section]')];
        return {
          active: tabs?.getAttribute('data-active-tab'),
          count: sections.length,
          visible: sections
            .filter((el) => el.checkVisibility())
            .map((el) => el.getAttribute('data-tab-section')),
        };
      })()`);
      assert.equal(activeTabState.active, 'installation', 'Deep link must activate the installation tab');
      assert.equal(
        activeTabState.count,
        sectionCount(deepLinkPatch),
        'Deep-linked patch must render its declared detail sections'
      );
      assert.deepEqual(activeTabState.visible, ['installation'], 'Only the active tab section may be visible');

      await cdp.eval(`document.querySelector('[data-patch-item="${deepLinkPatch.key}"] button[aria-expanded]').click()`);
      await waitForCondition(
        cdp,
        `window.location.pathname === '/' && document.querySelector('[data-patch-item="${deepLinkPatch.key}"]').getAttribute('data-expanded') === 'false'`,
        3000,
        'header toggle returned to / and collapsed'
      );

      await cdp.eval(`window.history.back()`);
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${deepLinkPatch.key}"]').getAttribute('data-expanded') === 'true'`,
        3000,
        'history.back() re-expanded the fixture patch'
      );

      await cdp.eval(`window.history.forward()`);
      await waitForCondition(
        cdp,
        `window.location.pathname === '/' && document.querySelector('[data-patch-item="${deepLinkPatch.key}"]').getAttribute('data-expanded') === 'false'`,
        3000,
        'history.forward() returned to /'
      );
    }

    // The Walking Trade QoL Tweaks: expand, 4 inline before/after figures, lightbox, collapse
    await cdp.eval(`document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"]').getAttribute('data-expanded') === 'true'`,
      3000,
      `${FIGURE_FLOW_PATCH.key} expanded`
    );
    // Korean slug round-trip: expanding pushes the encoded path and its aria-controls id resolves.
    const koreanSlugState = await cdp.eval(`(() => {
      const btn = document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-expanded]');
      const controls = btn.getAttribute('aria-controls');
      return {
        path: decodeURIComponent(window.location.pathname).normalize('NFC'),
        hash: window.location.hash,
        controlsResolve: Boolean(controls && document.getElementById(controls)),
      };
    })()`);
    assert.equal(
      koreanSlugState.path,
      decodedPostAddress(FIGURE_FLOW_PATCH),
      `Expanding must push the encoded Korean slug, got "${koreanSlugState.path}"`
    );
    assert.equal(koreanSlugState.hash, '', 'Expanding without a tab must not add a URL hash');
    assert.equal(koreanSlugState.controlsResolve, true, 'aria-controls must resolve to the panel id');
    await cdp.eval(`(() => {
      const imgs = document.querySelectorAll('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] img');
      if (imgs.length > 0) imgs[imgs.length - 1].scrollIntoView({ block: 'center', inline: 'nearest' });
    })()`);
    await waitForCondition(
      cdp,
      `(() => {
        const imgs = [...document.querySelectorAll('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] img')];
        return imgs.length === ${FIGURE_FLOW_PATCH.figures.length} && imgs.every(img => img.complete && img.naturalWidth > 0);
      })()`,
      8000,
      'QoL Tweaks inline images loaded'
    );
    const qolFigures = await cdp.eval(`(() => {
      const panel = document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"]');
      const section = panel.querySelector('[data-tab-section="description"]');
      const listItems = [...section.querySelectorAll('ol > li')];
      const gridParas = [...section.querySelectorAll('p:has(> .patch-figure + .patch-figure)')];
      const figures = [...section.querySelectorAll('.patch-figure')];
      return {
        figureCount: figures.length,
        carousel: Boolean(panel.querySelector('.hide-scrollbar')),
        itemFigureCounts: listItems.map((li) => li.querySelectorAll('.patch-figure').length),
        firstParagraphMargins: listItems.map((li) => {
          const firstParagraph = li.querySelector(':scope > p');
          if (!firstParagraph) return null;
          const style = getComputedStyle(firstParagraph);
          return [style.marginTop, style.marginBottom];
        }),
        figureParagraphMargins: gridParas.map((para) => getComputedStyle(para).marginTop),
        panelWidth: panel.clientWidth,
        sectionWidth: section.clientWidth,
        imgMetrics: figures.map((figure) => {
          const img = figure.querySelector('img');
          if (!img) return null;
          return {
            marginTop: getComputedStyle(img).marginTop,
            marginBottom: getComputedStyle(img).marginBottom,
            alt: img.getAttribute('alt') || '',
            hasTitle: img.hasAttribute('title'),
          };
        }),
        grids: gridParas.map((para) => ({
          display: getComputedStyle(para).display,
          columns: getComputedStyle(para).gridTemplateColumns.split(' ').length,
          columnGap: getComputedStyle(para).columnGap,
          width: para.getBoundingClientRect().width,
          figureCount: para.querySelectorAll(':scope > .patch-figure').length,
          figureWidths: [...para.querySelectorAll(':scope > .patch-figure')].map(
            (figure) => figure.getBoundingClientRect().width
          ),
          items: [...para.querySelectorAll(':scope > .patch-figure')].map((figure) => ({
            src: figure.querySelector('img')?.getAttribute('src') ?? '',
            caption: figure.querySelector('.patch-figure-caption')?.textContent?.trim() ?? '',
          })),
        })),
      };
    })()`);
    const expectedFigureCount = FIGURE_FLOW_PATCH.figures.length;
    assert.equal(
      qolFigures.figureCount,
      expectedFigureCount,
      `QoL panel must render its ${expectedFigureCount} inline figures`
    );
    assert.equal(qolFigures.carousel, false, 'QoL panel must not render the frontmatter carousel');
    assert.ok(
      qolFigures.itemFigureCounts.every((count) => count === 0 || count === 2),
      `Feature list items may only hold figure pairs: ${JSON.stringify(qolFigures.itemFigureCounts)}`
    );
    assert.equal(
      qolFigures.itemFigureCounts.reduce((sum, count) => sum + count, 0),
      expectedFigureCount,
      'Every inline figure must live inside a feature list item'
    );
    assert.ok(
      qolFigures.firstParagraphMargins.length > 0 &&
        qolFigures.firstParagraphMargins.every(
          (margins) => margins && margins[0] === '0px' && margins[1] === '0px'
        ),
      'Loose-list spacing must be neutralized on the first paragraph of every feature item'
    );
    assert.ok(
      qolFigures.figureParagraphMargins.length > 0 &&
        qolFigures.figureParagraphMargins.every((margin) => margin === '16px'),
      'The figure paragraph must keep its own 1rem spacing'
    );
    assert.ok(
      qolFigures.imgMetrics.length === expectedFigureCount &&
        qolFigures.imgMetrics.every(
          (metric) => metric && metric.marginTop === '0px' && metric.marginBottom === '0px'
        ),
      'Prose image margins must be reset inside figures'
    );
    assert.ok(
      qolFigures.imgMetrics.every((metric) => metric && metric.hasTitle === false),
      'Figure images must not duplicate the caption as a native title tooltip'
    );
    assert.ok(
      qolFigures.imgMetrics.every((metric) => metric && metric.alt.length > 0),
      'Every figure image must keep a non-empty alt'
    );
    assert.ok(
      qolFigures.grids.length > 0 && qolFigures.grids.every((grid) => grid.display === 'grid'),
      'Before/after paragraphs must be CSS grids on desktop'
    );
    assert.ok(
      qolFigures.grids.every((grid) => grid.figureCount === 2),
      'Each before/after grid must hold exactly 2 figures'
    );
    assert.ok(
      qolFigures.grids.every((grid) => grid.columns === 2),
      'Each before/after grid must be 2-up on desktop'
    );
    assert.ok(
      qolFigures.grids.every((grid) => grid.columnGap === '12px'),
      'Before/after grid gap must stay 12px'
    );
    assert.ok(
      qolFigures.grids.every(
        (grid) => grid.width <= qolFigures.sectionWidth + 1
      ),
      `Before/after grid must stay inside the section: ${JSON.stringify(
        qolFigures.grids.map((grid) => [grid.width, qolFigures.sectionWidth])
      )}`
    );
    assert.ok(
      qolFigures.grids.every(
        (grid) =>
          grid.figureWidths.length === 2 &&
          grid.figureWidths.every((width) => width > 0) &&
          Math.abs(grid.figureWidths[0] - grid.figureWidths[1]) <= 1
      ),
      `Within a pair, both figures must render at equal, non-zero width: ${JSON.stringify(
        qolFigures.grids.map((grid) => grid.figureWidths)
      )}`
    );
    assert.deepEqual(
      qolFigures.grids.map((grid) => grid.items),
      FIGURE_FLOW_PATCH.figurePairs.map((pair) =>
        pair.map((figure) => ({ src: figure.src, caption: figure.caption }))
      ),
      'Rendered figures must bind their markdown src and caption in order'
    );
    const twtOverflow = await cdp.eval(`({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    })`);
    assert.ok(
      twtOverflow.scrollWidth <= twtOverflow.innerWidth,
      `QoL Tweaks desktop overflow: ${twtOverflow.scrollWidth} > ${twtOverflow.innerWidth}`
    );

    const expectedLightbox = await cdp.eval(`(() => {
      const btn = document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-label*="확대 보기"]');
      const img = btn.querySelector('img');
      const caption = btn.parentElement.querySelector('.patch-figure-caption')?.textContent?.trim() ?? '';
      btn.focus();
      btn.click();
      return { src: img.getAttribute('src'), caption };
    })()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[role="dialog"][aria-modal="true"] img'))`,
      2000,
      'QoL Tweaks lightbox opened'
    );
    const lightboxState = await cdp.eval(`(() => {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      const paragraphs = [...dialog.querySelectorAll('p')];
      return {
        src: dialog.querySelector('img').getAttribute('src'),
        captionCount: paragraphs.length,
        caption: paragraphs[0]?.textContent?.trim() ?? '',
        captionId: paragraphs[0]?.id ?? '',
        describedBy: dialog.getAttribute('aria-describedby') || '',
      };
    })()`);
    assert.equal(lightboxState.src, expectedLightbox.src, 'Lightbox image src mismatch');
    assert.equal(
      lightboxState.captionCount,
      expectedLightbox.caption ? 1 : 0,
      'Lightbox must render a caption only when the figure has one'
    );
    assert.equal(lightboxState.caption, expectedLightbox.caption, 'Lightbox caption must match the opened figure');
    if (expectedLightbox.caption) {
      assert.ok(
        lightboxState.captionId.length > 0 && lightboxState.describedBy === lightboxState.captionId,
        'Lightbox must describe itself with the caption element'
      );
    }

    // Prev/next stays inside the active tab section and tracks the caption.
    const figureGallery = await cdp.eval(`(() => {
      const section = document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] [data-tab-section="description"]');
      const figures = [...section.querySelectorAll('.patch-figure')];
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      return {
        count: figures.length,
        sources: figures.map((figure) => figure.querySelector('img')?.getAttribute('src') ?? ''),
        captions: figures.map((figure) => figure.querySelector('.patch-figure-caption')?.textContent?.trim() ?? ''),
        counter: dialog.querySelector('[data-lightbox-counter]')?.textContent?.trim() ?? '',
      };
    })()`);
    assert.equal(
      figureGallery.count,
      FIGURE_FLOW_PATCH.figures.length,
      'Figure gallery must hold every figure in the active section'
    );
    assert.deepEqual(
      figureGallery.sources,
      FIGURE_FLOW_PATCH.figures.map((figure) => figure.src),
      'Figure gallery order must follow the rendered section'
    );
    assert.equal(
      figureGallery.counter,
      `1 / ${figureGallery.count}`,
      'Figure lightbox counter must start at the opened figure'
    );

    await cdp.eval(`document.querySelector('[role="dialog"][aria-modal="true"] button[aria-label="다음 이미지"]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[role="dialog"][aria-modal="true"] img')?.getAttribute('src') === ${JSON.stringify(FIGURE_FLOW_PATCH.figures[1].src)}`,
      2000,
      'figure lightbox next image'
    );
    const figureNext = await cdp.eval(`(() => {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      const caption = dialog.querySelector('p');
      return {
        counter: dialog.querySelector('[data-lightbox-counter]')?.textContent?.trim() ?? '',
        captionCount: dialog.querySelectorAll('p').length,
        caption: caption?.textContent?.trim() ?? '',
        describedBy: dialog.getAttribute('aria-describedby') ?? '',
        captionId: caption?.id ?? '',
      };
    })()`);
    assert.equal(
      figureNext.counter,
      `2 / ${figureGallery.count}`,
      'Figure counter must follow next navigation'
    );
    assert.equal(
      figureNext.captionCount,
      figureGallery.captions[1] ? 1 : 0,
      'Figure caption must follow the visible image'
    );
    assert.equal(
      figureNext.caption,
      figureGallery.captions[1],
      'Figure caption mismatch after navigation'
    );
    assert.equal(
      figureNext.describedBy,
      figureGallery.captions[1] ? figureNext.captionId : '',
      'aria-describedby must track the current caption'
    );

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
      2000,
      'QoL Tweaks lightbox closed via Escape'
    );
    const restoredFocus = await cdp.eval(`(() => {
      const el = document.activeElement;
      return {
        src: el && el.tagName === 'BUTTON' ? el.querySelector('img')?.getAttribute('src') ?? '' : '',
        inQolPanel: Boolean(el && el.closest && el.closest('[data-patch-item="${FIGURE_FLOW_PATCH.key}"]')),
      };
    })()`);
    assert.equal(
      restoredFocus.src,
      expectedLightbox.src,
      `Lightbox must restore focus to the clicked figure, got "${restoredFocus.src}"`
    );
    assert.equal(restoredFocus.inQolPanel, true, 'Restored focus must stay inside the QoL patch item');

    // The After figure must carry its own caption and restore focus to itself.
    const expectedAfterLightbox = await cdp.eval(`(() => {
      const buttons = [...document.querySelectorAll('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-label*="확대 보기"]')];
      const btn = buttons[buttons.length - 1];
      const img = btn.querySelector('img');
      const caption = btn.parentElement.querySelector('.patch-figure-caption')?.textContent?.trim() ?? '';
      btn.focus();
      btn.click();
      return { src: img.getAttribute('src'), caption };
    })()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[role="dialog"][aria-modal="true"] img'))`,
      2000,
      'QoL Tweaks After lightbox opened'
    );
    const afterLightboxState = await cdp.eval(`(() => {
      const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
      const paragraphs = [...dialog.querySelectorAll('p')];
      return {
        src: dialog.querySelector('img').getAttribute('src'),
        captionCount: paragraphs.length,
        caption: paragraphs[0]?.textContent?.trim() ?? '',
        captionId: paragraphs[0]?.id ?? '',
        describedBy: dialog.getAttribute('aria-describedby') || '',
      };
    })()`);
    assert.equal(afterLightboxState.src, expectedAfterLightbox.src, 'After lightbox src mismatch');
    assert.equal(afterLightboxState.captionCount, expectedAfterLightbox.caption ? 1 : 0, 'After lightbox must render a caption only when the figure has one');
    assert.equal(afterLightboxState.caption, expectedAfterLightbox.caption, 'After lightbox caption must match the opened figure');
    if (expectedAfterLightbox.caption) {
      assert.ok(
        afterLightboxState.captionId.length > 0 &&
          afterLightboxState.describedBy === afterLightboxState.captionId,
        'After lightbox must describe itself with the caption element'
      );
    }
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[role="dialog"][aria-modal="true"]')`,
      2000,
      'QoL Tweaks After lightbox closed via Escape'
    );
    const afterRestoredFocus = await cdp.eval(`(() => {
      const el = document.activeElement;
      return {
        src: el && el.tagName === 'BUTTON' ? el.querySelector('img')?.getAttribute('src') ?? '' : '',
        inQolPanel: Boolean(el && el.closest && el.closest('[data-patch-item="${FIGURE_FLOW_PATCH.key}"]')),
      };
    })()`);
    assert.equal(
      afterRestoredFocus.src,
      expectedAfterLightbox.src,
      `Focus must return to the clicked After figure, got "${afterRestoredFocus.src}"`
    );
    assert.equal(afterRestoredFocus.inQolPanel, true, 'Restored focus must stay inside the QoL patch item');

    // Korean slug tabs: clicking a tab replaces the hash without losing the encoded path.
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] [data-patch-tabs] button:nth-child(2)').click()`);
    await waitForCondition(
      cdp,
      `window.location.hash.length > 1`,
      2000,
      'Korean slug tab click set a URL hash'
    );
    const koreanTabState = await cdp.eval(`(() => {
      const tabs = document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] [data-patch-tabs]');
      return {
        tabId: tabs.getAttribute('data-active-tab'),
        hash: window.location.hash,
        path: decodeURIComponent(window.location.pathname).normalize('NFC'),
      };
    })()`);
    assert.equal(
      koreanTabState.path,
      decodedPostAddress(FIGURE_FLOW_PATCH),
      `Tab clicks must keep the encoded Korean path, got "${koreanTabState.path}"`
    );
    assert.equal(
      koreanTabState.hash,
      `#${koreanTabState.tabId}`,
      `Tab clicks must replace the hash with the tab id, got "${koreanTabState.hash}"`
    );
    await cdp.eval(`document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] [data-patch-tabs] button:first-child').click()`);
    await waitForCondition(
      cdp,
      `window.location.hash === '#description'`,
      2000,
      'Description tab restored after the Korean slug hash check'
    );

    await cdp.eval(`document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"]').getAttribute('data-expanded') === 'false'`,
      3000,
      `${FIGURE_FLOW_PATCH.key} collapsed`
    );

    // File menu: label above filename, no size text, width driven by the longest name
    await cdp.eval(`(() => {
      const btn = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-haspopup="menu"]');
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      btn.click();
    })()`);
    await waitForCondition(
      cdp,
      `Boolean(document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]'))`,
      2000,
      'QoL Tweaks file menu opened'
    );
    const menuExpected = MENU_PATCH.files.map((file) => ({
      name: file.fileName,
      label: file.label ?? null,
    }));
    const longestFileName = menuExpected
      .map((entry) => entry.name)
      .sort((a, b) => b.length - a.length)[0];
    const fileMenu = await cdp.eval(`(async () => {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);
      const menu = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]');
      const items = [...menu.querySelectorAll('[role="menuitem"]')];
      const expected = ${JSON.stringify(menuExpected)};
      const matched = expected.map((entry) => {
        const item = items.find((node) => node.querySelector('[data-file-name]')?.textContent === entry.name);
        const label = item ? item.querySelector('[data-file-label]') : null;
        const name = item ? item.querySelector('[data-file-name]') : null;
        return {
          name: entry.name,
          label: entry.label,
          found: Boolean(item),
          labelText: label ? label.textContent : null,
          labelBottom: label ? label.getBoundingClientRect().bottom : null,
          nameTop: name ? name.getBoundingClientRect().top : null,
        };
      });
      const longest = expected.slice().sort((a, b) => b.name.length - a.name.length)[0];
      const longName = items
        .map((node) => node.querySelector('[data-file-name]'))
        .find((node) => node && node.textContent === longest.name);
      const rect = menu.getBoundingClientRect();
      return {
        itemCount: items.length,
        matched,
        longestName: longest.name,
        width: rect.width,
        left: rect.left,
        right: rect.right,
        innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        longNameVisible: Boolean(longName) && longName.clientWidth > 0,
        sizeNodes: menu.querySelectorAll('[data-file-size]').length,
        hasSizeText: /\\b\\d+(?:\\.\\d+)?\\s*(?:B|KB|MB|GB|MIB)\\b/i.test(menu.textContent),
      };
    })()`);
    assert.equal(
      fileMenu.itemCount,
      MENU_PATCH.files.length,
      'File menu must list every declared download'
    );
    assert.ok(
      fileMenu.matched.every((entry) => entry.found),
      `File menu is missing a declared download: ${JSON.stringify(fileMenu.matched)}`
    );
    for (const entry of fileMenu.matched.filter((item) => item.label)) {
      assert.equal(entry.labelText, entry.label, `File label mismatch for ${entry.name}`);
      assert.ok(
        entry.labelBottom <= entry.nameTop + 1,
        `File label must sit above the filename for ${entry.name}`
      );
    }
    assert.equal(fileMenu.longNameVisible, true, 'Longest filename must stay rendered in the menu');
    assert.equal(fileMenu.sizeNodes, 0, 'File menu must not render size nodes');
    assert.equal(fileMenu.hasSizeText, false, 'File size text must be gone');
    assert.ok(
      fileMenu.width >= 256 && fileMenu.width <= 512,
      `Adaptive menu width out of range: ${fileMenu.width}`
    );
    assert.ok(fileMenu.left >= 0 && fileMenu.right <= fileMenu.innerWidth, 'Desktop file menu overflows viewport');
    assert.ok(fileMenu.scrollWidth <= fileMenu.innerWidth, 'Desktop horizontal overflow from file menu');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await waitForCondition(
      cdp,
      `!document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]')`,
      2000,
      'QoL Tweaks file menu closed'
    );

    // Mobile 375x812 touch check
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375,
      height: 812,
      deviceScaleFactor: 2,
      mobile: true,
    });

    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await assertDecoBands(cdp, 'patch mobile', 375);

    // QoL before/after figures stack to a single column at 375px.
    await cdp.eval(`document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"]').getAttribute('data-expanded') === 'true'`,
      3000,
      `${FIGURE_FLOW_PATCH.key} expanded at 375px`
    );
    const qolMobileFigures = await cdp.eval(`(() => {
      const panel = document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"]');
      const section = panel.querySelector('[data-tab-section="description"]');
      const panelRight = panel.getBoundingClientRect().right;
      const grids = [...section.querySelectorAll('p:has(> .patch-figure + .patch-figure)')];
      return {
        displays: grids.map((grid) => getComputedStyle(grid).display),
        columns: grids.map((grid) => getComputedStyle(grid).gridTemplateColumns.split(' ').length),
        overflowRight: grids.map((grid) => grid.getBoundingClientRect().right - panelRight),
      };
    })()`);
    assert.deepEqual(qolMobileFigures.displays, ['grid', 'grid'], 'QoL grids must stay grids at 375px');
    assert.deepEqual(qolMobileFigures.columns, [1, 1], 'QoL grids must stack to 1 column at 375px');
    assert.ok(
      qolMobileFigures.overflowRight.every((delta) => delta <= 1),
      `QoL grid overflows its panel at 375px: ${qolMobileFigures.overflowRight.join(', ')}`
    );

    // A coordinate tap/press measured while a smooth scroll is still animating
    // lands on whatever slid under the stored point, so wait for scrollY to stop
    // before reading any click point.
    const waitScrollStable = async () => {
      let last = await cdp.eval('window.scrollY');
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        const next = await cdp.eval('window.scrollY');
        if (Math.abs(next - last) < 0.5) return;
        last = next;
      }
    };

    const measureMenuButton = () =>
      cdp.eval(`(() => {
        const btn = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-haspopup="menu"]');
        btn.scrollIntoView({ block: 'center', inline: 'nearest' });
        return new Promise((resolve) => {
          requestAnimationFrame(() => {
            const r = btn.getBoundingClientRect();
            const inViewport = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
            const x = Math.round(r.left + r.width / 2);
            const y = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(x, y);
            const hitButton = hit ? hit.closest('button') : null;
            resolve({ inViewport, x, y, hitButtonOk: Boolean(hitButton && hitButton.hasAttribute('aria-haspopup')) });
          });
        });
      })()`);

    // Touch is coordinate-based, so re-measure and retry while the page settles.
    let touchMenuOpened = false;
    for (let attempt = 0; attempt < 3 && !touchMenuOpened; attempt += 1) {
      await waitScrollStable();
      const coords = await measureMenuButton();
      assert.equal(coords.inViewport, true, 'Mobile dropdown button not in viewport');
      assert.equal(coords.hitButtonOk, true, 'Mobile tap point must land on the file menu button');
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: coords.x, y: coords.y }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      await new Promise((r) => setTimeout(r, 250));
      touchMenuOpened = await cdp.eval(
        `Boolean(document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]'))`
      );
    }
    assert.equal(touchMenuOpened, true, 'Mobile tap must open the file menu');

    const mobileCheck = await cdp.eval(`(() => {
      const menu = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]');
      const rect = menu.getBoundingClientRect();
      return {
        menuLeft: rect.left,
        menuRight: rect.right,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      };
    })()`);
    assert.ok(mobileCheck.menuLeft >= 0 && mobileCheck.menuRight <= 375, 'Mobile dropdown overflows viewport');
    assert.ok(mobileCheck.scrollWidth <= mobileCheck.innerWidth, 'Mobile horizontal overflow detected');

    await cdp.eval(`document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"] button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('[data-patch-item="${FIGURE_FLOW_PATCH.key}"]').getAttribute('data-expanded') === 'false'`,
      3000,
      `${FIGURE_FLOW_PATCH.key} collapsed after the 375px check`
    );

    // Adaptive width on mobile: long filenames truncate inside the viewport instead of overflowing
    for (const width of [375, 320, 280]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 812,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await cdp.eval(`(() => {
        const btn = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] button[aria-haspopup="menu"]');
        btn.scrollIntoView({ block: 'center', inline: 'nearest' });
        btn.click();
      })()`);
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]'))`,
        2000,
        `QoL Tweaks file menu opened at ${width}px`
      );
      const mobileMenu = await cdp.eval(`(() => {
        const menu = document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]');
        const longName = [...menu.querySelectorAll('[data-file-name]')].find((el) => el.textContent === ${JSON.stringify(longestFileName)});
        const rect = menu.getBoundingClientRect();
        return {
          width: rect.width,
          left: rect.left,
          right: rect.right,
          innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
          longNameVisible: Boolean(longName) && longName.clientWidth > 0,
        };
      })()`);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      await waitForCondition(
        cdp,
        `!document.querySelector('[data-patch-item="${MENU_PATCH.key}"] [role="menu"]')`,
        2000,
        `QoL Tweaks file menu closed at ${width}px`
      );
      assert.ok(
        mobileMenu.left >= 0 && mobileMenu.right <= mobileMenu.innerWidth,
        `File menu overflows the viewport at ${width}px`
      );
      assert.ok(mobileMenu.scrollWidth <= mobileMenu.innerWidth, `Horizontal overflow at ${width}px`);
      assert.equal(mobileMenu.longNameVisible, true, `Longest filename must stay rendered at ${width}px`);
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    // Detail page: the same figures must server-render, hydrate, and be visible.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const qolDetailLoaded = new Promise((resolve) => {
      cdp.on('Page.loadEventFired', resolve);
    });
    await cdp.send('Page.navigate', {
      url: `${baseUrl}${patchPostPath(FIGURE_FLOW_PATCH)}`,
    });
    let qolDetailLoadTimer;
    await Promise.race([
      qolDetailLoaded,
      new Promise((_, reject) => {
        qolDetailLoadTimer = setTimeout(
          () => reject(new Error('QoL detail page load timeout')),
          10000
        );
      }),
    ]);
    clearTimeout(qolDetailLoadTimer);
    await waitForCondition(
      cdp,
      `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(decodedPostPath(FIGURE_FLOW_PATCH))}`,
      5000,
      'QoL detail page navigated'
    );
    await waitForCondition(
      cdp,
      `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"] .patch-figure').length === ${FIGURE_FLOW_PATCH.figures.length}`,
      8000,
      'QoL detail page hydrated with its inline figures'
    );
    await assertDecoBands(cdp, 'patch desktop');
    const qolDetailPage = await cdp.eval(`(() => {
      const panel = document.querySelector('[data-patch-panel="${patchPanelId(FIGURE_FLOW_PATCH.game, FIGURE_FLOW_PATCH.slug)}"]');
      const section = panel.querySelector('[data-tab-section="description"]');
      const listItems = [...section.querySelectorAll('ol > li')];
      const grids = [...section.querySelectorAll('p:has(> .patch-figure + .patch-figure)')];
      return {
        open: panel.getAttribute('data-open'),
        visibility: getComputedStyle(panel).visibility,
        sectionVisible: section.checkVisibility(),
        panelHeight: panel.getBoundingClientRect().height,
        figures: section.querySelectorAll('.patch-figure').length,
        columns: grids.map((grid) => getComputedStyle(grid).gridTemplateColumns.split(' ').length),
        firstParagraphMargins: listItems.map((li) => {
          const firstParagraph = li.querySelector(':scope > p');
          if (!firstParagraph) return null;
          const style = getComputedStyle(firstParagraph);
          return [style.marginTop, style.marginBottom];
        }),
        figureParagraphMargins: grids.map((grid) => getComputedStyle(grid).marginTop),
        figureWidths: grids.map((grid) =>
          [...grid.querySelectorAll(':scope > .patch-figure')].map(
            (figure) => figure.getBoundingClientRect().width
          )
        ),
        overflow: document.documentElement.scrollWidth <= window.innerWidth,
      };
    })()`);
    assert.equal(qolDetailPage.open, 'true', 'QoL detail page panel must be expanded');
    assert.equal(qolDetailPage.visibility, 'visible', 'QoL detail page panel must be visible');
    assert.equal(qolDetailPage.sectionVisible, true, 'QoL detail page description must be visible');
    assert.ok(qolDetailPage.panelHeight > 100, `QoL detail panel is collapsed: ${qolDetailPage.panelHeight}px`);
    assert.equal(
      qolDetailPage.figures,
      FIGURE_FLOW_PATCH.figures.length,
      'QoL detail page must render every inline figure'
    );
    assert.ok(
      qolDetailPage.columns.length > 0 && qolDetailPage.columns.every((count) => count === 2),
      'QoL detail page grids must be 2-up on desktop'
    );
    assert.ok(
      qolDetailPage.firstParagraphMargins.length > 0 &&
        qolDetailPage.firstParagraphMargins.every(
          (margins) => margins && margins[0] === '0px' && margins[1] === '0px'
        ),
      'QoL detail page list spacing must stay neutralized'
    );
    assert.ok(
      qolDetailPage.figureParagraphMargins.length > 0 &&
        qolDetailPage.figureParagraphMargins.every((margin) => margin === '16px'),
      'QoL detail page figure paragraphs must keep their 1rem spacing'
    );
    assert.ok(
      qolDetailPage.figureWidths.every(
        (widths) =>
          widths.length === 2 &&
          widths.every((width) => width > 0) &&
          Math.abs(widths[0] - widths[1]) <= 1
      ),
      `QoL detail page pairs must render equal, non-zero widths: ${JSON.stringify(
        qolDetailPage.figureWidths
      )}`
    );
    assert.equal(qolDetailPage.overflow, true, 'QoL detail page must not overflow horizontally');
    assert.equal(
      await cdp.eval(`document.querySelector('[data-game-scrim]').dataset.active`),
      'false',
      'A direct post load must not start the spotlight'
    );
    assert.equal(
      await cdp.eval(`document.querySelectorAll('[data-game-focus="true"]').length`),
      0,
      'A direct post load must not render the focus card'
    );

    const expectedDetailFetches = new Set([
      `${PRIMARY_PATCH.key}.json`,
      `${CAROUSEL_PATCH.key}.json`,
      `${FIGURE_FLOW_PATCH.key}.json`,
    ]);
    assert.deepEqual(
      [...detailRequests.keys()].sort(),
      [...expectedDetailFetches].sort(),
      `Only expanded patches may fetch detail, got: ${[...detailRequests.keys()].join(', ') || 'none'}`
    );
    for (const [name, count] of detailRequests) {
      assert.equal(
        count,
        1,
        `Detail ${name} must be fetched once (the detail page must inline its own detail), got ${count}`
      );
    }

    const firstStepToken = (markdown) => {
      const line =
        (markdown || '')
          .split(/\r?\n/)
          .map((entry) => entry.replace(/[*`#]/g, '').trim())
          .find(Boolean) || '';
      return line.replace(/^\d+\.\s*/, '').slice(0, 10);
    };

    for (const guideDetailPatch of guidePatches) {
      const stepToken = guideDetailPatch.hasInstallation
        ? firstStepToken(guideDetailPatch.sections.installation)
        : '';
      await cdp.eval(`document.querySelector('[data-patch-item="${guideDetailPatch.key}"] button[aria-expanded]').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${guideDetailPatch.key}"]')?.getAttribute('data-expanded') === 'true'`,
        3000,
        `${guideDetailPatch.slug} expanded for the merged-panel check`
      );
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('[data-patch-panel="${patchPanelId(guideDetailPatch.game, guideDetailPatch.slug)}"] [data-guide-merged="true"]'))`,
        5000,
        `${guideDetailPatch.slug} merged panel rendered`
      );
      const guidePanelState = await cdp.eval(`(() => {
        const panel = document.querySelector('[data-patch-panel="${patchPanelId(guideDetailPatch.game, guideDetailPatch.slug)}"]');
        const merged = panel?.querySelector('[data-guide-merged="true"]');
        const installationHeadings = [...(merged?.querySelectorAll('h3') ?? [])].filter(
          (heading) => heading.textContent?.trim() === '설치 방법'
        );
        const text = merged?.textContent ?? '';
        const stepToken = ${JSON.stringify(stepToken)};
        return {
          hasTabs: Boolean(panel?.querySelector('[data-patch-tabs]')),
          hasMerged: Boolean(merged),
          installationHeadingCount: installationHeadings.length,
          hasStep: stepToken ? text.includes(stepToken) : true,
          stepAfterHeading: stepToken
            ? text.indexOf(stepToken) > text.indexOf('설치 방법')
            : true,
        };
      })()`);
      assert.equal(
        guidePanelState.hasTabs,
        false,
        `Guide panel must not render tabs: ${guideDetailPatch.slug}`
      );
      assert.equal(
        guidePanelState.hasMerged,
        true,
        `Guide panel must render the merged section: ${guideDetailPatch.slug}`
      );
      if (stepToken) {
        assert.equal(
          guidePanelState.installationHeadingCount,
          1,
          `Merged guide must render one 설치 방법 heading: ${guideDetailPatch.slug}`
        );
        assert.equal(
          guidePanelState.hasStep,
          true,
          `Merged guide must render its installation steps: ${guideDetailPatch.slug}`
        );
        assert.equal(
          guidePanelState.stepAfterHeading,
          true,
          `Merged guide steps must follow the 설치 방법 heading: ${guideDetailPatch.slug}`
        );
      }
    }

    // Scroll on select: the selected post is never left flush against the top, and
    // the previous post's title stays in view above it.
    await cdp.send('Page.navigate', { url: `${baseUrl}/` });
    await waitForCondition(
      cdp,
      `window.location.pathname === '/' && document.documentElement.dataset.hydrated === '1' && document.querySelectorAll('[data-patch-item]').length === ${CONTENT.patches.length}`,
      8000,
      'index reloaded for the scroll-on-select check'
    );
    await cdp.eval('document.fonts.ready.then(() => true)');
    await cdp.eval('window.scrollTo({ top: 0, behavior: "auto" })');
    await new Promise((r) => setTimeout(r, 80));

    const rowSel = (key) => `[data-patch-item="${key}"]`;
    const scrollProbe = (anchorSlug, selectedSlug) => cdp.eval(`(() => {
      const anchorRow = document.querySelector('${rowSel(anchorSlug)}');
      const selectedRow = document.querySelector('${rowSel(selectedSlug)}');
      const title = anchorRow ? anchorRow.querySelector('[data-patch-row] h3') : null;
      const titleRect = title ? title.getBoundingClientRect() : null;
      const selectedRect = selectedRow ? selectedRow.getBoundingClientRect() : null;
      return {
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        viewport: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        titleText: title ? title.textContent.trim() : null,
        titleTop: titleRect ? titleRect.top : null,
        titleBottom: titleRect ? titleRect.bottom : null,
        selectedTop: selectedRect ? selectedRect.top : null,
        anchorExpanded: anchorRow ? anchorRow.getAttribute('data-expanded') : null,
        selectedExpanded: selectedRow ? selectedRow.getAttribute('data-expanded') : null,
      };
    })()`);

    const clickRow = async (slug, label) => {
      await cdp.eval(`document.querySelector('${rowSel(slug)} button[aria-expanded]').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('${rowSel(slug)}').getAttribute('data-expanded') === 'true'`,
        3000,
        label
      );
    };

    // Let the 300ms accordion transition finish, then wait for the page to stop moving.
    const settlePlacement = async (label) => {
      await new Promise((r) => setTimeout(r, 360));
      let previousY = await cdp.eval('window.scrollY');
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await new Promise((r) => setTimeout(r, 120));
        const y = await cdp.eval('window.scrollY');
        if (Math.abs(y - previousY) < 0.5) return;
        previousY = y;
      }
      throw new Error(`Page did not stop moving after selecting a post: ${label}`);
    };

    const assertTitleAboveSelected = (state, label, range, expectedTitle) => {
      assert.ok(
        Number.isFinite(state.titleTop) && state.titleTop >= range[0] && state.titleTop <= range[1],
        `${label}: previous title must stay ${range[0]}..${range[1]}px from the top, got ${state.titleTop}`
      );
      assert.equal(state.titleText, expectedTitle, `${label}: the anchor must be the previous post's title`);
      assert.ok(
        state.titleTop >= 0 && state.titleBottom <= state.viewport,
        `${label}: previous title must be fully inside the viewport`
      );
      assert.ok(
        state.selectedTop >= state.titleBottom + 8,
        `${label}: selected post must sit below the previous title, got ${state.selectedTop} vs ${state.titleBottom}`
      );
      assert.ok(
        state.selectedTop >= 0 && state.selectedTop < state.viewport,
        `${label}: selected post must start inside the viewport, got ${state.selectedTop}`
      );
      assert.equal(state.selectedExpanded, 'true', `${label}: clicked post must be expanded`);
      assert.equal(state.scrollX, 0, `${label}: selecting a post must not scroll horizontally`);
    };

    // The first row of a later group keeps the fixed 96px headroom: the previous
    // group's last row is separated by that group's card and must not be used.
    await clickRow(SCROLL_FIRST_PATCH.key, 'group-first row expanded for the scroll fallback');
    await settlePlacement('group-first fallback');
    const firstPlacement = await cdp.eval(`(() => {
      const item = document.querySelector('${rowSel(SCROLL_FIRST_PATCH.key)}');
      return { top: item.getBoundingClientRect().top, scrollX: window.scrollX };
    })()`);
    assert.ok(
      Math.abs(firstPlacement.top - 96) <= 2,
      `A group-first post must keep 96px above it, got ${firstPlacement.top.toFixed(1)}`
    );
    assert.equal(firstPlacement.scrollX, 0, 'Group-first selection must not scroll horizontally');
    await cdp.eval(`document.querySelector('${rowSel(SCROLL_FIRST_PATCH.key)} button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('${rowSel(SCROLL_FIRST_PATCH.key)}').getAttribute('data-expanded') === 'false'`,
      3000,
      'group-first row collapsed before the scroll checks'
    );
    await new Promise((r) => setTimeout(r, 360));
    await cdp.eval('window.scrollTo({ top: 0, behavior: "auto" })');
    await new Promise((r) => setTimeout(r, 80));

    // Nothing open: the previous row is the anchor and sits at 24px.
    await clickRow(SCROLL_ALPHA_ROW.key, 'plain row expanded for the scroll check');
    await settlePlacement('plain expand');
    const plainPlacement = await scrollProbe(SCROLL_ANCHOR_ROW.key, SCROLL_ALPHA_ROW.key);
    assertTitleAboveSelected(plainPlacement, 'Plain expand', [22, 26], SCROLL_ANCHOR_ROW.title);
    assert.ok(plainPlacement.scrollY > 0, 'Selecting a post below the page top must scroll');

    // Switching to the next row: the anchor is that open row's own title, so its
    // collapsing panel must not be subtracted from the target.
    await clickRow(SCROLL_BETA_ROW.key, 'adjacent row expanded while the row above is open');
    await settlePlacement('adjacent switch');
    const adjacentPlacement = await scrollProbe(SCROLL_ALPHA_ROW.key, SCROLL_BETA_ROW.key);
    assertTitleAboveSelected(adjacentPlacement, 'Adjacent switch', [22, 26], SCROLL_ALPHA_ROW.title);
    assert.equal(
      adjacentPlacement.anchorExpanded,
      'false',
      'Adjacent switch: the previously open row must collapse'
    );

    // Re-open the first row so a panel sits above the next anchor, then jump two
    // rows down: the collapsing panel above the anchor must be compensated.
    await clickRow(SCROLL_ALPHA_ROW.key, 'first row re-expanded before the far switch');
    await settlePlacement('far switch setup');
    const rePlainPlacement = await scrollProbe(SCROLL_ANCHOR_ROW.key, SCROLL_ALPHA_ROW.key);
    assertTitleAboveSelected(rePlainPlacement, 'Re-expanded first row', [22, 26], SCROLL_ANCHOR_ROW.title);

    await clickRow(SCROLL_GAMMA_ROW.key, 'far row expanded while a panel above its anchor is open');
    await settlePlacement('far switch');
    const farPlacement = await scrollProbe(SCROLL_BETA_ROW.key, SCROLL_GAMMA_ROW.key);
    assertTitleAboveSelected(farPlacement, 'Far switch', [22, 26], SCROLL_BETA_ROW.title);
    const farCollapsedAlpha = await cdp.eval(
      `document.querySelector('${rowSel(SCROLL_ALPHA_ROW.key)}').getAttribute('data-expanded')`
    );
    assert.equal(farCollapsedAlpha, 'false', 'Far switch: the open row above the anchor must collapse');

    // Collapsing the selected row must not move the page. Measured at the aligned
    // position: an offset viewport would let the browser's own scroll anchoring
    // legitimately absorb the panel's shrink.
    const beforeCollapseY = await cdp.eval('window.scrollY');
    await cdp.eval(`document.querySelector('${rowSel(SCROLL_GAMMA_ROW.key)} button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('${rowSel(SCROLL_GAMMA_ROW.key)}').getAttribute('data-expanded') === 'false'`,
      3000,
      'selected row collapsed for the scroll-stability check'
    );
    await new Promise((r) => setTimeout(r, 360));
    const afterCollapseY = await cdp.eval('window.scrollY');
    assert.ok(
      Math.abs(afterCollapseY - beforeCollapseY) <= 1,
      `Collapsing the selected post must not move the page: ${beforeCollapseY} -> ${afterCollapseY}`
    );

    // Reduced motion snaps the accordion: the aligned position is measured after
    // the commit, with and without a panel collapsing above the anchor.
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await clickRow(SCROLL_ALPHA_ROW.key, 'reduced-motion plain expand');
    await settlePlacement('reduced-motion plain expand');
    const reducedPlain = await scrollProbe(SCROLL_ANCHOR_ROW.key, SCROLL_ALPHA_ROW.key);
    assertTitleAboveSelected(reducedPlain, 'Reduced-motion plain expand', [22, 26], SCROLL_ANCHOR_ROW.title);

    await clickRow(SCROLL_GAMMA_ROW.key, 'reduced-motion far switch');
    await settlePlacement('reduced-motion far switch');
    const reducedFar = await scrollProbe(SCROLL_BETA_ROW.key, SCROLL_GAMMA_ROW.key);
    assertTitleAboveSelected(reducedFar, 'Reduced-motion far switch', [22, 26], SCROLL_BETA_ROW.title);
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });
    await cdp.eval(`document.querySelector('${rowSel(SCROLL_GAMMA_ROW.key)} button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('${rowSel(SCROLL_GAMMA_ROW.key)}').getAttribute('data-expanded') === 'false'`,
      3000,
      'reduced-motion row collapsed after the scroll checks'
    );
    await new Promise((r) => setTimeout(r, 360));

    // A post URL opened directly reveals that post: the reader lands on the post
    // (its previous title still in view) instead of the top of the page. The
    // landing is one instant alignment, never an animated scroll on load.
    const revealSpySource = `(() => {
      window.__revealScrolls = [];
      window.__initialScrollY = null;
      document.addEventListener('DOMContentLoaded', () => {
        window.__initialScrollY = window.scrollY;
      }, { once: true });
      const nativeScrollTo = window.scrollTo.bind(window);
      window.scrollTo = function (options, y) {
        const isOptions = Boolean(options) && typeof options === 'object';
        window.__revealScrolls.push({
          top: isOptions ? Number(options.top) : Number(y),
          behavior: isOptions ? options.behavior : undefined,
        });
        return isOptions ? nativeScrollTo(options) : nativeScrollTo(options, y);
      };
    })();`;
    const revealSpy = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: revealSpySource,
    });
    const deepLinkUrl = `${baseUrl}${patchPostPath(SCROLL_ALPHA_ROW)}`;
    const deepLinkLoadedExpr = `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
      decodedPostPath(SCROLL_ALPHA_ROW)
    )} && document.documentElement.dataset.hydrated === '1' && document.querySelector('${rowSel(
      SCROLL_ALPHA_ROW.key
    )}')?.getAttribute('data-expanded') === 'true'`;
    await cdp.send('Page.navigate', { url: deepLinkUrl });
    await waitForCondition(cdp, deepLinkLoadedExpr, 8000, 'deep-linked post page loaded');
    // The reveal waits for the webfont (bounded) before it aligns once.
    await waitForCondition(
      cdp,
      `Array.isArray(window.__revealScrolls) && window.__revealScrolls.length > 0`,
      5000,
      'deep-linked post reveal issued its scroll'
    );
    await cdp.eval('document.fonts.ready.then(() => true)');
    await settlePlacement('deep-link mount');
    const revealScrolls = await cdp.eval('window.__revealScrolls');
    // A late font correction may add a second instant landing when the font
    // resolves after the bounded wait; every landing must skip the animation.
    assert.ok(
      revealScrolls.length >= 1 &&
        revealScrolls.every((call) => call.behavior === 'instant' && call.top > 0),
      `A deep-linked post must land with instant alignments, got ${JSON.stringify(revealScrolls)}`
    );
    const deepLinkPlacement = await scrollProbe(SCROLL_ANCHOR_ROW.key, SCROLL_ALPHA_ROW.key);
    assertTitleAboveSelected(deepLinkPlacement, 'Deep-linked post', [22, 26], SCROLL_ANCHOR_ROW.title);
    assert.ok(deepLinkPlacement.scrollY > 0, 'A deep-linked post below the fold must scroll into view');

    // Keyboard focus lands on the revealed row, so the first Tab cannot pull the
    // page back to a row above the post. The row is the target, not its toggle:
    // a focused button would make Space (page scroll) collapse the post.
    const revealFocus = await cdp.eval(`(() => {
      const el = document.activeElement;
      const item = el && el.closest ? el.closest('[data-patch-item]') : null;
      return {
        tag: el ? el.tagName : '',
        isRow: Boolean(el && el.hasAttribute && el.hasAttribute('data-patch-row')),
        isControl: Boolean(el && el.matches && el.matches('a, button, [role="button"]')),
        key: item ? item.getAttribute('data-patch-item') : null,
      };
    })()`);
    assert.equal(
      revealFocus.key,
      SCROLL_ALPHA_ROW.key,
      `The reveal must put focus on the revealed post, got ${JSON.stringify(revealFocus)}`
    );
    assert.equal(revealFocus.isRow, true, `The focused element must be the revealed row, got ${JSON.stringify(revealFocus)}`);
    assert.equal(revealFocus.isControl, false, 'The focus target must not be an activating control');
    const revealRing = await cdp.eval(`(() => {
      const el = document.activeElement;
      const style = el ? getComputedStyle(el) : null;
      return {
        marked: Boolean(el && el.getAttribute && el.getAttribute('data-reveal-focus') === 'true'),
        outlineStyle: style ? style.outlineStyle : null,
      };
    })()`);
    assert.equal(revealRing.marked, true, 'The reveal focus must be marked as automatic');
    assert.equal(
      revealRing.outlineStyle,
      'none',
      `The automatic landing must not paint a focus ring, got ${JSON.stringify(revealRing)}`
    );
    const scrollBeforeTab = await cdp.eval('window.scrollY');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const afterTab = await cdp.eval(`(() => {
      const el = document.activeElement;
      const item = el && el.closest ? el.closest('[data-patch-item]') : null;
      return { key: item ? item.getAttribute('data-patch-item') : null, scrollY: window.scrollY };
    })()`);
    assert.equal(
      afterTab.key,
      SCROLL_ALPHA_ROW.key,
      'The first Tab after a reveal must stay on the revealed post'
    );
    assert.ok(
      Math.abs(afterTab.scrollY - scrollBeforeTab) <= 4,
      `The first Tab must not scroll the page back: ${scrollBeforeTab} -> ${afterTab.scrollY}`
    );
    assert.equal(
      await cdp.eval(
        `document.querySelector('${rowSel(SCROLL_ALPHA_ROW.key)} [data-patch-row]').getAttribute('data-reveal-focus')`
      ),
      null,
      'The automatic-focus marker must be removed when focus leaves the row'
    );
    // Space is the standard page-scroll key: on the revealed row it must scroll,
    // never activate the row and collapse the post the reader just landed on.
    await cdp.eval(`document.querySelector('${rowSel(SCROLL_ALPHA_ROW.key)} [data-patch-row]').focus({ preventScroll: true })`);
    const scrollBeforeSpace = await cdp.eval('window.scrollY');
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await new Promise((r) => setTimeout(r, 120));
    const afterSpace = await cdp.eval(`(() => ({
      expanded: document.querySelector('${rowSel(SCROLL_ALPHA_ROW.key)}').getAttribute('data-expanded'),
      key: (() => {
        const el = document.activeElement;
        const item = el && el.closest ? el.closest('[data-patch-item]') : null;
        return item ? item.getAttribute('data-patch-item') : null;
      })(),
      scrollY: window.scrollY,
    }))()`);
    assert.equal(afterSpace.expanded, 'true', 'Space on the revealed row must not collapse the post');
    assert.equal(afterSpace.key, SCROLL_ALPHA_ROW.key, 'Space must keep focus on the revealed post');
    assert.ok(
      afterSpace.scrollY >= scrollBeforeSpace,
      `Space on the revealed row must keep the page scrolling: ${scrollBeforeSpace} -> ${afterSpace.scrollY}`
    );
    // Put the viewport back where the reveal left it (property assignment, not
    // the spied scrollTo) so the reload check measures the landing position.
    await cdp.eval(`document.scrollingElement.scrollTop = ${scrollBeforeSpace}`);

    // The reveal owns one landing: once the reader is placed, nothing scrolls again.
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(
      await cdp.eval('window.__revealScrolls.length'),
      revealScrolls.length,
      'The reveal must not issue a second landing after the reader is placed'
    );

    // A reload keeps the reader's restored offset instead of re-anchoring. Which
    // branch runs depends on the browser's own scroll restoration, so both are
    // asserted: a restored reload issues no reveal, a non-restored one reveals.
    await cdp.eval(`window.scrollTo({ top: window.scrollY + 200, behavior: 'instant' })`);
    await cdp.send('Page.reload');
    await waitForCondition(cdp, deepLinkLoadedExpr, 8000, 'deep-linked post re-hydrated after reload');
    // Past the bounded font wait, so an unwanted re-anchor would already have run.
    await new Promise((r) => setTimeout(r, 2500));
    await settlePlacement('deep-link reload');
    const afterReload = await cdp.eval(`(() => {
      const title = document.querySelector('${rowSel(SCROLL_ANCHOR_ROW.key)} [data-patch-row] h3');
      return {
        scrollY: window.scrollY,
        titleTop: title ? title.getBoundingClientRect().top : null,
        scrolls: window.__revealScrolls,
      };
    })()`);
    assert.ok(
      afterReload.scrollY > 0,
      `A reloaded post must not leave the reader at the page top, got ${afterReload.scrollY}`
    );
    // `__initialScrollY` is recorded at DOMContentLoaded, before the app can
    // scroll, so it separates "the browser restored the reader" from "the app
    // revealed the post" instead of inferring it from the final offset.
    const restoredAt = await cdp.eval('window.__initialScrollY');
    if (Number.isFinite(restoredAt) && restoredAt > 1) {
      assert.equal(
        afterReload.scrolls.length,
        0,
        `A reload that restored the reader position must not re-anchor the post, got ${JSON.stringify(afterReload.scrolls)}`
      );
      assert.ok(
        Math.abs(afterReload.scrollY - restoredAt) <= 4,
        `A restored reload must keep the reader's offset: ${restoredAt} -> ${afterReload.scrollY}`
      );
    } else {
      assert.ok(
        afterReload.scrolls.length > 0,
        'A reload without a restored offset must still reveal the post'
      );
      assert.ok(
        Number.isFinite(afterReload.titleTop) &&
          afterReload.titleTop >= 22 &&
          afterReload.titleTop <= 26,
        `A reload without a restored offset must land on the previous title, got ${afterReload.titleTop}`
      );
    }

    // Closing the revealed post leaves the reader on it instead of jumping to the
    // top. Re-align first so the panel sits entirely below the viewport: closing
    // it then changes no visible content, and the measurement pins the collapse
    // itself rather than the browser's scroll anchoring.
    await cdp.eval(`(() => {
      const title = document.querySelector('${rowSel(SCROLL_ANCHOR_ROW.key)} [data-patch-row] h3');
      if (!title) return;
      window.scrollTo({
        top: title.getBoundingClientRect().top + window.scrollY - 24,
        behavior: 'instant',
      });
    })()`);
    await new Promise((r) => setTimeout(r, 120));
    const deepLinkClosedFromY = await cdp.eval('window.scrollY');
    await cdp.eval(`document.querySelector('${rowSel(SCROLL_ALPHA_ROW.key)} button[aria-expanded]').click()`);
    await waitForCondition(
      cdp,
      `document.querySelector('${rowSel(SCROLL_ALPHA_ROW.key)}').getAttribute('data-expanded') === 'false'`,
      3000,
      'deep-linked post closed'
    );
    await settlePlacement('deep-link close');
    const deepLinkClosedY = await cdp.eval('window.scrollY');
    assert.ok(
      Math.abs(deepLinkClosedY - deepLinkClosedFromY) <= 8,
      `Closing a revealed post must keep the reader's scroll: ${deepLinkClosedFromY} -> ${deepLinkClosedY}`
    );
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
      identifier: revealSpy.identifier,
    });

    // Every reader input during the font wait must win over the reveal, and so
    // must a page move that already placed the reader. The hold outlives the
    // app's own 2000ms bound so the wait is still open when the interrupt lands.
    const revealHoldScriptSource = `${revealSpySource}
      Object.defineProperty(FontFaceSet.prototype, 'ready', {
        configurable: true,
        get() {
          if (!window.__fontHold) {
            window.__fontHold = new Promise((resolve) => {
              window.__releaseFonts = resolve;
            });
          }
          return window.__fontHold;
        },
      });`;
    const interruptScenarios = [
      {
        label: 'reader wheel',
        interrupt: `window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))`,
        expectedScrollY: 0,
      },
      {
        label: 'reader key',
        interrupt: `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))`,
        expectedScrollY: 0,
      },
      {
        label: 'reader pointer',
        interrupt: `window.dispatchEvent(new PointerEvent('pointerdown'))`,
        expectedScrollY: 0,
      },
      {
        label: 'reader touch',
        interrupt: `window.dispatchEvent(new Event('touchmove'))`,
        expectedScrollY: 0,
      },
      {
        label: 'programmatic scroll',
        interrupt: `window.scrollBy({ top: 120, behavior: 'instant' })`,
        expectedScrollY: 120,
      },
    ];
    for (const scenario of interruptScenarios) {
      const holdScript = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: revealHoldScriptSource,
      });
      await cdp.send('Page.navigate', { url: deepLinkUrl });
      await waitForCondition(
        cdp,
        deepLinkLoadedExpr,
        8000,
        `deep-linked post loaded for the ${scenario.label} interrupt`
      );
      await cdp.eval(scenario.interrupt);
      // Past the app's own 2000ms font bound, so a reveal would already have run.
      await new Promise((r) => setTimeout(r, 2600));
      const interruptedReveal = await cdp.eval(`({
        scrollY: window.scrollY,
        scrollX: window.scrollX,
        scrolls: window.__revealScrolls,
      })`);
      assert.equal(
        interruptedReveal.scrolls.length,
        0,
        `A ${scenario.label} during the font wait must cancel the reveal, got ${JSON.stringify(
          interruptedReveal.scrolls
        )}`
      );
      assert.ok(
        Math.abs(interruptedReveal.scrollY - scenario.expectedScrollY) <= 2,
        `A ${scenario.label} must leave the page where the reader put it: ${interruptedReveal.scrollY} vs ${scenario.expectedScrollY}`
      );
      assert.equal(interruptedReveal.scrollX, 0, `A ${scenario.label} must not scroll horizontally`);
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
        identifier: holdScript.identifier,
      });
    }

    // A font swap that lands after the bounded wait corrects the landing once.
    // The shift is injected above the anchor (the same physical effect) with
    // scroll anchoring off, so the viewport cannot absorb it.
    const lateAlignScript = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: revealHoldScriptSource,
    });
    await cdp.send('Page.navigate', { url: deepLinkUrl });
    await waitForCondition(cdp, deepLinkLoadedExpr, 8000, 'deep-linked post loaded for the late-align check');
    await waitForCondition(
      cdp,
      `window.__revealScrolls.length > 0`,
      5000,
      'deep-linked post revealed before the late correction'
    );
    const lateAlignTitleExpr = `(() => {
      const title = document.querySelector('${rowSel(SCROLL_ANCHOR_ROW.key)} [data-patch-row] h3');
      return title ? title.getBoundingClientRect().top + window.scrollY : null;
    })()`;
    const lateAlignStart = await cdp.eval(`({
      top: window.__revealScrolls[0].top,
      titleDocTop: ${lateAlignTitleExpr},
    })`);
    await cdp.eval(`(() => {
      document.documentElement.style.overflowAnchor = 'none';
      const firstGroup = document.querySelector('[data-game-group]');
      if (firstGroup) firstGroup.style.paddingTop = '100px';
    })()`);
    await cdp.eval('window.__releaseFonts()');
    await new Promise((r) => setTimeout(r, 300));
    const lateAlignEnd = await cdp.eval(`(() => {
      const title = document.querySelector('${rowSel(SCROLL_ANCHOR_ROW.key)} [data-patch-row] h3');
      return {
        scrolls: window.__revealScrolls,
        titleTop: title ? title.getBoundingClientRect().top : null,
        titleDocTop: title ? title.getBoundingClientRect().top + window.scrollY : null,
      };
    })()`);
    assert.equal(
      lateAlignEnd.scrolls.length,
      2,
      `A late font swap must correct the landing once, got ${JSON.stringify(lateAlignEnd.scrolls)}`
    );
    const lateAlignShift = lateAlignEnd.titleDocTop - lateAlignStart.titleDocTop;
    assert.ok(
      lateAlignShift > 8,
      `The injected layout shift must move the previous title, got ${lateAlignShift}`
    );
    assert.ok(
      Math.abs(lateAlignEnd.scrolls[1].top - lateAlignStart.top - lateAlignShift) <= 2,
      `The correction must follow the moved title: ${lateAlignStart.top} + ${lateAlignShift} vs ${lateAlignEnd.scrolls[1].top}`
    );
    assert.ok(
      Number.isFinite(lateAlignEnd.titleTop) &&
        lateAlignEnd.titleTop >= 22 &&
        lateAlignEnd.titleTop <= 26,
      `The correction must land the previous title at 24px, got ${lateAlignEnd.titleTop}`
    );
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
      identifier: lateAlignScript.identifier,
    });

    // A retired URL must actually redirect in a browser — including its tab
    // fragment — not merely contain the right markup in dist.
    const retiredProbe = CONTENT.patches.find(
      (patch) => patch.legacySlug && patch.sections.installation
    );
    assert.ok(retiredProbe, 'Gate fixture missing: a retired patch with an installation tab');
    await cdp.send('Page.navigate', {
      url: `${baseUrl}/patches/${encodeURIComponent(retiredProbe.legacySlug)}/#installation`,
    });
    await waitForCondition(
      cdp,
      `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
        decodedPostPath(retiredProbe)
      )} && window.location.hash === '#installation' && document.documentElement.dataset.hydrated === '1'`,
      10000,
      'retired URL must land on its post URL with the tab fragment'
    );

    // In-content patch links open the linked entry on the current page instead of
    // a new tab, and land focus on that entry's toggle. Inject the link into the
    // built source detail so the gate does not depend on author-owned markdown.
    const contentLinkSource = CONTENT.patches.find(
      (patch) => patch.entryId === 'enshrouded/font-changer'
    );
    const contentLinkTarget = CONTENT.patches.find(
      (patch) => patch.game === 'enshrouded' && patch.legacySlug === 'enshrouded'
    );
    assert.ok(contentLinkSource, 'Gate fixture missing: enshrouded/font-changer');
    assert.ok(contentLinkTarget, 'Gate fixture missing: enshrouded/한글-개선-모드');
    assert.equal(contentLinkSource.hasInstallation, true, 'Fixture source needs an installation tab');
    assert.equal(contentLinkTarget.hasInstallation, true, 'Fixture target needs an installation tab');
    const contentLink = {
      source: contentLinkSource,
      target: contentLinkTarget,
      key: contentLinkTarget.key,
      slug: contentLinkTarget.slug,
      hash: 'installation',
      href: `${patchPostPath(contentLinkTarget)}#installation`,
    };
    const contentLinkSourceDetailPath = path.join(
      DIST_DIR,
      'data',
      'patches',
      contentLinkSource.game,
      `${contentLinkSource.slug}.json`
    );
    const originalSourceDetail = fs.readFileSync(contentLinkSourceDetailPath, 'utf8');
    const injectedSourceDetail = JSON.parse(originalSourceDetail);
    assert.equal(
      typeof injectedSourceDetail.installation,
      'string',
      'Fixture source detail needs an installation body'
    );
    injectedSourceDetail.installation = `${injectedSourceDetail.installation}\n\n[한글화 모드 설치](${contentLink.href})`;
    fs.writeFileSync(contentLinkSourceDetailPath, JSON.stringify(injectedSourceDetail));
    try {
      const contentLinkPath = patchPostAddress(contentLink.target);
      const contentLinkSourcePath = patchPostAddress(contentLink.source);
      const contentLinkHash = contentLink.hash ? `#${contentLink.hash}` : '';
      const contentLinkHrefLiteral = JSON.stringify(contentLink.href);
      console.log(
        `  Content link: ${contentLink.source.key} -> ${contentLinkPath}${contentLinkHash}`
      );
      const countPageTargets = async () => {
        const res = await fetch(`http://127.0.0.1:${browserPort}/json/list`);
        const list = await res.json();
        return list.filter((target) => target.type === 'page').length;
      };

      await cdp.send('Page.navigate', { url: `${baseUrl}/` });
      await waitForCondition(
        cdp,
        `document.documentElement.dataset.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
        8000,
        'index reloaded for the content link check'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${contentLink.source.key}"] button[aria-controls]').click()`
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${contentLink.source.key}"]')?.getAttribute('data-expanded') === 'true'`,
        3000,
        'content link source expanded'
      );
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('[data-patch-panel="${patchPanelId(contentLink.source.game, contentLink.source.slug)}"] [data-patch-tabs]'))`,
        5000,
        'content link source tabs rendered'
      );
      await cdp.eval(`(() => {
        const panel = document.querySelector('[data-patch-panel="${patchPanelId(contentLink.source.game, contentLink.source.slug)}"]');
        const tab = [...panel.querySelectorAll('[data-patch-tabs] button')].find(
          (button) => button.textContent.trim() === '설치 방법'
        );
        tab.click();
      })()`);
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-panel="${patchPanelId(contentLink.source.game, contentLink.source.slug)}"] [data-patch-tabs]')?.getAttribute('data-active-tab') === 'installation'`,
        3000,
        'content link source installation tab'
      );
      await waitForCondition(
        cdp,
        `(() => {
          const section = document.querySelector('[data-patch-panel="${patchPanelId(contentLink.source.game, contentLink.source.slug)}"] [data-tab-section="installation"]');
          return Boolean(section && [...section.querySelectorAll('a[href^="/games/"]')].some(
            (anchor) => anchor.getAttribute('href') === ${contentLinkHrefLiteral}
          ));
        })()`,
        8000,
        'content patch link rendered'
      );

      // Let the panel's grid transition and webfonts settle before capturing the
      // click point, otherwise the anchor can still move under the pointer.
      await cdp.eval('document.fonts.ready.then(() => true)');
      await new Promise((r) => setTimeout(r, 360));
      const contentLinkProbe = await cdp.eval(`(() => new Promise((resolve) => {
        const section = document.querySelector('[data-patch-panel="${patchPanelId(contentLink.source.game, contentLink.source.slug)}"] [data-tab-section="installation"]');
        const anchor = [...section.querySelectorAll('a[href^="/games/"]')].find(
          (candidate) => candidate.getAttribute('href') === ${contentLinkHrefLiteral}
        );
        anchor.scrollIntoView({ block: 'center', inline: 'nearest' });
        requestAnimationFrame(() => {
          const rect = anchor.getBoundingClientRect();
          const x = Math.round(rect.left + rect.width / 2);
          const y = Math.round(rect.top + rect.height / 2);
          const hit = document.elementFromPoint(x, y);
          resolve({
            href: anchor.getAttribute('href'),
            target: anchor.getAttribute('target'),
            rel: anchor.getAttribute('rel'),
            icon: Boolean(anchor.querySelector('svg')),
            x,
            y,
            hitAnchor: Boolean(hit && (hit === anchor || anchor.contains(hit))),
          });
        });
      }))()`);
      assert.equal(contentLinkProbe.href, contentLink.href, 'In-content patch link must keep its href');
      assert.equal(
        contentLinkProbe.hitAnchor,
        true,
        'Content link must be the topmost element at its click point'
      );
      assert.equal(contentLinkProbe.target, null, 'In-content patch link must not open a new tab');
      assert.equal(contentLinkProbe.rel, null, 'In-content patch link must not carry a new-tab rel');
      assert.equal(contentLinkProbe.icon, false, 'In-content patch link must not render the external-link icon');

      // Re-read the geometry immediately before dispatch so a late layout shift
      // cannot turn the stored point into a click on a neighbouring control.
      const contentLinkPoint = await cdp.eval(`(() => {
        const section = document.querySelector('[data-patch-panel="${patchPanelId(contentLink.source.game, contentLink.source.slug)}"] [data-tab-section="installation"]');
        const anchor = [...section.querySelectorAll('a[href^="/games/"]')].find(
          (candidate) => candidate.getAttribute('href') === ${contentLinkHrefLiteral}
        );
        const rect = anchor.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const hit = document.elementFromPoint(x, y);
        return { x, y, hitAnchor: Boolean(hit && (hit === anchor || anchor.contains(hit))) };
      })()`);
      assert.equal(
        contentLinkPoint.hitAnchor,
        true,
        'Content link must be the topmost element immediately before the click'
      );

      const pageTargetsBeforeLink = await countPageTargets();
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: contentLinkPoint.x,
        y: contentLinkPoint.y,
        button: 'left',
        clickCount: 1,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: contentLinkPoint.x,
        y: contentLinkPoint.y,
        button: 'left',
        clickCount: 1,
      });
      await waitForCondition(
        cdp,
        `window.location.pathname === ${JSON.stringify(contentLinkPath)} && window.location.hash === ${JSON.stringify(contentLinkHash)}`,
        5000,
        'content link pushed the target path and hash in place'
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${contentLink.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'content link expanded the target entry'
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${contentLink.source.key}"]')?.getAttribute('data-expanded') === 'false'`,
        3000,
        'content link collapsed the source entry'
      );
      await waitForCondition(
        cdp,
        `(() => {
          const panel = document.querySelector('[data-patch-panel="${patchPanelId(contentLink.target.game, contentLink.target.slug)}"]');
          return Boolean(panel && panel.textContent.trim().length > 20);
        })()`,
        8000,
        'content link target detail rendered'
      );
      if (contentLink.hash) {
        await waitForCondition(
          cdp,
          `document.querySelector('[data-patch-panel="${patchPanelId(contentLink.target.game, contentLink.target.slug)}"] [data-patch-tabs]')?.getAttribute('data-active-tab') === ${JSON.stringify(contentLink.hash)}`,
          3000,
          'content link activated the target tab'
        );
      }
      await settlePlacement('content link reveal');
      const contentLinkState = await cdp.eval(`(() => {
        const target = document.querySelector('[data-patch-item="${contentLink.key}"]');
        const toggle = target.querySelector('[data-patch-row] button[aria-controls][aria-expanded]');
        const rect = target.getBoundingClientRect();
        return {
          top: rect.top,
          viewport: window.innerHeight,
          focused: document.activeElement === toggle,
          dimmed: target.querySelector('[data-patch-row]').getAttribute('data-dimmed'),
          expanded: target.getAttribute('data-expanded'),
        };
      })()`);
      assert.equal(pageTargetsBeforeLink, await countPageTargets(), 'Content link must not open a new tab');
      assert.equal(contentLinkState.expanded, 'true', 'Content link target must stay expanded');
      assert.equal(contentLinkState.dimmed, 'false', 'Content link target must stay undimmed');
      assert.equal(contentLinkState.focused, true, 'Content link must move focus to the target toggle');
      assert.ok(
        contentLinkState.top >= 0 && contentLinkState.top < contentLinkState.viewport,
        `Content link target must be visible, got top ${contentLinkState.top}`
      );
      const contentLinkGroup = CONTENT.groups.find((group) =>
        group.patches.some((patch) => patch.key === contentLink.key)
      );
      const contentLinkIndex =
        contentLinkGroup?.patches.findIndex((patch) => patch.key === contentLink.key) ?? -1;
      if (contentLinkIndex > 0) {
        const previousRow = contentLinkGroup.patches[contentLinkIndex - 1];
        assertTitleAboveSelected(
          await scrollProbe(previousRow.key, contentLink.key),
          'Content link reveal',
          [22, 26],
          previousRow.title
        );
      } else {
        assert.ok(
          Math.abs(contentLinkState.top - 96) <= 2,
          `Content link must reveal a group-first target at 96px, got ${contentLinkState.top.toFixed(1)}`
        );
      }

      // The link navigation is a single pushState entry: back restores the source
      // post, forward restores the target.
      await cdp.eval('window.history.back()');
      await waitForCondition(
        cdp,
        `window.location.pathname === ${JSON.stringify(
          contentLinkSourcePath
        )} && window.location.hash === '#installation' && document.querySelector('[data-patch-item="${contentLink.source.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'content link back restored the source post'
      );
      if (contentLink.hash) {
        await waitForCondition(
          cdp,
          `document.querySelector('[data-patch-panel="${patchPanelId(contentLink.target.game, contentLink.target.slug)}"] [data-patch-tabs]')?.getAttribute('data-active-tab') === 'description'`,
          3000,
          'content link target tab reset while collapsed'
        );
      }
      await cdp.eval('window.history.forward()');
      await waitForCondition(
        cdp,
        `window.location.pathname === ${JSON.stringify(contentLinkPath)} && window.location.hash === ${JSON.stringify(contentLinkHash)} && document.querySelector('[data-patch-item="${contentLink.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'content link forward restored the target post'
      );
      if (contentLink.hash) {
        await waitForCondition(
          cdp,
          `document.querySelector('[data-patch-panel="${patchPanelId(contentLink.target.game, contentLink.target.slug)}"] [data-patch-tabs]')?.getAttribute('data-active-tab') === ${JSON.stringify(contentLink.hash)}`,
          3000,
          'content link forward restored the target tab'
        );
      }
    } finally {
      fs.writeFileSync(contentLinkSourceDetailPath, originalSourceDetail);
    }

    // /games/<title> focus route: scroll to the game and dim every other game.
    if (CONTENT.groups.length > 1) {
      // The mobile phase leaves touch emulation on; hover restore needs a mouse.
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      // Record every scrollIntoView call so the deep link cannot regress to an
      // animated or missing alignment without the gate noticing.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const original = Element.prototype.scrollIntoView;
          window.__scrollCalls = [];
          Element.prototype.scrollIntoView = function (options) {
            window.__scrollCalls.push(
              options && typeof options === 'object'
                ? { block: options.block, behavior: options.behavior }
                : { arg: String(options) }
            );
            return original.call(this, options);
          };
        })();`,
      });
      // Prefer a non-first group so the focused card still has a predecessor.
      // The spotlight file-menu check below needs a row with >=2 files, so pick
      // the first non-first group that declares one instead of assuming index 1.
      const focusIndex = CONTENT.groups.length > 2
        ? Math.max(
            1,
            CONTENT.groups.findIndex(
              (group, index) =>
                index > 0 && group.patches.some((patch) => patch.files.length >= 2)
            )
          )
        : 0;
      const focusGroup = CONTENT.groups[focusIndex];
      const focusSegment = requireGameSegment(focusGroup.title);
      const focusPath = `/games/${encodeURIComponent(focusSegment)}/`;
      const focusPathDecoded = `/games/${focusSegment}/`;
      const focusGroupExpr = `document.querySelector('[data-game-group="${focusGroup.id}"]')`;
      const spotlightSettledExpr = (id) => `(() => {
        const scrim = document.querySelector('[data-game-scrim]');
        if (!scrim || scrim.dataset.active !== 'true') return false;
        if (Math.abs(parseFloat(getComputedStyle(scrim).opacity) - 1) > 0.01) return false;
        const focused = document.querySelector('[data-game-group="${id}"]');
        if (!focused) return false;
        const groups = [...document.querySelectorAll('[data-game-group]')];
        return groups.every((el) => Math.abs(parseFloat(getComputedStyle(el).opacity) - 1) < 0.01)
          && groups.every((el) => el.getAttribute('data-game-group-dimmed') === (el === focused ? 'false' : 'true'))
          && getComputedStyle(focused).zIndex === '20'
          && getComputedStyle(focused).backgroundColor === 'rgb(255, 255, 255)';
      })()`;
      const settledFocusExpr = spotlightSettledExpr(focusGroup.id);

      const missingGame = await fetch(
        `${baseUrl}/games/${encodeURIComponent('없는-게임')}/`
      );
      assert.equal(missingGame.status, 404, 'Unknown /games route must 404');

      const detailFetchesBeforeGameRoute = detailRequests.size;
      await cdp.send('Page.navigate', { url: `${baseUrl}${focusPath}` });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
        8000,
        'game focus page hydrated'
      );
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          focusPathDecoded.normalize('NFC')
        )}`,
        3000,
        'game focus page kept its route'
      );
      assert.equal(
        detailRequests.size,
        detailFetchesBeforeGameRoute,
        'Game focus page must not fetch patch detail'
      );
      assert.equal(
        await cdp.eval('document.title'),
        `${focusGroup.title} | K-Patch`,
        'Hydrated game page must keep its game title'
      );

      await waitForCondition(
        cdp,
        `(() => {
          const section = ${focusGroupExpr};
          if (!section) return false;
          const margin = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
          const docTop = section.getBoundingClientRect().top + window.scrollY;
          const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const expectedScroll = Math.min(Math.max(0, docTop - margin), maxScroll);
          return maxScroll > 0 && Math.abs(window.scrollY - expectedScroll) <= 1.5;
        })()`,
        5000,
        'game focus page scrolled to the focused section'
      );
      const scrollState = await cdp.eval(`(() => {
        const section = ${focusGroupExpr};
        return {
          scrollY: window.scrollY,
          top: section.getBoundingClientRect().top,
          margin: parseFloat(getComputedStyle(section).scrollMarginTop) || 0,
        };
      })()`);
      assert.ok(scrollState.scrollY > 0, 'Game focus page must scroll past the top');
      assert.ok(
        Math.abs(scrollState.top - scrollState.margin) <= 1.5,
        `Focused game must align below its scroll margin, got ${scrollState.top}px`
      );
      const gameScrollCalls = await cdp.eval('window.__scrollCalls || []');
      assert.ok(
        gameScrollCalls.some(
          (call) => call.block === 'start' && call.behavior === 'instant'
        ),
        `Game focus must align instantly, got ${JSON.stringify(gameScrollCalls)}`
      );

      // A reader scroll must survive the bounded font wait and any late swap.
      await cdp.eval('window.scrollBy(0, 240)');
      const readerScrollY = await cdp.eval('window.scrollY');
      await new Promise((resolve) => setTimeout(resolve, 2300));
      assert.equal(
        await cdp.eval('window.scrollY'),
        readerScrollY,
        'Late font correction must not fight a reader scroll'
      );
      await cdp.eval(`${focusGroupExpr}.scrollIntoView({ block: 'start' })`);

      await waitForCondition(cdp, settledFocusExpr, 2500, 'game focus spotlight settled');

      const scrimState = await cdp.eval(`(() => {
        const scrim = document.querySelector('[data-game-scrim]');
        const rect = scrim.getBoundingClientRect();
        const cs = getComputedStyle(scrim);
        return {
          count: document.querySelectorAll('[data-game-scrim]').length,
          active: scrim.dataset.active,
          position: cs.position,
          zIndex: cs.zIndex,
          pointerEvents: cs.pointerEvents,
          background: cs.backgroundColor,
          opacity: parseFloat(cs.opacity),
          transitionProperty: cs.transitionProperty,
          transitionDuration: cs.transitionDuration,
          rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
          viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
        };
      })()`);
      assert.equal(scrimState.count, 1, 'Exactly one scrim must exist');
      assert.equal(scrimState.active, 'true', 'Scrim must be active while the focused row is on screen');
      assert.equal(scrimState.position, 'fixed', `Scrim must be fixed, got ${scrimState.position}`);
      assert.equal(scrimState.zIndex, '10', `Scrim z-index must stay 10, got ${scrimState.zIndex}`);
      assert.equal(scrimState.pointerEvents, 'none', 'Scrim must not block clicks');
      assert.ok(
        Math.abs(scrimState.opacity - 1) < 0.01,
        `Scrim must reach full strength, got ${scrimState.opacity}`
      );
      assert.ok(
        Math.abs(scrimState.rect.top) <= 1 && Math.abs(scrimState.rect.left) <= 1,
        'Scrim must start at the viewport origin'
      );
      assert.ok(
        Math.abs(scrimState.rect.width - scrimState.viewport.width) <= 1,
        'Scrim must cover the viewport width'
      );
      assert.ok(
        Math.abs(scrimState.rect.height - scrimState.viewport.height) <= 1,
        'Scrim must cover the viewport height'
      );
      const scrimAlpha = Number(
        (scrimState.background.match(/rgba?\(([^)]+)\)/)?.[1] || '')
          .split(',')
          .map((part) => part.trim())[3] ?? '1'
      );
      assert.ok(
        Math.abs(scrimAlpha - 0.3) < 0.005,
        `Scrim must stay a slight 0.3 darkening, got ${scrimState.background}`
      );
      assert.ok(
        scrimState.transitionProperty.includes('opacity'),
        `Scrim transition must target opacity, got ${scrimState.transitionProperty}`
      );
      assert.equal(
        scrimState.transitionDuration,
        '0.2s',
        `Scrim transition must run 200ms, got ${scrimState.transitionDuration}`
      );

      const spotlightState = await cdp.eval(`(() => {
        const focusId = ${JSON.stringify(focusGroup.id)};
        return [...document.querySelectorAll('[data-game-group]')].map((el) => ({
          id: el.getAttribute('data-game-group'),
          dimmed: el.getAttribute('data-game-group-dimmed'),
          opacity: parseFloat(getComputedStyle(el).opacity),
          zIndex: getComputedStyle(el).zIndex,
          background: getComputedStyle(el).backgroundColor,
          gameFocus: el.getAttribute('data-game-focus'),
          radius: getComputedStyle(el).borderTopLeftRadius,
          radiusTopRight: getComputedStyle(el).borderTopRightRadius,
          radiusBottomLeft: getComputedStyle(el).borderBottomLeftRadius,
          radiusBottomRight: getComputedStyle(el).borderBottomRightRadius,
          paddingLeft: getComputedStyle(el).paddingLeft,
          paddingRight: getComputedStyle(el).paddingRight,
          paddingTop: getComputedStyle(el).paddingTop,
          paddingBottom: getComputedStyle(el).paddingBottom,
          borderTopWidth: getComputedStyle(el).borderTopWidth,
          borderTopColor: getComputedStyle(el).borderTopColor,
          borderBottomColor: getComputedStyle(el).borderBottomColor,
          borderBottomWidth: getComputedStyle(el).borderBottomWidth,
          marginTop: getComputedStyle(el).marginTop,
          marginBottom: getComputedStyle(el).marginBottom,
          marginLeft: getComputedStyle(el).marginLeft,
          marginRight: getComputedStyle(el).marginRight,
          overflowX: getComputedStyle(el).overflowX,
          overflowY: getComputedStyle(el).overflowY,
          clipPath: getComputedStyle(el).clipPath,
          boxShadow: getComputedStyle(el).boxShadow,
          rows: [...el.querySelectorAll('[data-patch-row]')].map((row) => ({
            dimmed: row.getAttribute('data-dimmed'),
            opacity: parseFloat(getComputedStyle(row).opacity),
          })),
        }));
      })()`);
      assert.deepEqual(
        spotlightState.filter((entry) => entry.dimmed === 'false').map((entry) => entry.id),
        [focusGroup.id],
        'Exactly the focused game must stay bright'
      );
      const focusStateIndex = spotlightState.findIndex(
        (entry) => entry.id === focusGroup.id
      );
      const predecessor =
        focusStateIndex > 0 ? spotlightState[focusStateIndex - 1] : null;
      assert.ok(
        spotlightState
          .filter(
            (entry) =>
              entry.id !== focusGroup.id && entry.id !== predecessor?.id
          )
          .every(
            (entry) =>
              entry.dimmed === 'true' &&
              Math.abs(entry.opacity - 1) < 0.01 &&
              entry.zIndex === 'auto' &&
              entry.background === 'rgba(0, 0, 0, 0)' &&
              entry.gameFocus === 'false' &&
              entry.radius === '0px' &&
              entry.paddingLeft === '0px' &&
              entry.paddingRight === '0px' &&
              entry.marginLeft === '0px' &&
              entry.marginRight === '0px' &&
              entry.borderTopWidth === '0px' &&
              entry.borderBottomColor !== 'rgba(0, 0, 0, 0)'
          ),
        'Every other game must sit under the scrim without the focus card chrome'
      );
      if (predecessor) {
        assert.equal(
          predecessor.gameFocus,
          'false',
          'The row above the card must not carry the card marker'
        );
        assert.equal(predecessor.radius, '0px', 'The row above the card must stay flat');
        assert.equal(
          predecessor.borderBottomColor,
          'rgba(0, 0, 0, 0)',
          'The divider above the card must not notch its rounded top'
        );
      }
      const focusedSpotlight = spotlightState.find((entry) => entry.id === focusGroup.id);
      assert.equal(
        focusedSpotlight.zIndex,
        '20',
        `Focused game must sit above the scrim, got z ${focusedSpotlight.zIndex}`
      );
      assert.equal(
        focusedSpotlight.background,
        'rgb(255, 255, 255)',
        'Focused game must be opaque above the scrim'
      );
      assert.equal(focusedSpotlight.gameFocus, 'true', 'Focused game must carry the focus-card marker');
      assert.equal(
        focusedSpotlight.radius,
        '16px',
        `Focused game must be a rounded card, got ${focusedSpotlight.radius}`
      );
      for (const corner of ['radiusTopRight', 'radiusBottomLeft', 'radiusBottomRight']) {
        assert.equal(
          focusedSpotlight[corner],
          '16px',
          `Every card corner must be rounded, got ${corner}=${focusedSpotlight[corner]}`
        );
      }
      assert.equal(focusedSpotlight.paddingLeft, '0px', 'The card content must align with the list edge');
      assert.equal(focusedSpotlight.paddingRight, '0px', 'The card must not shrink its content');
      assert.equal(focusedSpotlight.paddingTop, '32px', 'Focused card vertical padding must stay py-8');
      assert.equal(focusedSpotlight.paddingBottom, '32px', 'Focused card vertical padding must stay py-8');
      assert.equal(focusedSpotlight.marginLeft, '0px', 'The card must keep the list box');
      assert.equal(focusedSpotlight.marginRight, '0px', 'The card must keep the list box');
      assert.equal(focusedSpotlight.borderTopWidth, '0px', 'The card must not add a top border');
      assert.equal(
        focusedSpotlight.borderBottomColor,
        'rgba(0, 0, 0, 0)',
        'The card must hide the list divider'
      );
      assert.equal(
        focusedSpotlight.borderBottomWidth,
        '1px',
        'The hidden divider must keep its 1px slot'
      );
      assert.equal(focusedSpotlight.marginTop, '0px', 'Focused card must not add a margin');
      assert.equal(focusedSpotlight.marginBottom, '0px', 'Focused card must not add a margin');
      assert.equal(focusedSpotlight.overflowX, 'visible', 'Focused card must not clip its dropdown');
      assert.equal(focusedSpotlight.overflowY, 'visible', 'Focused card must not clip its dropdown');
      assert.equal(focusedSpotlight.clipPath, 'none', 'Focused card must not clip its dropdown');
      assert.ok(
        focusedSpotlight.boxShadow.includes('rgb(255, 255, 255)') &&
          focusedSpotlight.boxShadow.includes('12px'),
        `Focused card must carry the 12px white separation ring, got ${focusedSpotlight.boxShadow}`
      );
      const cardGeometry = await cdp.eval(`(() => {
        const main = document.querySelector('main');
        const section = ${focusGroupExpr};
        const mainStyle = getComputedStyle(main);
        const mainRect = main.getBoundingClientRect();
        const contentLeft = mainRect.left + parseFloat(mainStyle.paddingLeft);
        const contentRight = mainRect.right - parseFloat(mainStyle.paddingRight);
        const rect = section.getBoundingClientRect();
        return {
          leftGap: rect.left - contentLeft,
          rightGap: contentRight - rect.right,
          width: rect.width,
          contentWidth: contentRight - contentLeft,
          thumbWidth: section.querySelector('[data-game-thumbnail]').getBoundingClientRect().width,
        };
      })()`);
      assert.ok(
        Math.abs(cardGeometry.leftGap) <= 1,
        `The card must keep the list edge, got ${cardGeometry.leftGap}`
      );
      assert.ok(
        Math.abs(cardGeometry.rightGap) <= 1,
        `The card must keep the list right edge, got ${cardGeometry.rightGap}`
      );
      assert.ok(
        Math.abs(cardGeometry.width - cardGeometry.contentWidth) <= 1,
        `The card must keep the list width, got ${cardGeometry.width} vs ${cardGeometry.contentWidth}`
      );
      assert.equal(
        Math.round(cardGeometry.thumbWidth),
        230,
        'The desktop card must keep the 230px thumbnail column'
      );
      assert.ok(
        spotlightState.every((entry) =>
          entry.rows.every((row) => row.dimmed === 'false')
        ),
        'Game focus must not dim patch rows'
      );

      // The scrim's fixed/stacking behaviour depends on no ancestor creating a
      // containing block or stacking context; computed z-index alone cannot see that.
      const stackingBlockers = await cdp.eval(`(() => {
        const blockers = [];
        const check = (node, label) => {
          for (let el = node.parentElement; el && el !== document.documentElement; el = el.parentElement) {
            const cs = getComputedStyle(el);
            const contain = cs.contain.split(' ');
            const willChange = cs.willChange.split(',').map((value) => value.trim());
            if (
              (cs.position !== 'static' && cs.zIndex !== 'auto') ||
              cs.transform !== 'none' ||
              cs.filter !== 'none' ||
              cs.perspective !== 'none' ||
              cs.isolation === 'isolate' ||
              parseFloat(cs.opacity) < 1 ||
              cs.mixBlendMode !== 'normal' ||
              cs.backdropFilter !== 'none' ||
              cs.clipPath !== 'none' ||
              cs.maskImage !== 'none' ||
              cs.translate !== 'none' ||
              cs.rotate !== 'none' ||
              cs.scale !== 'none' ||
              cs.containerType !== 'normal' ||
              cs.contentVisibility !== 'visible' ||
              contain.some((value) => ['paint', 'layout', 'strict', 'content'].includes(value)) ||
              willChange.some((value) => ['transform', 'filter', 'opacity', 'perspective'].includes(value))
            ) {
              blockers.push(label + ':' + el.tagName);
            }
          }
        };
        check(document.querySelector('[data-game-scrim]'), 'scrim');
        check(document.querySelector('[data-game-group="${focusGroup.id}"]'), 'focused');
        return blockers;
      })()`);
      assert.deepEqual(
        stackingBlockers,
        [],
        `No ancestor may break the scrim's fixed/stacking contract: ${stackingBlockers.join(', ')}`
      );

      // A file menu opened under the scrim keeps its section above the focused row.
      const focusedMenuPatch = focusGroup.patches.find(
        (patch) => patch.files.length >= 2
      );
      assert.ok(
        focusedMenuPatch,
        'Spotlight needs the focused section to declare a >=2-file menu patch'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${focusedMenuPatch.key}"] button[aria-haspopup="menu"]').scrollIntoView({ block: 'center' })`
      );
      await cdp.eval(
        `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${focusedMenuPatch.key}"] button[aria-haspopup="menu"]').click()`
      );
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('[data-patch-item="${focusedMenuPatch.key}"] [role="menu"]'))`,
        2000,
        'file menu opened under the spotlight'
      );
      const focusedMenuState = await cdp.eval(`(() => {
        const section = ${focusGroupExpr};
        const menu = document.querySelector('[data-patch-item="${focusedMenuPatch.key}"] [role="menu"]');
        const rect = menu.getBoundingClientRect();
        const hit = document.elementFromPoint(
          Math.round(rect.left + rect.width / 2),
          Math.round(rect.top + rect.height / 2)
        );
        return {
          zIndex: getComputedStyle(section).zIndex,
          background: getComputedStyle(section).backgroundColor,
          radius: getComputedStyle(section).borderTopLeftRadius,
          menuVisible: rect.width > 0 && rect.height > 0,
          hitInside: Boolean(hit && (menu.contains(hit) || hit === menu)),
        };
      })()`);
      assert.equal(
        focusedMenuState.zIndex,
        '40',
        `A menu-open focused section must clear the focus lift, got ${focusedMenuState.zIndex}`
      );
      assert.equal(focusedMenuState.radius, '16px', 'The focused card keeps its rounded surface');
      assert.equal(
        focusedMenuState.background,
        'rgb(255, 255, 255)',
        'A menu-open focused section must be opaque above the scrim'
      );
      assert.equal(focusedMenuState.menuVisible, true, 'The focused menu must be laid out');
      assert.equal(
        focusedMenuState.hitInside,
        true,
        'The focused menu must stay hit-testable above the scrim'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${focusedMenuPatch.key}"] button[aria-haspopup="menu"]').click()`
      );
      await waitForCondition(
        cdp,
        `!document.querySelector('[data-patch-item="${focusedMenuPatch.key}"] [role="menu"]')`,
        2000,
        'file menu closed after the spotlight check'
      );

      // The case the scoped rule exists for: a menu opened on a *dimmed* section
      // must still clear the focused row's z-20.
      const dimmedMenuGroup = CONTENT.groups.find(
        (group) =>
          group.id !== focusGroup.id &&
          group.patches.some((patch) => patch.files.length >= 2)
      );
      const dimmedMenuPatch = dimmedMenuGroup?.patches.find(
        (patch) => patch.files.length >= 2
      );
      assert.ok(
        dimmedMenuGroup && dimmedMenuPatch,
        'Spotlight needs a dimmed section to declare a >=2-file menu patch'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${dimmedMenuPatch.key}"] button[aria-haspopup="menu"]').click()`
      );
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('[data-patch-item="${dimmedMenuPatch.key}"] [role="menu"]'))`,
        2000,
        'dimmed file menu opened under the spotlight'
      );
      const dimmedMenuState = await cdp.eval(`(() => {
        const section = document.querySelector('[data-game-group="${dimmedMenuGroup.id}"]');
        return {
          zIndex: getComputedStyle(section).zIndex,
          background: getComputedStyle(section).backgroundColor,
          radius: getComputedStyle(section).borderTopLeftRadius,
        };
      })()`);
      assert.equal(
        dimmedMenuState.zIndex,
        '40',
        `A dimmed menu-open section must clear the focused row, got ${dimmedMenuState.zIndex}`
      );
      assert.equal(dimmedMenuState.radius, '0px', 'A dimmed menu-open section must stay flat, not a card');
      assert.equal(
        dimmedMenuState.background,
        'rgb(255, 255, 255)',
        'A dimmed menu-open section must be opaque above the scrim'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${dimmedMenuPatch.key}"] button[aria-haspopup="menu"]').click()`
      );
      await waitForCondition(
        cdp,
        `!document.querySelector('[data-patch-item="${dimmedMenuPatch.key}"] [role="menu"]')`,
        2000,
        'dimmed file menu closed after the spotlight check'
      );

      // The scrim is viewport-fixed: scrolling must not move its rect.
      const sectionTopBefore = await cdp.eval(
        `${focusGroupExpr}.getBoundingClientRect().top`
      );
      await cdp.eval('window.scrollBy(0, 120)');
      const scrimAfterScroll = await cdp.eval(`(() => {
        const rect = document.querySelector('[data-game-scrim]').getBoundingClientRect();
        return {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height,
          iw: document.documentElement.clientWidth,
          ih: document.documentElement.clientHeight,
          sectionTop: ${focusGroupExpr}.getBoundingClientRect().top,
        };
      })()`);
      assert.ok(
        Math.abs(scrimAfterScroll.sectionTop - (sectionTopBefore - 120)) <= 2,
        'The page must actually scroll'
      );
      assert.ok(
        Math.abs(scrimAfterScroll.top) <= 1 &&
          Math.abs(scrimAfterScroll.left) <= 1 &&
          Math.abs(scrimAfterScroll.width - scrimAfterScroll.iw) <= 1 &&
          Math.abs(scrimAfterScroll.height - scrimAfterScroll.ih) <= 1,
        'The scrim must stay pinned to the viewport while scrolling'
      );

      // Scrolling the focused row fully away releases the spotlight.
      const scrollAway = await cdp.eval(`(() => {
        const section = ${focusGroupExpr};
        const bottom = section.getBoundingClientRect().bottom + window.scrollY;
        const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        const target = Math.min(bottom + 60, maxScroll);
        window.scrollTo(0, target);
        return { target, scrollY: window.scrollY };
      })()`);
      assert.ok(
        Math.abs(scrollAway.scrollY - scrollAway.target) <= 1,
        `The scroll-away case must reach its clamped target, got ${scrollAway.scrollY} vs ${scrollAway.target}`
      );
      assert.equal(
        await cdp.eval(`${focusGroupExpr}.getBoundingClientRect().bottom < 0`),
        true,
        'The focused row must be fully out of view before the release assertion'
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-game-scrim]').dataset.active === 'false'`,
        2500,
        'scrim releases when the focused row leaves the viewport'
      );
      await waitForCondition(
        cdp,
        `Math.abs(parseFloat(getComputedStyle(document.querySelector('[data-game-scrim]')).opacity)) < 0.01`,
        1500,
        'scrim fades out when the focused row leaves'
      );
      await cdp.eval(`${focusGroupExpr}.scrollIntoView({ block: 'start' })`);
      await waitForCondition(
        cdp,
        settledFocusExpr,
        3000,
        'spotlight returns when the focused row is back'
      );

      // The spotlight only stays while the card overlaps the central 20% of the
      // viewport (the 40%/60% lines).
      const focusBox = await cdp.eval(`(() => {
        const rect = ${focusGroupExpr}.getBoundingClientRect();
        return {
          docTop: rect.top + window.scrollY,
          height: rect.height,
          viewport: window.innerHeight,
        };
      })()`);
      const centralTop = focusBox.viewport * 0.4;
      // The boundary case only means something for a card tall enough to leave the
      // band while still on screen; short cards are covered by the fallback above.
      assert.ok(
        focusBox.height > centralTop + 4,
        `The 40%/60% boundary fixture is too short to prove a band release: ${JSON.stringify(focusBox)}`
      );
      const bottomDoc = focusBox.docTop + focusBox.height;
      await cdp.eval(`window.scrollTo(0, ${Math.max(0, bottomDoc - centralTop - 4)})`);
      await waitForCondition(
        cdp,
        `document.querySelector('[data-game-scrim]').dataset.active === 'true'`,
        2500,
        'scrim stays while the card overlaps the central 20%'
      );
      await cdp.eval(`window.scrollTo(0, ${Math.max(0, bottomDoc - centralTop + 4)})`);
      await waitForCondition(
        cdp,
        `document.querySelector('[data-game-scrim]').dataset.active === 'false'`,
        2500,
        'scrim releases past the 40%/60% lines'
      );
      await cdp.eval(`${focusGroupExpr}.scrollIntoView({ block: 'start' })`);
      await waitForCondition(
        cdp,
        settledFocusExpr,
        3000,
        'spotlight returns after the center-band boundary test'
      );

      // A short game card settles above the 40% line, so the band observer alone
      // would leave it without a spotlight. It must keep the scrim. The shortest
      // card that can actually align above the band is found at runtime, because
      // the last section can be clamped short of its scroll margin.
      const groupBoxes = await cdp.eval(
        `[...document.querySelectorAll('[data-game-group]')].map((el) => ({
          id: el.dataset.gameGroup,
          h: Math.round(el.getBoundingClientRect().height),
        }))`
      );
      let shortCase = null;
      for (const candidate of [...groupBoxes].sort((a, b) => a.h - b.h)) {
        const group = CONTENT.groups.find((entry) => entry.id === candidate.id);
        if (!group) continue;
        const shortPath = buildGamePath(group.title);
        await cdp.send('Page.navigate', { url: `${baseUrl}${shortPath}` });
        await waitForCondition(
          cdp,
          `document.documentElement?.dataset?.hydrated === '1' && document.querySelector('[data-game-group="${candidate.id}"]') !== null`,
          8000,
          `short game page hydrated: ${candidate.id}`
        );
        await waitForCondition(
          cdp,
          `(() => {
            const el = document.querySelector('[data-game-group="${candidate.id}"]');
            if (!el) return false;
            const margin = parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
            const aligned = Math.abs(el.getBoundingClientRect().top - margin) <= 1.5;
            const clamped = window.scrollY >= document.documentElement.scrollHeight - window.innerHeight - 1;
            return aligned || clamped;
          })()`,
          3000,
          `short game aligned or clamped: ${candidate.id}`
        );
        const measure = () =>
          cdp.eval(`(() => {
            const section = document.querySelector('[data-game-group="${candidate.id}"]');
            const rect = section.getBoundingClientRect();
            const scrim = document.querySelector('[data-game-scrim]');
            return {
              top: Math.round(rect.top),
              bottom: Math.round(rect.bottom),
              bandTop: Math.round(window.innerHeight * 0.4),
              rawBottom: rect.bottom,
              rawBandTop: window.innerHeight * 0.4,
              active: scrim.dataset.active,
              opacity: Number(getComputedStyle(scrim).opacity),
              zIndex: getComputedStyle(section).zIndex,
            };
          })()`);
        let box = await measure();
        if (box.rawBottom < box.rawBandTop) {
          await waitForCondition(
            cdp,
            `(() => {
              const scrim = document.querySelector('[data-game-scrim]');
              return scrim.dataset.active === 'true' && Math.abs(parseFloat(getComputedStyle(scrim).opacity) - 1) <= 0.01;
            })()`,
            2500,
            `short game scrim stays on: ${candidate.id}`
          );
          box = await measure();
          shortCase = { id: candidate.id, box };
          break;
        }
      }
      assert.ok(
        shortCase,
        `No game card settles above the 40% line, so the short-card fallback is unproven: ${JSON.stringify(groupBoxes)}`
      );
      assert.equal(shortCase.box.active, 'true', `A short game card must keep the scrim: ${shortCase.id}`);
      assert.ok(
        Math.abs(shortCase.box.opacity - 1) <= 0.01,
        `Short game scrim must be fully opaque, got ${shortCase.box.opacity}`
      );
      assert.equal(
        shortCase.box.zIndex,
        '20',
        `The short focused card must stay above the scrim: ${shortCase.id}`
      );

      // The fallback must not keep the page dark forever: once the short card is
      // scrolled away the scrim has to release like the tall-card case.
      await cdp.eval(`window.scrollTo(0, document.documentElement.scrollHeight)`);
      await waitForCondition(
        cdp,
        `document.querySelector('[data-game-group="${shortCase.id}"]').getBoundingClientRect().bottom < 0`,
        2500,
        `short card scrolled out of view: ${shortCase.id}`
      );
      await waitForCondition(
        cdp,
        `(() => {
          const scrim = document.querySelector('[data-game-scrim]');
          return scrim.dataset.active === 'false' && Math.abs(parseFloat(getComputedStyle(scrim).opacity)) < 0.01;
        })()`,
        2500,
        `short game scrim releases after scrolling away: ${shortCase.id}`
      );

      await cdp.send('Page.navigate', { url: `${baseUrl}${focusPath}` });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
        8000,
        'focus page hydrated after the short-game check'
      );
      await waitForCondition(cdp, settledFocusExpr, 3000, 'spotlight settled after the short-game check');

      // The scrim fades for 200ms. The focused card must stay above it for the
      // whole transition, otherwise the card is visible darkening as the scrim
      // disappears.
      await waitScrollStable();
      const flashFrames = await cdp.eval(`(() => new Promise((resolve) => {
        const scrim = document.querySelector('[data-game-scrim]');
        const focused = ${focusGroupExpr};
        const frames = [];
        const start = performance.now();
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve(frames);
        };
        const tick = () => {
          frames.push({
            t: Math.round(performance.now() - start),
            active: scrim.dataset.active,
            opacity: Number(getComputedStyle(scrim).opacity),
            z: getComputedStyle(focused).zIndex,
          });
          if (performance.now() - start < 420) requestAnimationFrame(tick);
          else finish();
        };
        // Leave the band by the card's own geometry, not a fixed scroll amount.
        const bottom = focused.getBoundingClientRect().bottom + window.scrollY;
        const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
        window.scrollTo(0, Math.min(bottom + 60, maxScroll));
        requestAnimationFrame(tick);
        setTimeout(finish, 900);
      }))()`);
      const buried = flashFrames.filter((frame) => frame.opacity > 0.02 && frame.z !== '20');
      assert.deepEqual(
        buried,
        [],
        `Focused card must stay above the fading scrim: ${JSON.stringify(buried.slice(0, 3))}`
      );
      assert.ok(
        flashFrames.some((frame) => frame.active === 'false' && frame.opacity > 0.02),
        'The fade must be sampled while the scrim is still visible'
      );
      assert.ok(
        flashFrames.some((frame) => frame.opacity <= 0.02),
        'The scrim must finish fading out within the sampled window'
      );
      await cdp.eval(`${focusGroupExpr}.scrollIntoView({ block: 'start' })`);
      await waitForCondition(cdp, settledFocusExpr, 3000, 'spotlight returns after the fade check');

      const focusPatch =
        focusGroup.patches.find((patch) => patch.kind !== 'guide') ??
        focusGroup.patches[0];
      assert.ok(focusPatch, `Game focus fixture has no patch: ${focusGroup.id}`);
      await cdp.eval(
        `document.querySelector('[data-patch-item="${focusPatch.key}"] button[aria-expanded]').click()`
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${focusPatch.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'post opened from the game focus page'
      );
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          decodedPostAddress(focusPatch)
        )}`,
        2000,
        'post URL stays on /patches'
      );
      await waitForCondition(
        cdp,
        spotlightSettledExpr,
        2500,
        'the dark focus stays while the focused game post is open'
      );
      const openCardGeometry = await cdp.eval(`(() => {
        const el = ${focusGroupExpr};
        return {
          gameFocus: el.getAttribute('data-game-focus'),
          radius: getComputedStyle(el).borderTopLeftRadius,
          paddingLeft: getComputedStyle(el).paddingLeft,
          marginLeft: getComputedStyle(el).marginLeft,
          borderTopWidth: getComputedStyle(el).borderTopWidth,
          borderBottomColor: getComputedStyle(el).borderBottomColor,
        };
      })()`);
      assert.equal(openCardGeometry.gameFocus, 'true', 'The game card must stay while its post is open');
      assert.equal(openCardGeometry.radius, '16px', 'The game card must stay rounded while its post is open');
      assert.equal(openCardGeometry.paddingLeft, '0px', 'The card inset must stay while its post is open');
      assert.equal(openCardGeometry.marginLeft, '0px', 'The card must keep floating while its post is open');
      assert.equal(openCardGeometry.borderTopWidth, '0px', 'The card must keep no border while its post is open');
      assert.equal(
        openCardGeometry.borderBottomColor,
        'rgba(0, 0, 0, 0)',
        'The card must keep the divider hidden while its post is open'
      );
      await waitForCondition(
        cdp,
        `(() => {
          const active = document.querySelector('[data-patch-item="${focusPatch.key}"] [data-patch-row]');
          return [...document.querySelectorAll('[data-patch-row]')].every((head) => {
            const group = head.closest('[data-game-group]');
            const groupDimmed = group.getAttribute('data-game-group-dimmed') === 'true';
            const opacity = parseFloat(getComputedStyle(head).opacity);
            if (head === active) return Math.abs(opacity - 1) < 0.01;
            if (groupDimmed) return Math.abs(opacity - 1) < 0.01;
            return Math.abs(opacity - 0.6) < 0.01;
          });
        })()`,
        3000,
        'post focus dim stays inside the focused card'
      );

      await cdp.eval(
        `document.querySelector('[data-patch-item="${focusPatch.key}"] button[aria-expanded]').click()`
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${focusPatch.key}"]')?.getAttribute('data-expanded') === 'false'`,
        3000,
        'post closed on the game focus page'
      );
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          focusPathDecoded.normalize('NFC')
        )}`,
        2000,
        'closing the post returns to the game route'
      );
      await waitForCondition(
        cdp,
        settledFocusExpr,
        2500,
        'game focus dim restored after closing the post'
      );
      const closedCard = await cdp.eval(`(() => {
        const el = ${focusGroupExpr};
        return {
          gameFocus: el.getAttribute('data-game-focus'),
          radius: getComputedStyle(el).borderTopLeftRadius,
          paddingLeft: getComputedStyle(el).paddingLeft,
          marginLeft: getComputedStyle(el).marginLeft,
        };
      })()`);
      assert.equal(closedCard.gameFocus, 'true', 'Closing the post keeps the card');
      assert.equal(closedCard.radius, '16px', 'Closing the post keeps the rounded card');
      assert.equal(closedCard.paddingLeft, '0px', 'Closing the post keeps the card inset');
      assert.equal(closedCard.marginLeft, '0px', 'Closing the post keeps the card floating');
      await waitForCondition(
        cdp,
        `(() => {
          const section = ${focusGroupExpr};
          if (!section) return false;
          const margin = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
          const docTop = section.getBoundingClientRect().top + window.scrollY;
          const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const expectedScroll = Math.min(Math.max(0, docTop - margin), maxScroll);
          return Math.abs(window.scrollY - expectedScroll) <= 1.5;
        })()`,
        4000,
        'closing the post re-aligns the game section'
      );

      await cdp.eval('history.back()');
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          decodedPostAddress(focusPatch)
        )}`,
        2500,
        'back returns to the post route'
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${focusPatch.key}"]')?.getAttribute('data-expanded') === 'true'`,
        3000,
        'back restores the open post'
      );
      await waitForCondition(
        cdp,
        spotlightSettledExpr,
        2500,
        'Back to the post keeps the dark focus'
      );
      const backCard = await cdp.eval(`(() => {
        const el = ${focusGroupExpr};
        return {
          gameFocus: el.getAttribute('data-game-focus'),
          radius: getComputedStyle(el).borderTopLeftRadius,
          paddingLeft: getComputedStyle(el).paddingLeft,
          marginLeft: getComputedStyle(el).marginLeft,
        };
      })()`);
      assert.equal(backCard.gameFocus, 'true', 'Back to the post keeps the game card');
      assert.equal(backCard.radius, '16px', 'Back to the post keeps the rounded card');
      assert.equal(backCard.paddingLeft, '0px', 'Back to the post keeps the card inset');
      assert.equal(backCard.marginLeft, '0px', 'Back to the post keeps the card floating');
      await cdp.eval('history.forward()');
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          focusPathDecoded.normalize('NFC')
        )}`,
        2500,
        'forward returns to the game route'
      );
      await waitForCondition(cdp, settledFocusExpr, 2500, 'forward restores the game focus dim');
      const forwardCard = await cdp.eval(`(() => {
        const el = ${focusGroupExpr};
        return {
          gameFocus: el.getAttribute('data-game-focus'),
          radius: getComputedStyle(el).borderTopLeftRadius,
          paddingLeft: getComputedStyle(el).paddingLeft,
          marginLeft: getComputedStyle(el).marginLeft,
        };
      })()`);
      assert.equal(forwardCard.gameFocus, 'true', 'Forward keeps the card');
      assert.equal(forwardCard.radius, '16px', 'Forward keeps the rounded card');
      assert.equal(forwardCard.paddingLeft, '0px', 'Forward keeps the card inset');
      assert.equal(forwardCard.marginLeft, '0px', 'Forward keeps the card floating');

      await cdp.send('Emulation.setEmulatedMedia', { media: 'print', features: [] });
      await waitForCondition(
        cdp,
        `getComputedStyle(document.querySelector('[data-game-scrim]')).display === 'none'`,
        1500,
        'print hides the scrim'
      );
      const printCard = await cdp.eval(`(() => {
        const el = ${focusGroupExpr};
        const previous = el.previousElementSibling;
        const cs = getComputedStyle(el);
        return {
          radius: cs.borderTopLeftRadius,
          paddingLeft: cs.paddingLeft,
          marginLeft: cs.marginLeft,
          borderTopWidth: cs.borderTopWidth,
          borderBottomWidth: cs.borderBottomWidth,
          borderBottomColor: cs.borderBottomColor,
          boxShadow: cs.boxShadow,
          predecessorBorder: previous ? getComputedStyle(previous).borderBottomColor : null,
        };
      })()`);
      assert.equal(printCard.radius, '0px', 'Print must flatten the focus card');
      assert.equal(printCard.paddingLeft, '0px', 'Print must drop the card inset');
      assert.equal(printCard.marginLeft, '0px', 'Print must drop the card float');
      assert.equal(printCard.borderTopWidth, '0px', 'Print must drop the card top border');
      assert.equal(printCard.borderBottomWidth, '1px', 'Print must keep the 1px divider slot');
      assert.equal(printCard.boxShadow, 'none', 'Print must drop the white ring');
      assert.notEqual(
        printCard.borderBottomColor,
        'rgba(0, 0, 0, 0)',
        'Print must restore the divider color'
      );
      if (printCard.predecessorBorder !== null) {
        assert.notEqual(
          printCard.predecessorBorder,
          'rgba(0, 0, 0, 0)',
          'Print must restore the divider above the card'
        );
      }
      await cdp.send('Emulation.setEmulatedMedia', {
        media: 'screen',
        features: [{ name: 'forced-colors', value: 'active' }],
      });
      await waitForCondition(
        cdp,
        `getComputedStyle(document.querySelector('[data-game-scrim]')).display === 'none'`,
        1500,
        'forced-colors hides the scrim'
      );
      const forcedCard = await cdp.eval(`(() => {
        const el = ${focusGroupExpr};
        const previous = el.previousElementSibling;
        const cs = getComputedStyle(el);
        return {
          radius: cs.borderTopLeftRadius,
          paddingLeft: cs.paddingLeft,
          marginLeft: cs.marginLeft,
          borderTopWidth: cs.borderTopWidth,
          borderBottomWidth: cs.borderBottomWidth,
          borderBottomColor: cs.borderBottomColor,
          boxShadow: cs.boxShadow,
          predecessorBorder: previous ? getComputedStyle(previous).borderBottomColor : null,
        };
      })()`);
      assert.equal(forcedCard.radius, '0px', 'Forced colors must flatten the focus card');
      assert.equal(forcedCard.paddingLeft, '0px', 'Forced colors must drop the card inset');
      assert.equal(forcedCard.marginLeft, '0px', 'Forced colors must drop the card float');
      assert.equal(forcedCard.borderTopWidth, '0px', 'Forced colors must drop the card top border');
      assert.equal(forcedCard.borderBottomWidth, '1px', 'Forced colors must keep the 1px divider slot');
      assert.equal(forcedCard.boxShadow, 'none', 'Forced colors must drop the white ring');
      assert.notEqual(
        forcedCard.borderBottomColor,
        'rgba(0, 0, 0, 0)',
        'Forced colors must restore the divider color'
      );
      if (forcedCard.predecessorBorder !== null) {
        assert.notEqual(
          forcedCard.predecessorBorder,
          'rgba(0, 0, 0, 0)',
          'Forced colors must restore the divider above the card'
        );
      }
      await cdp.send('Emulation.setEmulatedMedia', { media: 'screen', features: [] });
      await waitForCondition(
        cdp,
        settledFocusExpr,
        1500,
        'spotlight returns after media overrides clear'
      );
      const restoredCard = await cdp.eval(`(() => {
        const cs = getComputedStyle(${focusGroupExpr});
        return {
          radius: cs.borderTopLeftRadius,
          paddingLeft: cs.paddingLeft,
          marginLeft: cs.marginLeft,
        };
      })()`);
      assert.equal(restoredCard.radius, '16px', 'The card radius must return after media overrides clear');
      assert.equal(restoredCard.paddingLeft, '0px', 'The card inset must return after media overrides clear');
      assert.equal(restoredCard.marginLeft, '0px', 'The card float must return after media overrides clear');

      const focusMargin = await cdp.eval(
        `parseFloat(getComputedStyle(${focusGroupExpr}).scrollMarginTop)`
      );
      assert.equal(
        focusMargin,
        24,
        `Focused game scroll margin must stay 24px, got ${focusMargin}`
      );
      await cdp.send('Emulation.setEmulatedMedia', {
        media: 'screen',
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      await waitForCondition(
        cdp,
        `getComputedStyle(document.querySelector('[data-game-scrim]')).transitionDuration === '0s'`,
        1500,
        'reduced motion drops the scrim transition'
      );
      await cdp.send('Emulation.setEmulatedMedia', { media: 'screen', features: [] });

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 375,
        height: 812,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      await cdp.send('Page.navigate', { url: `${baseUrl}${focusPath}` });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
        8000,
        'game focus page hydrated at 375px'
      );
      await waitForCondition(cdp, settledFocusExpr, 2500, 'game focus spotlight settled at 375px');
      const mobileGameState = await cdp.eval(`(() => {
        const section = ${focusGroupExpr};
        const scrim = document.querySelector('[data-game-scrim]');
        const rect = scrim.getBoundingClientRect();
        return {
          top: section.getBoundingClientRect().top,
          margin: parseFloat(getComputedStyle(section).scrollMarginTop) || 0,
          zIndex: getComputedStyle(section).zIndex,
          gameFocus: section.getAttribute('data-game-focus'),
          radius: getComputedStyle(section).borderTopLeftRadius,
          paddingLeft: getComputedStyle(section).paddingLeft,
          paddingRight: getComputedStyle(section).paddingRight,
          marginLeft: getComputedStyle(section).marginLeft,
          marginRight: getComputedStyle(section).marginRight,
          borderTopWidth: getComputedStyle(section).borderTopWidth,
          scrimActive: scrim.dataset.active,
          scrimRect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
          viewport: { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
          scrollY: window.scrollY,
          overflow: document.documentElement.scrollWidth <= window.innerWidth,
        };
      })()`);
      assert.ok(mobileGameState.scrollY > 0, 'Game focus page must scroll at 375px');
      assert.ok(
        Math.abs(mobileGameState.top - mobileGameState.margin) <= 1.5,
        `Focused game must align at 375px, got ${mobileGameState.top}px`
      );
      assert.equal(mobileGameState.zIndex, '20', 'Focused game must stay above the scrim at 375px');
      assert.equal(mobileGameState.gameFocus, 'true', 'Focused game must keep the card marker at 375px');
      assert.equal(mobileGameState.radius, '16px', 'Focused card must stay rounded at 375px');
      assert.equal(mobileGameState.paddingLeft, '0px', 'Mobile card inset must stay compact');
      assert.equal(mobileGameState.paddingRight, '0px', 'Mobile card inset must be symmetric');
      assert.equal(mobileGameState.marginLeft, '0px', 'Mobile card must keep its float');
      assert.equal(mobileGameState.marginRight, '0px', 'Mobile card float must be symmetric');
      assert.equal(mobileGameState.borderTopWidth, '0px', 'The mobile card must not add a border');
      assert.equal(mobileGameState.scrimActive, 'true', 'Scrim must stay active at 375px');
      assert.ok(
        Math.abs(mobileGameState.scrimRect.width - mobileGameState.viewport.width) <= 1 &&
          Math.abs(mobileGameState.scrimRect.height - mobileGameState.viewport.height) <= 1,
        'Scrim must cover the 375px viewport'
      );
      assert.equal(
        mobileGameState.overflow,
        true,
        'Game focus page must not overflow horizontally at 375px'
      );
      const mobileCardGeometry = await cdp.eval(`(() => {
        const main = document.querySelector('main');
        const section = ${focusGroupExpr};
        const ms = getComputedStyle(main);
        const mr = main.getBoundingClientRect();
        const contentLeft = mr.left + parseFloat(ms.paddingLeft);
        const contentRight = mr.right - parseFloat(ms.paddingRight);
        const rect = section.getBoundingClientRect();
        return {
          leftGap: rect.left - contentLeft,
          rightGap: contentRight - rect.right,
          width: rect.width,
          contentWidth: contentRight - contentLeft,
        };
      })()`);
      assert.ok(
        Math.abs(mobileCardGeometry.leftGap) <= 1,
        `The mobile card must keep the list edge, got ${mobileCardGeometry.leftGap}`
      );
      assert.ok(
        Math.abs(mobileCardGeometry.width - mobileCardGeometry.contentWidth) <= 1,
        `The mobile card must keep the list width, got ${mobileCardGeometry.width}`
      );
      const mobileMenuPatch = focusGroup.patches.find(
        (patch) => patch.files.length >= 2
      );
      assert.ok(
        mobileMenuPatch,
        'The 375px focus card needs a >=2-file menu to test the inset budget'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${mobileMenuPatch.key}"] button[aria-haspopup="menu"]').click()`
      );
      await waitForCondition(
        cdp,
        `Boolean(document.querySelector('[data-patch-item="${mobileMenuPatch.key}"] [role="menu"]'))`,
        2000,
        'mobile file menu opened under the focus card'
      );
      const mobileMenu = await cdp.eval(`(() => {
        const menu = document.querySelector('[data-patch-item="${mobileMenuPatch.key}"] [role="menu"]');
        const rect = menu.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      })()`);
      assert.ok(
        mobileMenu.left >= 0 && mobileMenu.right <= mobileMenu.innerWidth,
        `Mobile menu must stay inside the viewport, got ${mobileMenu.right} > ${mobileMenu.innerWidth}`
      );
      assert.ok(
        mobileMenu.scrollWidth <= mobileMenu.innerWidth,
        'Mobile menu must not add horizontal overflow'
      );
      await cdp.eval(
        `document.querySelector('[data-patch-item="${mobileMenuPatch.key}"] button[aria-haspopup="menu"]').click()`
      );
      await waitForCondition(
        cdp,
        `!document.querySelector('[data-patch-item="${mobileMenuPatch.key}"] [role="menu"]')`,
        2000,
        'mobile file menu closed'
      );
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await cdp.send('Emulation.clearDeviceMetricsOverride');

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 800,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const midCardGeometry = await cdp.eval(`(() => {
        const main = document.querySelector('main');
        const section = ${focusGroupExpr};
        const ms = getComputedStyle(main);
        const mr = main.getBoundingClientRect();
        const contentLeft = mr.left + parseFloat(ms.paddingLeft);
        const contentRight = mr.right - parseFloat(ms.paddingRight);
        const rect = section.getBoundingClientRect();
        return {
          leftGap: rect.left - contentLeft,
          rightGap: contentRight - rect.right,
          width: rect.width,
          contentWidth: contentRight - contentLeft,
          thumbWidth: section.querySelector('[data-game-thumbnail]').getBoundingClientRect().width,
        };
      })()`);
      assert.ok(
        Math.abs(midCardGeometry.leftGap) <= 1,
        `At 800px the card must keep the list edge, got ${midCardGeometry.leftGap}`
      );
      assert.ok(
        Math.abs(midCardGeometry.width - midCardGeometry.contentWidth) <= 1,
        `At 800px the card must keep the list width, got ${midCardGeometry.width}`
      );
      assert.equal(
        Math.round(midCardGeometry.thumbWidth),
        230,
        'At 800px the card must keep the 230px thumbnail column'
      );

      // The trailing group cannot always reach the scroll margin: the contract
      // is "align as far as the document allows", so assert the clamped target.
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const lastGroup = CONTENT.groups[CONTENT.groups.length - 1];
      const lastPath = buildGamePath(lastGroup.title);
      await cdp.send('Page.navigate', { url: `${baseUrl}${lastPath}` });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
        8000,
        'last game focus page hydrated'
      );
      await waitForCondition(
        cdp,
        `(() => {
          const section = document.querySelector('[data-game-group="${lastGroup.id}"]');
          if (!section) return false;
          const margin = parseFloat(getComputedStyle(section).scrollMarginTop) || 0;
          const docTop = section.getBoundingClientRect().top + window.scrollY;
          const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const expected = Math.min(Math.max(0, docTop - margin), maxScroll);
          return maxScroll > 0 && Math.abs(window.scrollY - expected) <= 1.5;
        })()`,
        5000,
        'last game page clamps at the document end'
      );
      const lastGameState = await cdp.eval(`(() => {
        const section = document.querySelector('[data-game-group="${lastGroup.id}"]');
        return {
          dimmed: section.getAttribute('data-game-group-dimmed'),
          gameFocus: section.getAttribute('data-game-focus'),
          radius: getComputedStyle(section).borderTopLeftRadius,
          paddingLeft: getComputedStyle(section).paddingLeft,
          marginLeft: getComputedStyle(section).marginLeft,
          borderTopWidth: getComputedStyle(section).borderTopWidth,
          borderBottomWidth: getComputedStyle(section).borderBottomWidth,
          scrollY: window.scrollY,
          maxScroll: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
        };
      })()`);
      assert.equal(lastGameState.dimmed, 'false', 'Last game must stay bright');
      assert.equal(lastGameState.gameFocus, 'true', 'Last game must carry the card marker');
      assert.equal(lastGameState.radius, '16px', 'Last game card must be rounded');
      assert.equal(lastGameState.paddingLeft, '0px', 'Last game card must keep the desktop inset');
      assert.equal(lastGameState.marginLeft, '0px', 'Last game card must keep the desktop float');
      assert.equal(lastGameState.borderTopWidth, '0px', 'The last card must not add a border');
      assert.equal(lastGameState.borderBottomWidth, '0px', 'The last card keeps last:border-0');
      assert.ok(
        lastGameState.scrollY >= 0 && lastGameState.maxScroll > 0,
        'Last game page must reach a clamped, scrollable target'
      );
      await waitForCondition(
        cdp,
        spotlightSettledExpr(lastGroup.id),
        2500,
        'last game spotlight settled'
      );

      // A space-containing title exercises the hyphenated route segment end to end.
      const spaceGroup = CONTENT.groups.find((group) => /\s/.test(group.title));
      if (spaceGroup) {
        const spacePath = buildGamePath(spaceGroup.title);
        await cdp.send('Page.navigate', { url: `${baseUrl}${spacePath}` });
        await waitForCondition(
          cdp,
          `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
          8000,
          'space-titled game page hydrated'
        );
        assert.equal(
          await cdp.eval('document.title'),
          `${spaceGroup.title} | K-Patch`,
          'Space-titled game page must keep its title'
        );
        await waitForCondition(
          cdp,
          `document.querySelector('[data-game-group="${spaceGroup.id}"]').getAttribute('data-game-focus') === 'true'`,
          2500,
          'space-titled game card settled'
        );
      }

      // A post opened from a dimmed group releases the scrim while it is open:
      // the dark focus belongs to the /games route game. Closing it returns to
      // the route game the reader came from, so the scrim never follows the
      // other game.
      await cdp.send('Page.navigate', { url: `${baseUrl}${focusPath}` });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelectorAll('[data-game-group]').length === ${CONTENT.groups.length}`,
        8000,
        'game focus page re-hydrated for the cross-game close'
      );
      await waitForCondition(
        cdp,
        settledFocusExpr,
        2500,
        'game focus dim settled for the cross-game close'
      );
      const crossGroup = CONTENT.groups.find(
        (group) => group.id !== focusGroup.id && group.patches.length > 0
      );
      assert.ok(crossGroup, 'Cross-game close needs a second group with a post');
      const crossPatch =
        crossGroup.patches.find((patch) => patch.kind !== 'guide') ??
        crossGroup.patches[0];
      await cdp.eval(
        `document.querySelector('[data-patch-item="${crossPatch.key}"] button[aria-expanded]').click()`
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${crossPatch.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'cross-game post opened'
      );
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          decodedPostAddress(crossPatch)
        )}`,
        2000,
        'cross-game post pushes the /games post URL'
      );
      // Selecting another game's post leaves the /games route game behind, so the
      // scrim must release instead of following onto the other game.
      await waitForCondition(
        cdp,
        `(() => {
          const scrim = document.querySelector('[data-game-scrim]');
          if (!scrim || scrim.dataset.active !== 'false') return false;
          return Math.abs(parseFloat(getComputedStyle(scrim).opacity)) < 0.01;
        })()`,
        2500,
        'cross-game post releases the scrim'
      );
      const crossGameFocusState = await cdp.eval(`(() => ({
        focusCards: document.querySelectorAll('[data-game-focus="true"]').length,
        dimmed: document.querySelectorAll('[data-game-group-dimmed="true"]').length,
      }))()`);
      assert.equal(
        crossGameFocusState.focusCards,
        0,
        'A cross-game post must not keep a focus card'
      );
      assert.equal(
        crossGameFocusState.dimmed,
        0,
        'A cross-game post must not keep the other games dimmed'
      );
      // Let the selection scroll finish and the close exceed the "interrupted
      // scroll" window, so the close is measured on its own.
      await waitScrollStable();
      await new Promise((r) => setTimeout(r, 1200));
      const scrollBeforeCrossClose = await cdp.eval('window.scrollY');
      await cdp.eval(
        `document.querySelector('[data-patch-item="${crossPatch.key}"] button[aria-expanded]').click()`
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${crossPatch.key}"]')?.getAttribute('data-expanded') === 'false'`,
        3000,
        'cross-game post closed'
      );
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          focusPathDecoded.normalize('NFC')
        )}`,
        2500,
        'cross-game close returns to the route game'
      );
      await waitForCondition(
        cdp,
        `document.querySelector('[data-game-group="${focusGroup.id}"]').getAttribute('data-game-focus') === 'true'`,
        2500,
        'route game card keeps the focus after a cross-game close'
      );
      assert.equal(
        await cdp.eval('document.title'),
        `${focusGroup.title} | K-Patch`,
        'Cross-game close must retitle the page to the route game'
      );
      // Closing another game's post must leave the reader where they were: no
      // scroll to the route game's section.
      await new Promise((r) => setTimeout(r, 500));
      const crossCloseScroll = await cdp.eval(`(() => {
        const route = document.querySelector('[data-game-group="${focusGroup.id}"]');
        return {
          scrollY: window.scrollY,
          routeTop: route.getBoundingClientRect().top,
          margin: parseFloat(getComputedStyle(route).scrollMarginTop) || 0,
        };
      })()`);
      assert.ok(
        Math.abs(crossCloseScroll.scrollY - scrollBeforeCrossClose) <= 80,
        `Closing another game's post must keep the reader's scroll, got ${crossCloseScroll.scrollY} (was ${scrollBeforeCrossClose})`
      );
      assert.ok(
        Math.abs(crossCloseScroll.routeTop - crossCloseScroll.margin) > 100,
        `Closing another game's post must not align the route section, got top ${crossCloseScroll.routeTop}`
      );
      const crossCardGeometry = await cdp.eval(`(() => {
        const route = document.querySelector('[data-game-group="${focusGroup.id}"]');
        const cross = document.querySelector('[data-game-group="${crossGroup.id}"]');
        const read = (el) => ({
          gameFocus: el.getAttribute('data-game-focus'),
          radius: getComputedStyle(el).borderTopLeftRadius,
          paddingLeft: getComputedStyle(el).paddingLeft,
          marginLeft: getComputedStyle(el).marginLeft,
        });
        return { route: read(route), cross: read(cross) };
      })()`);
      assert.equal(crossCardGeometry.route.gameFocus, 'true', 'The route game must keep the card');
      assert.equal(crossCardGeometry.route.radius, '16px', 'The route game must stay rounded');
      assert.equal(crossCardGeometry.route.paddingLeft, '0px', 'The route card must keep its inset');
      assert.equal(crossCardGeometry.route.marginLeft, '0px', 'The route card must keep floating');
      assert.equal(crossCardGeometry.cross.gameFocus, 'false', 'The other game must not gain the card marker');
      assert.equal(crossCardGeometry.cross.radius, '0px', 'The other game must stay in the flat list');
      assert.equal(crossCardGeometry.cross.paddingLeft, '0px', 'The other game must not gain the inset');

      // Regression: clicking a dimmed game's post and then pressing Back must
      // not leave the mouse-focused dimmed row lit as a white square.
      await cdp.send('Page.navigate', { url: `${baseUrl}${focusPath}` });
      await waitForCondition(
        cdp,
        `document.documentElement?.dataset?.hydrated === '1' && document.querySelector('[data-game-scrim]')?.dataset.active === 'true'`,
        8000,
        'game focus page re-hydrated for the mouse-focus regression'
      );
      await waitScrollStable();
      const mousePoint = await cdp.eval(`(() => {
        const button = document.querySelector('[data-patch-item="${crossPatch.key}"] button[aria-expanded]');
        button.scrollIntoView({ block: 'center' });
        return new Promise((resolve) => {
          requestAnimationFrame(() => {
            const rect = button.getBoundingClientRect();
            resolve({
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
            });
          });
        });
      })()`);
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: mousePoint.x,
        y: mousePoint.y,
        button: 'none',
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: mousePoint.x,
        y: mousePoint.y,
        button: 'left',
        clickCount: 1,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: mousePoint.x,
        y: mousePoint.y,
        button: 'left',
        clickCount: 1,
      });
      await waitForCondition(
        cdp,
        `document.querySelector('[data-patch-item="${crossPatch.key}"]')?.getAttribute('data-expanded') === 'true'`,
        5000,
        'cross-game post opened for the mouse-focus regression'
      );
      await cdp.eval('history.back()');
      await waitForCondition(
        cdp,
        `decodeURIComponent(window.location.pathname).normalize('NFC') === ${JSON.stringify(
          focusPathDecoded.normalize('NFC')
        )}`,
        2500,
        'Back returns to the game route for the mouse-focus regression'
      );
      const mouseFocusedRow = await cdp.eval(`(() => {
        const el = document.querySelector('[data-game-group="${crossGroup.id}"]');
        const cs = getComputedStyle(el);
        const active = document.activeElement;
        return {
          background: cs.backgroundColor,
          zIndex: cs.zIndex,
          focusWithin: el.matches(':focus-within'),
          activeInside: Boolean(active && el.contains(active)),
        };
      })()`);
      assert.equal(
        mouseFocusedRow.focusWithin,
        true,
        'The regression needs the mouse-focused button to stay focused'
      );
      assert.equal(
        mouseFocusedRow.activeInside,
        true,
        'The regression needs the active element inside the dimmed section'
      );
      assert.equal(
        mouseFocusedRow.background,
        'rgba(0, 0, 0, 0)',
        'A mouse-focused dimmed row must not light up after Back'
      );
      assert.equal(
        mouseFocusedRow.zIndex,
        'auto',
        'A mouse-focused dimmed row must not lift above the scrim after Back'
      );
    }

    assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join('; ')}`);
    assert.deepEqual(pageExceptions, [], `Page exceptions: ${pageExceptions.join('; ')}`);
    assert.deepEqual(localHttpErrors, [], `Local HTTP errors: ${localHttpErrors.join('; ')}`);
    assert.deepEqual(dialogs, [], `Unexpected JS dialogs: ${dialogs.join('; ')}`);

    console.log('  OK: All desktop & mobile CDP invariants passed.');
  } finally {
    cdp.close();
    proc.kill('SIGKILL');
    fs.rmSync(userDataDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
}

async function main() {
  runUnitAndSecurityChecks();
  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await runBrowserChecks(baseUrl);
    console.log('[3/3] ALL CHECKS PASSED.');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('CHECK FAILED:', err);
  process.exit(1);
});
