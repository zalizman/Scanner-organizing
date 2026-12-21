import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  DEFAULT_RULES,
  buildArchivePath,
  sanitizeFileSegment,
  sanitizeFolderSegment,
  toLocalIsoDate,
} from './classifier.js';

export function getDataDirs(baseDir = process.env.DATA_DIR || './data') {
  const root = resolve(baseDir);
  return {
    root,
    post: join(root, 'post'),
    backups: join(root, 'backups'),
    rulesFile: join(root, 'rules.json'),
    indexFile: join(root, 'index.json'),
  };
}

export async function ensureDataDirs(dirs) {
  await mkdir(dirs.post, { recursive: true });
  await mkdir(dirs.backups, { recursive: true });
}

export async function readRules(dirs) {
  if (!existsSync(dirs.rulesFile)) {
    await writeFile(dirs.rulesFile, JSON.stringify(DEFAULT_RULES, null, 2), 'utf8');
    return DEFAULT_RULES;
  }
  try {
    const raw = JSON.parse(await readFile(dirs.rulesFile, 'utf8'));
    if (Array.isArray(raw)) return raw;
  } catch {
    // faller tillbaka till standardregler
  }
  return DEFAULT_RULES;
}

export async function writeRules(dirs, rules) {
  const cleaned = (Array.isArray(rules) ? rules : [])
    .map(r => ({
      category: sanitizeFolderSegment(r?.category, ''),
      keywords: Array.isArray(r?.keywords)
        ? r.keywords.map(k => String(k ?? '').trim()).filter(Boolean)
        : [],
    }))
    .filter(r => r.category && r.keywords.length > 0);
  await writeFile(dirs.rulesFile, JSON.stringify(cleaned, null, 2), 'utf8');
  return cleaned;
}

async function readIndex(dirs) {
  if (!existsSync(dirs.indexFile)) return { scans: [], backups: [] };
  try {
    const raw = JSON.parse(await readFile(dirs.indexFile, 'utf8'));
    return {
      scans: Array.isArray(raw?.scans) ? raw.scans : [],
      backups: Array.isArray(raw?.backups) ? raw.backups : [],
    };
  } catch {
    return { scans: [], backups: [] };
  }
}

async function writeIndex(dirs, index) {
  await writeFile(dirs.indexFile, JSON.stringify(index, null, 2), 'utf8');
}

function assertInside(parentDir, targetPath) {
  const resolvedParent = resolve(parentDir) + sep;
  const resolvedTarget = resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedParent)) {
    throw new Error('Ogiltig filsökväg.');
  }
  return resolvedTarget;
}

async function uniqueFilePath(targetDir, fileName) {
  const extIndex = fileName.lastIndexOf('.');
  const base = extIndex > 0 ? fileName.slice(0, extIndex) : fileName;
  const ext = extIndex > 0 ? fileName.slice(extIndex) : '';
  let candidate = fileName;
  let n = 2;
  while (existsSync(join(targetDir, candidate))) {
    candidate = `${base}_${n++}${ext}`;
  }
  return candidate;
}

/**
 * Hittar befintlig mapp i ./data/post/ eller regel i rules.json med samma namn (skiftlägesokänsligt),
 * så "åhs" och "ÅHS" alltid hamnar i samma mapp i stället för att skapa dubbletter.
 */
async function resolveCanonicalCategory(dirs, rawCategory) {
  const cleaned = sanitizeFolderSegment(rawCategory, 'Övrigt');
  const needle = cleaned.toLocaleLowerCase('sv');

  try {
    const entries = await readdir(dirs.post, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && ent.name.toLocaleLowerCase('sv') === needle) {
        return ent.name;
      }
    }
  } catch {
    // ignorera
  }

  const rules = await readRules(dirs);
  for (const rule of rules) {
    const cat = sanitizeFolderSegment(rule?.category, '');
    if (cat && cat.toLocaleLowerCase('sv') === needle) {
      return cat;
    }
  }
  return cleaned;
}

export async function saveArchivedScan(dirs, { category, documentDate, note, pdfBuffer, ocrText, ocrMethod, matchedKeyword }) {
  await ensureDataDirs(dirs);
  const canonicalCategory = await resolveCanonicalCategory(dirs, category);
  const built = buildArchivePath({ category: canonicalCategory, documentDate, note });
  const targetDir = assertInside(dirs.post, join(dirs.post, built.relativeDir));
  await mkdir(targetDir, { recursive: true });

  const finalFileName = await uniqueFilePath(targetDir, built.fileName);
  const fullPath = assertInside(dirs.post, join(targetDir, finalFileName));
  await writeFile(fullPath, pdfBuffer);

  const entry = {
    id: randomUUID(),
    category: built.category,
    documentDate: built.documentDate,
    note: note ? String(note).trim() : undefined,
    folderPath: `post/${built.relativeDir}`,
    fileName: finalFileName,
    relativePath: `${built.relativeDir}/${finalFileName}`,
    sizeBytes: pdfBuffer.length,
    ocrMethod,
    matchedKeyword: matchedKeyword || undefined,
    ocrExcerpt: String(ocrText ?? '').slice(0, 600),
    createdAt: new Date().toISOString(),
  };

  const index = await readIndex(dirs);
  index.scans.unshift(entry);
  await writeIndex(dirs, index);
  return entry;
}

