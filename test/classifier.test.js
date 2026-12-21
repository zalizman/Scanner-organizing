import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_RULES,
  buildArchivePath,
  classifyDocumentText,
  extractDocumentDate,
  sanitizeFolderSegment,
} from '../src/classifier.js';

test('classifyDocumentText hittar rätt kategori på svenska/finska brev', () => {
  const vero = classifyDocumentText('Skatteförvaltningen OmaVero förskottsskatt 2026', DEFAULT_RULES);
  assert.equal(vero.category, 'Vero.fi');

  const ahs = classifyDocumentText('Ålands hälso- och sjukvård ÅHS provtagning', DEFAULT_RULES);
  assert.equal(ahs.category, 'ÅHS');

  const bil = classifyDocumentText('Traficom besiktning och fordonsskatt', DEFAULT_RULES);
  assert.equal(bil.category, 'Bil');

  const husAea = classifyDocumentText('Faktura från ÅEA Tornvägen 4 Hammarlands kommun', DEFAULT_RULES);
  assert.equal(husAea.category, 'Hus');

  const husMise = classifyDocumentText('Renhållningen MISE avfallsavgift', DEFAULT_RULES);
  assert.equal(husMise.category, 'Hus');

  const omsen = classifyDocumentText('Ålands Ömsesidiga Försäkringsbolag Ömsen', DEFAULT_RULES);
  assert.equal(omsen.category, 'Försäkring');

  const sonera = classifyDocumentText('Telia Sonera bredband faktura', DEFAULT_RULES);
  assert.equal(sonera.category, 'Abonnemang');

  const unknown = classifyDocumentText('Hej hej helt okänt brev', DEFAULT_RULES);
  assert.equal(unknown.category, 'Övrigt');
});

test('extractDocumentDate tolkar ISO och finsk/svensk punktform', () => {
  assert.equal(extractDocumentDate('Datum: 17.12.2026', '2026-01-01'), '2026-12-17');
  assert.equal(extractDocumentDate('Utfärdat 5.2.2025 i Mariehamn', '2026-01-01'), '2025-02-05');
  assert.equal(extractDocumentDate('Ref 2026-11-03', '2026-01-01'), '2026-11-03');
  assert.equal(extractDocumentDate('Ogiltigt 31.02.2026', '2026-12-20'), '2026-12-20');
});

test('buildArchivePath & sanitizeFolderSegment skyddar mot path traversal', () => {
  assert.equal(sanitizeFolderSegment('../../etc/passwd'), 'etc-passwd');
  const built = buildArchivePath({
    category: 'Vero.fi',
    documentDate: '2026-12-17',
    note: 'Åland skatt',
  });
  assert.equal(built.relativeDir, 'Vero.fi/2026');
  assert.equal(built.fileName, '2026-12-17_Vero.fi_Aland-skatt.pdf');
});

test('Express-API:et tar emot PDF och backup med Bearer-token och avvisar ogiltig token', async () => {
  process.env.API_TOKEN = 'test-secret-token-123';
  const { createApp } = await import('../src/server.js');
  const tempDir = await mkdtemp(join(tmpdir(), 'scanner-horn-test-'));
  const { app } = createApp(tempDir);

  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // Utan token -> 401
    const unauth = await fetch(`${base}/api/items`);
    assert.equal(unauth.status, 401);

    // Skicka rå PDF med kategori i filnamn/query
    const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
    const scanRes = await fetch(`${base}/api/scan?category=Vero.fi&date=2026-12-17&note=Test`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret-token-123',
        'Content-Type': 'application/pdf',
      },
      body: fakePdf,
    });
    assert.equal(scanRes.status, 201);
    const scanJson = await scanRes.json();
    assert.equal(scanJson.ok, true);
    assert.equal(scanJson.item.folderPath, 'post/Vero.fi/2026');
    assert.equal(scanJson.item.fileName, '2026-12-17_Vero.fi_Test.pdf');

    // Skicka certifikat-app backup
    const backupRes = await fetch(`${base}/api/backup`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret-token-123',
        'Content-Type': 'application/json',
        'X-File-Name': 'backup-conny-2026-12-20.json',
      },
      body: JSON.stringify({ version: 3, profileName: 'Conny', certificates: [] }),
    });
    assert.equal(backupRes.status, 201);
    const backupJson = await backupRes.json();
    assert.equal(backupJson.item.folderPath, 'backups/Conny');

    // Lista och verifiera båda
    const listRes = await fetch(`${base}/api/items`, {
      headers: { Authorization: 'Bearer test-secret-token-123' },
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.scans.length, 1);
    assert.equal(listJson.backups.length, 1);

    // Ändra kategori, datum och notering -> ska flytta filen och uppdatera sökväg
    const patchRes = await fetch(`${base}/api/items/scan/${scanJson.item.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer test-secret-token-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ category: 'Bil', documentDate: '2025-05-10', note: 'Besiktning' }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.item.folderPath, 'post/Bil/2025');
    assert.equal(patchJson.item.fileName, '2025-05-10_Bil_Besiktning.pdf');

    // Filen ska gå att ladda ner från den nya platsen
    const dlRes = await fetch(`${base}/api/download/scan/${scanJson.item.id}`, {
      headers: { Authorization: 'Bearer test-secret-token-123' },
    });
    assert.equal(dlRes.status, 200);

    // Ladda ner hela arkivet som ZIP (PK\x03\x04-signatur)
    const zipRes = await fetch(`${base}/api/backup-zip`, {
      headers: { Authorization: 'Bearer test-secret-token-123' },
    });
    assert.equal(zipRes.status, 200);
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    assert.equal(zipBytes[0], 0x50); // 'P'
    assert.equal(zipBytes[1], 0x4b); // 'K'

    // Synkstatus utan rclone.conf -> googleConfigured: false
    const syncSt = await fetch(`${base}/api/sync/status`, {
      headers: { Authorization: 'Bearer test-secret-token-123' },
    });
    assert.equal(syncSt.status, 200);
    const syncJson = await syncSt.json();
    assert.equal(syncJson.googleConfigured, false);

    // Skiftlägesokänslig mappmatchning: "åhs" ska hamna i "ÅHS" (från rules.json / befintlig mapp)
    const ahsRes = await fetch(`${base}/api/scan?category=${encodeURIComponent('åhs')}&date=2026-12-21`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret-token-123',
        'Content-Type': 'application/pdf',
      },
      body: fakePdf,
    });
    assert.equal(ahsRes.status, 201);
    const ahsJson = await ahsRes.json();
    assert.equal(ahsJson.item.category, 'ÅHS');
    assert.equal(ahsJson.item.folderPath, 'post/ÅHS/2026');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(tempDir, { recursive: true, force: true });
  }
});
