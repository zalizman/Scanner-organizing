// Ren logik för automatisk kategorisering, datumtolkning och säkra filnamn.

export const DEFAULT_RULES = [
  {
    category: 'Vero.fi',
    keywords: ['vero', 'verohallinto', 'skatteförvaltningen', 'förskottsskatt', 'skattebeslut', 'omavero'],
  },
  {
    category: 'ÅHS',
    keywords: ['åhs', 'ålands hälso', 'hälsocentral', 'sjukvård', 'recept', 'laboratorie', 'provtagning', 'tandvård'],
  },
  {
    category: 'FPA / F-kassan',
    keywords: ['fpa', 'kela', 'folkpensionsanstalten', 'försäkringskassan', 'sjukdagpenning', 'barnbidrag'],
  },
  {
    category: 'Försäkring',
    keywords: ['ömsen', 'ålands ömsesidiga', 'försäkring', 'försäkringsbrev', 'lokaltapiola', 'folksam', 'if skadeförsäkring'],
  },
  {
    category: 'Hus',
    keywords: [
      'åea',
      'ålands elandelslag',
      'elräkning',
      'elfaktura',
      'elöverföring',
      'renhållningen',
      'mise',
      'tornvägen',
      'hammarlands kommun',
      'vattenavgift',
      'fastighetsskatt',
      'hemförsäkring',
      'sotning',
    ],
  },
  {
    category: 'Abonnemang',
    keywords: ['sonera', 'telia', 'alcom', 'ålcom', 'ålands telefon', 'elisa', 'dna', 'bredband', 'mobilfaktura'],
  },
  {
    category: 'Bil',
    keywords: ['traficom', 'besiktning', 'motorfordon', 'fordonsskatt', 'bilförsäkring', 'bilverkstad', 'registerutdrag'],
  },
  {
    category: 'Båt',
    keywords: ['båtförsäkring', 'båtplats', 'marina', 'sjöfarts', 'varv'],
  },
  {
    category: 'Bank',
    keywords: ['ålandsbanken', 'andelsbanken', 'nordea', 'kontoutdrag', 'låneavi', 'kontovillkor'],
  },
  {
    category: 'Garanti',
    keywords: ['garanti', 'kvitto', 'faktura', 'inköpsbevis', 'orderbekräftelse'],
  },
];

export function sanitizeFolderSegment(raw, fallback = 'Ovrigt') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[/\\:*?"<>|]/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeFileSegment(raw) {
  const normalized = String(raw ?? '')
    .trim()
    .replace(/[åä]/g, 'a')
    .replace(/[ÅÄ]/g, 'A')
    .replace(/ö/g, 'o')
    .replace(/Ö/g, 'O')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'Dokument';
}

export function toLocalIsoDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isValidYmd(y, m, d) {
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/**
 * Försöker hitta det mest troliga dokumentdatumet i OCR-text:
 * - ISO: 2026-12-17
 * - Finsk/svensk punktform: 17.12.2026 eller 7.1.2026
 * - Snedstreck: 17/12/2026
 * Faller tillbaka på dagens datum om inget rimligt datum hittas.
 */
export function extractDocumentDate(text, fallbackDate = toLocalIsoDate()) {
  const src = String(text ?? '');

  const isoMatch = src.match(/\b(20\d{2}|199\d)-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
  if (isoMatch) {
    const [, ys, ms, ds] = isoMatch;
    if (isValidYmd(Number(ys), Number(ms), Number(ds))) {
      return `${ys}-${ms}-${ds}`;
    }
  }

  const dmyMatch = src.match(/\b([0-3]?\d)[./]([01]?\d)[./](20\d{2}|199\d)\b/);
  if (dmyMatch) {
    const d = Number(dmyMatch[1]);
    const m = Number(dmyMatch[2]);
    const y = Number(dmyMatch[3]);
    if (isValidYmd(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return fallbackDate;
}

/**
 * Matchar text (och eventuellt ursprungsfilnamn) mot sorteringsregler.
 * Returnerar { category, matchedKeyword } — faller tillbaka på 'Övrigt'.
 */
export function classifyDocumentText(text, rules = DEFAULT_RULES, originalFileName = '') {
  const haystack = `${originalFileName}\n${text ?? ''}`.toLowerCase();
  let best = { category: 'Övrigt', matchedKeyword: null, score: 0 };

  for (const rule of rules) {
    const keywords = Array.isArray(rule.keywords) ? rule.keywords : [];
    let hits = 0;
    let firstHit = null;
    for (const kw of keywords) {
      const needle = String(kw ?? '').trim().toLowerCase();
      if (!needle) continue;
      if (haystack.includes(needle)) {
        hits++;
        if (!firstHit) firstHit = needle;
      }
    }
    if (hits > best.score) {
      best = { category: rule.category, matchedKeyword: firstHit, score: hits };
    }
  }

  return {
    category: sanitizeFolderSegment(best.category, 'Övrigt'),
    matchedKeyword: best.matchedKeyword,
  };
}

/**
 * Bygger exakt samma mapp- och filnamnsstruktur som certifikat-app:
 * post/<Kategori>/<År>/<YYYY-MM-DD>_<Kategori>[_<Notering>].pdf
 */
export function buildArchivePath({ category, documentDate, note }) {
  const safeCategoryFolder = sanitizeFolderSegment(category, 'Övrigt');
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(documentDate ?? ''))
    ? documentDate
    : toLocalIsoDate();
  const year = safeDate.slice(0, 4);
  const catFile = sanitizeFileSegment(safeCategoryFolder);
  const notePart = note && String(note).trim() ? `_${sanitizeFileSegment(note)}` : '';
  const fileName = `${safeDate}_${catFile}${notePart}.pdf`;
  const relativeDir = `${safeCategoryFolder}/${year}`;
  return {
    category: safeCategoryFolder,
    documentDate: safeDate,
    year,
    relativeDir,
    fileName,
    relativePath: `${relativeDir}/${fileName}`,
  };
}
