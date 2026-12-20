import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Extraherar text ur en PDF:
 * 1) Försöker först med `pdftotext` (snabbt för digitala PDF:er).
 * 2) Om texten är tom/kort (skannad bild-PDF), renderar upp till 2 första sidorna
 *    med `pdftoppm` och kör `tesseract` (svenska + finska + engelska).
 */
export async function extractTextFromPdfBuffer(pdfBuffer) {
  const dir = await mkdtemp(join(tmpdir(), 'scanner-ocr-'));
  const pdfPath = join(dir, 'input.pdf');

  try {
    await writeFile(pdfPath, pdfBuffer);

    let directText = '';
    try {
      const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', pdfPath, '-'], {
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      directText = (stdout || '').trim();
    } catch {
      // pdftotext saknas eller PDF saknar textlager
    }

    if (directText.length >= 40) {
      return { text: directText, method: 'pdftotext' };
    }

    // Skannad bild-PDF -> konvertera max 2 sidor till PNG och kör Tesseract
    try {
      const prefix = join(dir, 'page');
      await execFileAsync(
        'pdftoppm',
        ['-png', '-r', '200', '-f', '1', '-l', '2', pdfPath, prefix],
        { timeout: 30_000 }
      );

      const files = (await readdir(dir))
        .filter(f => f.startsWith('page-') && f.endsWith('.png'))
        .sort();

      const chunks = [];
      for (const file of files) {
        const imgPath = join(dir, file);
        const { stdout } = await execFileAsync(
          'tesseract',
          [imgPath, 'stdout', '-l', 'swe+fin+eng', '--psm', '6'],
          { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }
        );
        if (stdout && stdout.trim()) chunks.push(stdout.trim());
      }

      const ocrText = chunks.join('\n\n').trim();
      return {
        text: ocrText || directText,
        method: ocrText ? 'tesseract' : 'none',
      };
    } catch {
      return { text: directText, method: directText ? 'pdftotext' : 'none' };
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
