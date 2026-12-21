import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import archiver from 'archiver';
import Busboy from 'busboy';
import express from 'express';
import { classifyDocumentText, extractDocumentDate, toLocalIsoDate } from './classifier.js';
import { extractTextFromPdfBuffer } from './ocr.js';
import {
  deleteArchiveItem,
  ensureDataDirs,
  getDataDirs,
  listArchiveItems,
  readRules,
  resolveDownloadFile,
  saveAppBackup,
  saveArchivedScan,
  updateArchivedScan,
  writeRules,
} from './storage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const MAX_UPLOAD_MB = Math.max(1, Number(process.env.MAX_UPLOAD_MB || 30));
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const API_TOKEN = (process.env.API_TOKEN || '').trim();
const DEFAULT_PLACEHOLDER = 'byt-ut-mig-mot-en-hemlig-nyckel';

export function isValidToken(candidate) {
  if (!API_TOKEN) return false;
  const a = Buffer.from(String(candidate ?? ''), 'utf8');
  const b = Buffer.from(API_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function extractRequestToken(req) {
  const auth = req.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerKey = req.get('x-api-key');
  if (headerKey) return headerKey.trim();
  if (typeof req.query.token === 'string') return req.query.token.trim();
  return '';
}

function requireAuth(req, res, next) {
  if (!API_TOKEN || API_TOKEN === DEFAULT_PLACEHOLDER) {
    return res.status(503).json({
      ok: false,
      error: 'Serverns API_TOKEN är inte konfigurerad i .env ännu.',
    });
  }
  const token = extractRequestToken(req);
  if (!isValidToken(token)) {
    return res.status(401).json({ ok: false, error: 'Ogiltig eller saknad API-nyckel.' });
  }
  next();
}

function parseMultipart(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const busboy = Busboy({
      headers: req.headers,
      limits: { fileSize: maxBytes, files: 1, fields: 10 },
    });
    const fields = {};
    let file = null;
    let truncated = false;

    busboy.on('field', (name, val) => {
      fields[name] = val;
    });

    busboy.on('file', (_name, stream, info) => {
      const chunks = [];
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('limit', () => {
        truncated = true;
      });
      stream.on('end', () => {
        file = {
          filename: info?.filename || 'upload.bin',
          mimeType: info?.mimeType || 'application/octet-stream',
          buffer: Buffer.concat(chunks),
        };
      });
    });

    busboy.on('error', reject);
    busboy.on('finish', () => {
      if (truncated) {
        reject(new Error(`Filen är större än maxgränsen (${MAX_UPLOAD_MB} MB).`));
        return;
      }
      resolve({ fields, file });
    });

    req.pipe(busboy);
  });
}