export async function saveAppBackup(dirs, { profileName, rawJsonBuffer, originalName }) {
  await ensureDataDirs(dirs);
  const safeProfile = sanitizeFileSegment(profileName || 'profil');
  const dateStr = toLocalIsoDate();
  const baseName = originalName && originalName.endsWith('.json')
    ? sanitizeFileSegment(originalName.replace(/\.json$/i, '')) + '.json'
    : `backup-${safeProfile}-${dateStr}.json`;

  const targetDir = assertInside(dirs.backups, join(dirs.backups, safeProfile));
  await mkdir(targetDir, { recursive: true });

  const finalFileName = await uniqueFilePath(targetDir, baseName);
  const fullPath = assertInside(dirs.backups, join(targetDir, finalFileName));
  await writeFile(fullPath, rawJsonBuffer);

  const entry = {
    id: randomUUID(),
    profileName: profileName || safeProfile,
    folderPath: `backups/${safeProfile}`,
    fileName: finalFileName,
    relativePath: `${safeProfile}/${finalFileName}`,
    sizeBytes: rawJsonBuffer.length,
    createdAt: new Date().toISOString(),
  };

  const index = await readIndex(dirs);
  index.backups.unshift(entry);
  await writeIndex(dirs, index);
  return entry;
}

export async function listArchiveItems(dirs, query = '') {
  const index = await readIndex(dirs);
  const q = String(query ?? '').trim().toLowerCase();
  const scans = q
    ? index.scans.filter(
        s =>
          s.fileName.toLowerCase().includes(q) ||
          s.category.toLowerCase().includes(q) ||
          (s.note ?? '').toLowerCase().includes(q) ||
          (s.ocrExcerpt ?? '').toLowerCase().includes(q)
      )
    : index.scans;

  return { scans, backups: index.backups };
}

export async function resolveDownloadFile(dirs, type, id) {
  const index = await readIndex(dirs);
  if (type === 'scan') {
    const item = index.scans.find(s => s.id === id);
    if (!item) return null;
    const fullPath = assertInside(dirs.post, join(dirs.post, item.relativePath));
    await stat(fullPath);
    return { fullPath, fileName: item.fileName, mimeType: 'application/pdf' };
  }
  if (type === 'backup') {
    const item = index.backups.find(b => b.id === id);
    if (!item) return null;
    const fullPath = assertInside(dirs.backups, join(dirs.backups, item.relativePath));
    await stat(fullPath);
    return { fullPath, fileName: item.fileName, mimeType: 'application/json' };
  }
  return null;
}

export async function deleteArchiveItem(dirs, type, id) {
  const index = await readIndex(dirs);
  if (type === 'scan') {
    const item = index.scans.find(s => s.id === id);
    if (!item) return false;
    const fullPath = assertInside(dirs.post, join(dirs.post, item.relativePath));
    await unlink(fullPath).catch(() => {});
    index.scans = index.scans.filter(s => s.id !== id);
    await writeIndex(dirs, index);
    return true;
  }
  if (type === 'backup') {
    const item = index.backups.find(b => b.id === id);
    if (!item) return false;
    const fullPath = assertInside(dirs.backups, join(dirs.backups, item.relativePath));
    await unlink(fullPath).catch(() => {});
    index.backups = index.backups.filter(b => b.id !== id);
    await writeIndex(dirs, index);
    return true;
  }
  return false;
}

export async function updateArchivedScan(dirs, id, { category, documentDate, note }) {
  const index = await readIndex(dirs);
  const pos = index.scans.findIndex(s => s.id === id);
  if (pos === -1) return null;

  const existing = index.scans[pos];
  const rawNextCategory = category !== undefined && String(category).trim()
    ? String(category).trim()
    : existing.category;
  const nextCategory = await resolveCanonicalCategory(dirs, rawNextCategory);
  const nextDate = documentDate !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(documentDate).trim())
    ? String(documentDate).trim()
    : existing.documentDate;
  const nextNote = note !== undefined ? String(note).trim() : (existing.note ?? '');

  const built = buildArchivePath({
    category: nextCategory,
    documentDate: nextDate,
    note: nextNote,
  });

  const oldFullPath = assertInside(dirs.post, join(dirs.post, existing.relativePath));
  const targetDir = assertInside(dirs.post, join(dirs.post, built.relativeDir));
  await mkdir(targetDir, { recursive: true });

  const targetRelative = `${built.relativeDir}/${built.fileName}`;
  let finalFileName = built.fileName;
  if (targetRelative !== existing.relativePath) {
    finalFileName = await uniqueFilePath(targetDir, built.fileName);
    const newFullPath = assertInside(dirs.post, join(targetDir, finalFileName));
    await rename(oldFullPath, newFullPath);
  }

  const updated = {
    ...existing,
    category: built.category,
    documentDate: built.documentDate,
    note: nextNote || undefined,
    folderPath: `post/${built.relativeDir}`,
    fileName: finalFileName,
    relativePath: `${built.relativeDir}/${finalFileName}`,
    updatedAt: new Date().toISOString(),
  };

  index.scans[pos] = updated;
  await writeIndex(dirs, index);
  return updated;
}
