import fs from 'node:fs';
import path from 'node:path';

export function getFileSize(filePath: string, publicRoot?: string): string {
  try {
    const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
    if (!/^\/(?![/\\])/.test(trimmed)) {
      return '';
    }

    const stripped = trimmed.split(/[?#]/)[0];
    let decoded: string;
    try {
      decoded = decodeURIComponent(stripped);
    } catch {
      return '';
    }

    if (decoded.includes('\0')) {
      return '';
    }

    const segments = decoded.split('/');
    if (segments.some((seg) => seg === '..')) {
      return '';
    }

    const relPath = decoded.replace(/^\/+/, '');
    if (!relPath) {
      return '';
    }

    const publicDir = path.resolve(publicRoot ?? path.join(process.cwd(), 'public'));
    const resolved = path.resolve(publicDir, relPath);

    if (!resolved.startsWith(publicDir + path.sep)) {
      return '';
    }

    if (!fs.existsSync(resolved)) {
      return '';
    }

    const realPublicDir = fs.realpathSync(publicDir);
    const realResolved = fs.realpathSync(resolved);
    if (!realResolved.startsWith(realPublicDir + path.sep)) {
      return '';
    }

    const stats = fs.statSync(realResolved);
    if (!stats.isFile()) {
      return '';
    }

    const bytes = stats.size;
    if (bytes === 0) return '0 B';

    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));

    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  } catch {
    return '';
  }
}

export function getFileNameFromUrl(url: string): string {
  if (!url) return '';
  const cleanUrl = url.trim().split(/[?#]/)[0];
  const base = path.basename(cleanUrl);
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}