export function createApp(dataDir = process.env.DATA_DIR || './data') {
  const dirs = getDataDirs(dataDir);
  const app = express();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key, X-File-Name');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });
  app.use(express.static(join(__dirname, '..', 'public')));

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      tokenConfigured: Boolean(API_TOKEN && API_TOKEN !== DEFAULT_PLACEHOLDER),
    });
  });

  // Kontrollera token (används av webbgränssnittet vid inloggning)
  app.get('/api/ping', requireAuth, (_req, res) => {
    res.json({ ok: true });
  });

  // Lista sorterade PDF:er och backuper
  app.get('/api/items', requireAuth, async (req, res) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const data = await listArchiveItems(dirs, q);
      res.json({ ok: true, ...data });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Ta emot PDF -> kör OCR (om kategori/datum saknas) -> sortera i post/<Kategori>/<År>/
  app.post(
    '/api/scan',
    requireAuth,
    express.raw({ type: 'application/pdf', limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      try {
        let pdfBuffer = null;
        let originalFileName = '';
        let manualCategory = typeof req.query.category === 'string' ? req.query.category.trim() : '';
        let manualDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
        let note = typeof req.query.note === 'string' ? req.query.note.trim() : '';

        if (req.is('multipart/form-data')) {
          const { fields, file } = await parseMultipart(req, MAX_UPLOAD_BYTES);
          if (!file || file.buffer.length === 0) {
            return res.status(400).json({ ok: false, error: 'Ingen PDF-fil skickades.' });
          }
          pdfBuffer = file.buffer;
          originalFileName = file.filename;
          if (!manualCategory && fields.category) manualCategory = String(fields.category).trim();
          if (!manualDate && fields.date) manualDate = String(fields.date).trim();
          if (!note && fields.note) note = String(fields.note).trim();
        } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
          pdfBuffer = req.body;
          originalFileName = String(req.get('x-file-name') || '');
        } else {
          return res.status(400).json({
            ok: false,
            error: 'Skicka en PDF som multipart/form-data (fält "file") eller application/pdf.',
          });
        }

        const header = pdfBuffer.subarray(0, 5).toString('ascii');
        if (!header.startsWith('%PDF-')) {
          return res.status(400).json({ ok: false, error: 'Filen verkar inte vara en giltig PDF.' });
        }

        const rules = await readRules(dirs);
        const ocr = await extractTextFromPdfBuffer(pdfBuffer);
        const auto = classifyDocumentText(ocr.text, rules, originalFileName);
        const category = manualCategory || auto.category;
        const documentDate = /^\d{4}-\d{2}-\d{2}$/.test(manualDate)
          ? manualDate
          : extractDocumentDate(ocr.text);

        const entry = await saveArchivedScan(dirs, {
          category,
          documentDate,
          note,
          pdfBuffer,
          ocrText: ocr.text,
          ocrMethod: ocr.method,
          matchedKeyword: manualCategory ? undefined : auto.matchedKeyword,
        });

        res.status(201).json({ ok: true, item: entry });
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    }
  );

  // Ta emot backup-*.json från certifikat-app
  app.post(
    '/api/backup',
    requireAuth,
    express.raw({ type: ['application/json', 'application/octet-stream'], limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      try {
        let rawBuffer = null;
        let originalName = '';
        let profileName = typeof req.query.profile === 'string' ? req.query.profile.trim() : '';

        if (req.is('multipart/form-data')) {
          const { fields, file } = await parseMultipart(req, MAX_UPLOAD_BYTES);
          if (!file || file.buffer.length === 0) {
            return res.status(400).json({ ok: false, error: 'Ingen JSON-fil skickades.' });
          }
          rawBuffer = file.buffer;
          originalName = file.filename;
          if (!profileName && fields.profileName) profileName = String(fields.profileName).trim();
        } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
          rawBuffer = req.body;
          originalName = String(req.get('x-file-name') || '');
        } else {
          return res.status(400).json({ ok: false, error: 'Ingen backup-JSON skickades.' });
        }

        let parsed;
        try {
          parsed = JSON.parse(rawBuffer.toString('utf8'));
        } catch {
          return res.status(400).json({ ok: false, error: 'Filen är inte giltig JSON.' });
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return res.status(400).json({ ok: false, error: 'Ogiltigt backup-format.' });
        }

        const resolvedProfile =
          profileName ||
          (typeof parsed.profileName === 'string' ? parsed.profileName.trim() : '') ||
          'profil';

        const entry = await saveAppBackup(dirs, {
          profileName: resolvedProfile,
          rawJsonBuffer: rawBuffer,
          originalName,
        });

        res.status(201).json({ ok: true, item: entry });
      } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
      }
    }
  );

  // Ladda ner PDF eller backup
  app.get('/api/download/:type/:id', requireAuth, async (req, res) => {
    try {
      const { type, id } = req.params;
      const found = await resolveDownloadFile(dirs, type, id);
      if (!found) {
        return res.status(404).json({ ok: false, error: 'Filen hittades inte.' });
      }
      res.type(found.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${found.fileName}"`);
      res.sendFile(found.fullPath);
    } catch {
      res.status(404).json({ ok: false, error: 'Filen kunde inte läsas.' });
    }
  });

  // Ändra kategori, datum eller notering på sparad PDF (flyttar filen till rätt mapp)
  app.patch('/api/items/scan/:id', requireAuth, express.json({ limit: '64kb' }), async (req, res) => {
    try {
      const updated = await updateArchivedScan(dirs, req.params.id, {
        category: req.body?.category,
        documentDate: req.body?.documentDate,
        note: req.body?.note,
      });
      if (!updated) return res.status(404).json({ ok: false, error: 'Posten hittades inte.' });
      res.json({ ok: true, item: updated });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Ta bort en post
  app.delete('/api/items/:type/:id', requireAuth, async (req, res) => {
    try {
      const ok = await deleteArchiveItem(dirs, req.params.type, req.params.id);
      if (!ok) return res.status(404).json({ ok: false, error: 'Posten hittades inte.' });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Läs & uppdatera sorteringsregler
  app.get('/api/rules', requireAuth, async (_req, res) => {
    const rules = await readRules(dirs);
    res.json({ ok: true, rules });
  });

  app.put('/api/rules', requireAuth, express.json({ limit: '1mb' }), async (req, res) => {
    try {
      const saved = await writeRules(dirs, req.body?.rules);
      res.json({ ok: true, rules: saved });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Ladda ner hela arkivet (PDF:er + backuper + regler) som en ZIP-fil (t.ex. till iCloud Drive)
  app.get('/api/backup-zip', requireAuth, async (_req, res) => {
    try {
      await ensureDataDirs(dirs);
      const fileName = `scanner-arkiv-${toLocalIsoDate()}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

      const archive = archiver('zip', { zlib: { level: 6 } });
      archive.on('error', err => {
        if (!res.headersSent) res.status(500).json({ ok: false, error: err.message });
      });
      archive.pipe(res);
      archive.glob('**/*', {
        cwd: dirs.root,
        ignore: ['rclone.conf'],
        dot: false,
      });
      await archive.finalize();
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: err.message });
      }
    }
  });

  const execFileAsync = promisify(execFile);
  let lastSync = { at: null, summary: null };

  app.get('/api/sync/status', requireAuth, (_req, res) => {
    const rcloneConf = join(dirs.root, 'rclone.conf');
    res.json({
      ok: true,
      googleConfigured: existsSync(rcloneConf),
      lastSyncAt: lastSync.at,
      lastSyncSummary: lastSync.summary,
    });
  });

  app.post('/api/sync/google', requireAuth, async (_req, res) => {
    const rcloneConf = join(dirs.root, 'rclone.conf');
    if (!existsSync(rcloneConf)) {
      return res.status(400).json({
        ok: false,
        error: 'Google Drive (rclone.conf) är inte kopplad i ./data/rclone.conf ännu.',
      });
    }

    try {
      await ensureDataDirs(dirs);
      await execFileAsync(
        'rclone',
        ['copy', dirs.post, 'gdrive:Post-Arkiv/Post', '--config', rcloneConf],
        { timeout: 120_000 }
      );
      await execFileAsync(
        'rclone',
        ['copy', dirs.backups, 'gdrive:Post-Arkiv/App-Backuper', '--config', rcloneConf],
        { timeout: 120_000 }
      );
      lastSync = {
        at: new Date().toISOString(),
        summary: 'Synkad till Google Drive (Post-Arkiv)',
      };
      res.json({ ok: true, lastSyncAt: lastSync.at, lastSyncSummary: lastSync.summary });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err?.stderr?.trim() || err.message || 'Synk till Google Drive misslyckades.',
      });
    }
  });

  return { app, dirs };
}

const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const { app, dirs } = createApp();
  await ensureDataDirs(dirs);
  if (!API_TOKEN || API_TOKEN === DEFAULT_PLACEHOLDER) {
    console.warn('⚠️  VARNING: API_TOKEN är inte satt i .env — alla API-anrop blockeras tills du byter den.');
  }
  app.listen(PORT, () => {
    console.log(`Scanner-hörn igång på http://0.0.0.0:${PORT} (data: ${dirs.root})`);
  });
}
