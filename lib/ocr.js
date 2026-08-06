import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';

import { ToolError, withExtension } from './tools.js';

const run = promisify(execFile);
const OCRMYPDF = '/usr/bin/ocrmypdf';

// OCR is the slowest thing here — a long scan can run for minutes. This stays
// below nginx's 300s proxy_read_timeout so the app is the one that gives up,
// and the caller gets a written explanation instead of a truncated response.
const OCR_TIMEOUT = 240_000;

/** Languages installed as tesseract data packs on this host. */
export const OCR_LANGUAGES = {
  eng: 'English',
  hin: 'Hindi',
  ben: 'Bengali',
  fra: 'French',
  deu: 'German',
  spa: 'Spanish',
};

/**
 * ocrmypdf's exit codes are documented and worth honouring individually —
 * several of them describe a file that is fine, just not what was expected.
 */
const EXIT = {
  2: 'That file is not a PDF this tool can read.',
  3: 'A program OCR depends on is missing on the server.',
  4: 'That PDF is damaged in a way OCR could not work around.',
  6: 'That PDF already has text on every page. Choose "Redo it anyway" to replace it.',
  9: 'That PDF could not be processed with the options given.',
  15: 'Something went wrong inside the OCR engine.',
};

function buildArgs({ languages, force, deskew, input, output }) {
  const args = ['-l', languages.join('+')];

  // --skip-text leaves pages that already carry text alone, which is what you
  // want on a mixed document. --force-ocr rasterises everything and is the
  // escape hatch for PDFs whose existing text layer is wrong.
  args.push(force ? '--force-ocr' : '--skip-text');
  if (deskew && !force) args.push('--deskew');

  // Concurrency is governed by the job queue, so tesseract stays single-file
  // here rather than fanning out and multiplying peak memory.
  args.push('--jobs', '1', '--output-type', 'pdf', '--quiet', input, output);
  return args;
}

function validateLanguages(value) {
  const requested = String(value || 'eng')
    .split(/[+,\s]+/)
    .filter(Boolean);

  const unknown = requested.filter((l) => !OCR_LANGUAGES[l]);
  if (unknown.length) {
    throw new ToolError(`Unbind has no OCR data for ${unknown.join(', ')}.`);
  }
  return requested.length ? requested : ['eng'];
}

/**
 * Runs ocrmypdf over a buffer and returns the searchable PDF.
 * Shared by the OCR tool and by PDF to Word, which uses it to give LibreOffice
 * something to read when the source is a scan.
 */
export async function makeSearchable(buffer, { languages = ['eng'], force = false, deskew = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'unbind-ocr-'));
  try {
    const input = path.join(dir, 'in.pdf');
    const output = path.join(dir, 'out.pdf');
    await writeFile(input, buffer);

    try {
      await run(OCRMYPDF, buildArgs({ languages, force, deskew, input, output }), {
        timeout: OCR_TIMEOUT,
        maxBuffer: 1 << 24,
      });
    } catch (err) {
      if (err.killed || err.signal === 'SIGTERM') {
        throw new ToolError(
          'OCR ran out of time on this document. Split it into smaller pieces and try again.',
        );
      }
      const known = EXIT[err.code];
      console.error('[ocrmypdf]', err.code, `${err.stderr || err.message}`.split('\n')[0]);
      throw new ToolError(known || 'OCR could not finish this document.');
    }

    return readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Adds a searchable text layer to a scanned PDF. */
export async function ocrPdf(file, { languages = 'eng', mode = 'skip' } = {}) {
  if (mode !== 'skip' && mode !== 'force') throw new ToolError('Choose how to handle existing text.');

  // Ghostscript and tesseract both read an encrypted PDF as an empty one, so
  // the same guard the other PDF tools use applies before any work starts.
  try {
    await PDFDocument.load(file.buffer, { ignoreEncryption: false });
  } catch (err) {
    if (/encrypted/i.test(err.message)) {
      throw new ToolError('This PDF is password-protected. Unlock it first, then try again.');
    }
    throw new ToolError('That file is not a readable PDF.');
  }

  const langs = validateLanguages(languages);
  const buffer = await makeSearchable(file.buffer, {
    languages: langs,
    force: mode === 'force',
    deskew: true,
  });

  return {
    buffer,
    filename: withExtension(file.originalname, 'pdf'),
    note: 'Text is now selectable and searchable in this PDF.',
  };
}

export { validateLanguages };
