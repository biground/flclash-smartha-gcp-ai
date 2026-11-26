import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Only top-level YAML scalars are needed. Never evaluate YAML tags, aliases or scripts.
function scalar(raw) {
  const trimmed = raw.trim();
  const match = trimmed.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/);
  if (/^["']/.test(trimmed) && !match) return null;
  const value = match ? match[1] : trimmed.replace(/(?:^|\s+)#.*$/, '').trim();
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { return null; }
  }
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (/^[&*!>|[{]/.test(value)) return null;
  return /^(null|~)$/i.test(value) ? '' : value;
}

function controllerUrl(value) {
  if (!value || /^(unix|pipe):/i.test(value)) return null;
  try {
    const address = value.startsWith(':') ? `127.0.0.1${value}` : value;
    const url = new URL(/^https?:\/\//i.test(address) ? address : `http://${address}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/' || url.port === '0') return null;
    if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
    if (url.hostname === '[::]') url.hostname = '[::1]';
    return url.href.replace(/\/$/, '');
  } catch { return null; }
}

async function yamlFiles(dir, depth = 0) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(dir, entry.name);
    if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) files.push(path);
    // ponytail: bounded traversal covers config subdirectories without walking whole profile trees.
    if (entry.isDirectory() && depth < 2 && !/^(profiles?|node_modules|cache|logs?)$/i.test(entry.name)) files.push(...await yamlFiles(path, depth + 1));
  }
  return files;
}

/**
 * Filesystem-only discovery. Does not import a network client or contact any controller.
 * secretValue is for trusted server-side use; strip it before returning results to a browser.
 * searchDirs accepts paths or { path, client }; env can supply a synthetic APPDATA.
 */
export async function discoverLocalControllers({ searchDirs, env = process.env } = {}) {
  const home = env.HOME || env.USERPROFILE || '';
  const dirs = searchDirs ?? [
    ...(env.APPDATA ? [
      join(env.APPDATA, 'io.github.clash-verge-rev.clash-verge-rev'),
      join(env.APPDATA, 'clash-verge'),
      join(env.APPDATA, 'com.follow', 'clash'),
      join(env.APPDATA, 'com.follow.clash'),
      join(env.APPDATA, 'FlClash'),
      join(env.APPDATA, 'mihomo-party', 'work'),
      join(env.APPDATA, 'mihomo-party'),
      join(env.APPDATA, 'clash-nyanpasu'),
    ] : []),
    ...(!env.APPDATA && home ? [
      join(home, '.config', 'clash-verge'),
      join(home, '.config', 'flclash'),
      join(home, '.config', 'mihomo-party', 'work'),
      join(home, '.config', 'mihomo'),
    ] : []),
  ];
  const detected = [];
  const visited = new Set();
  for (const input of dirs) {
    const dir = typeof input === 'string' ? input : input.path;
    for (const configPath of await yamlFiles(resolve(dir))) {
      if (visited.has(configPath)) continue;
      visited.add(configPath);
      let text;
      try { text = await readFile(configPath, 'utf8'); }
      catch (error) { if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue; throw error; }
      const fields = {};
      for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const match = line.match(/^(external-controller|secret)\s*:\s*(.*)$/);
        if (match) fields[match[1]] = scalar(match[2]);
      }
      const url = controllerUrl(fields['external-controller']);
      if (!url || fields.secret === null) continue;
      const secretValue = fields.secret ?? '';
      if (/[^\x20-\x7e]/.test(secretValue)) continue;
      const client = input.client ?? (/flclash|com\.follow/i.test(configPath) ? 'flclash' : /verge/i.test(configPath) ? 'verge' : 'universal');
      detected.push({ client, controllerUrl: url, hasSecret: secretValue.length > 0, secretValue, configPath });
    }
  }
  return { detected };
}
