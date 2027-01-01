export interface ParsedPatchSections {
  description: string;
  installation?: string;
  changelog?: string;
}

export function parsePatchSections(body: string): ParsedPatchSections {
  const lines = (body || '').split(/\r?\n/);
  const descriptionLines: string[] = [];
  const installationLines: string[] = [];
  const changelogLines: string[] = [];

  let activeSection: 'description' | 'installation' | 'changelog' = 'description';
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (const line of lines) {
    const trimmedStart = line.trimStart();
    const fenceMatch = trimmedStart.match(/^(`{3,}|~{3,})/);

    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as '`' | '~';
      if (!activeFenceChar) {
        activeFenceChar = char;
        activeFenceLen = marker.length;
      } else if (
        activeFenceChar === char &&
        marker.length >= activeFenceLen &&
        trimmedStart.slice(marker.length).trim() === ''
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
    }

    if (!activeFenceChar) {
      const headingMatch = line.match(/^###\s+(설치 방법|변경 이력)\s*$/);
      if (headingMatch) {
        activeSection = headingMatch[1] === '설치 방법' ? 'installation' : 'changelog';
        continue;
      }
    }

    if (activeSection === 'description') {
      descriptionLines.push(line);
    } else if (activeSection === 'installation') {
      installationLines.push(line);
    } else {
      changelogLines.push(line);
    }
  }

  const description = descriptionLines.join('\n').trim();
  const installation = installationLines.join('\n').trim() || undefined;
  const changelog = changelogLines.join('\n').trim() || undefined;

  return { description, installation, changelog };
}

export function extractPlainSummary(markdown: string, maxLength = 120): string {
  const plain = (markdown || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*-{3,}\s*$/gm, ' ')
    .replace(/[`*_~]/g, '')
    .replace(/\\$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (plain.length <= maxLength) return plain;
  return plain.slice(0, maxLength).trimEnd() + '...';
}

export function isRecentVersionDate(
  versionDate: string,
  now: Date = new Date()
): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(versionDate)) return false;
  const [y, m, d] = versionDate.split('-').map(Number);
  const targetUtc = Date.UTC(y, m - 1, d);
  const check = new Date(targetUtc);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    return false;
  }

  const todayUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate()
  );
  const diffDays = Math.floor((todayUtc - targetUtc) / (1000 * 60 * 60 * 24));
  return diffDays >= 0 && diffDays <= 14;
}
