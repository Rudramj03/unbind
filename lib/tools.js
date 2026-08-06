import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';

const run = promisify(execFile);

// Every external binary is invoked through execFile with an argument array, so
// user-supplied values (passwords, filenames) are never parsed by a shell.
const QPDF = '/usr/bin/qpdf';
const SOFFICE = '/usr/bin/soffice';
const GS = '/usr/bin/gs';

const CONVERT_TIMEOUT = 120_000;

/** A failure we are happy to show the user verbatim. */
export class ToolError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Creates a scratch directory and removes it once `fn` settles. */
async function withWorkspace(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'unbind-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Strips any directory component and keeps the extension a tool can rely on. */
function safeName(name, fallback = 'document') {
  const base = path.basename(name || '').replace(/[^\w.\- ]+/g, '_').trim();
  return base && base !== '.' ? base : fallback;
}

export function withExtension(name, ext) {
  return `${path.parse(safeName(name)).name || 'document'}.${ext}`;
}

/**
 * qpdf exits 3 for warnings on files it still processed correctly, so only
 * exit codes at or above 2 that produced no output are treated as failures.
 */
async function qpdf(args, { badPassword } = {}) {
  try {
    await run(QPDF, args, { timeout: CONVERT_TIMEOUT, maxBuffer: 1 << 24 });
  } catch (err) {
    const output = `${err.stderr || ''}${err.stdout || ''}`;
    if (/invalid password/i.test(output)) {
      throw new ToolError(badPassword || 'That password did not open the file. Check it and try again.');
    }
    if (err.code === 3) return; // warnings only — output was still written
    if (/not a (pdf|file) ?/i.test(output) || /unable to find/i.test(output)) {
      throw new ToolError('That file is not a readable PDF.');
    }
    throw new ToolError(`qpdf could not process the file: ${output.trim().split('\n')[0] || err.message}`);
  }
}

/**
 * Runs LibreOffice headless. Each call gets a private user profile so that
 * concurrent requests do not contend over a single lock file.
 */
async function libreOffice(dir, inputPath, target, filterName) {
  const profile = path.join(dir, 'lo-profile');
  const args = [
    '--headless',
    '--norestore',
    '--nolockcheck',
    '--nodefault',
    '--nofirststartwizard',
    `-env:UserInstallation=file://${profile}`,
  ];
  if (filterName) args.push(`--infilter=${filterName}`);
  args.push('--convert-to', target, '--outdir', dir, inputPath);

  try {
    await run(SOFFICE, args, { timeout: CONVERT_TIMEOUT, maxBuffer: 1 << 24 });
  } catch (err) {
    // The raw failure names internal paths and flags, which tells the user
    // nothing and should not be echoed back. Keep the detail in the log.
    console.error('[libreoffice]', err.message);

    if (err.killed || err.signal === 'SIGTERM') {
      throw new ToolError(
        'This document took too long to convert. Large or image-heavy files can exceed the limit — try splitting it first.',
      );
    }
    throw new ToolError(
      'The converter could not finish this document. Very large or image-heavy files can exhaust the converter; try splitting or compressing it first.',
    );
  }

  const wanted = target.split(':')[0];
  const produced = (await readdir(dir)).find((f) => f.toLowerCase().endsWith(`.${wanted}`));
  if (!produced) {
    throw new ToolError(
      'The converter produced no output. The file may be corrupt, password-protected, or in an unsupported format.',
    );
  }
  return readFile(path.join(dir, produced));
}

/**
 * Loads a PDF with pdf-lib, translating its errors into readable ones.
 * `label` names the offending file when several are in play; without it the
 * message just refers to the one file the request was about.
 */
async function loadPdf(buffer, label) {
  try {
    return await PDFDocument.load(buffer, { ignoreEncryption: false });
  } catch (err) {
    if (/encrypted/i.test(err.message)) {
      throw new ToolError(
        `${label || 'This PDF'} is password-protected. Unlock it first, then try again.`,
      );
    }
    throw new ToolError(label ? `${label} is not a readable PDF.` : 'That file is not a readable PDF.');
  }
}

/**
 * Rejects an encrypted PDF up front.
 *
 * Ghostscript and LibreOffice do not fail loudly on one: Ghostscript writes a
 * blank page and exits 0, which would hand the user an empty document in place
 * of their file. pdf-lib refuses to load it, so it is the reliable detector.
 */
async function assertNotEncrypted(buffer) {
  try {
    await PDFDocument.load(buffer, { ignoreEncryption: false });
  } catch (err) {
    if (/encrypted/i.test(err.message)) {
      throw new ToolError('This PDF is password-protected. Unlock it first, then try again.');
    }
    throw new ToolError('That file is not a readable PDF.');
  }
}

/**
 * Parses "1-3, 5, 9-" into zero-based page indices.
 * `total` bounds the ranges so we can report out-of-range pages precisely.
 */
export function parsePageRanges(spec, total) {
  const text = String(spec || '').trim();
  if (!text) throw new ToolError('Enter which pages you want, for example 1-3, 7.');

  const indices = [];
  for (const part of text.split(',')) {
    const chunk = part.trim();
    if (!chunk) continue;

    const match = chunk.match(/^(\d+)(?:\s*-\s*(\d+|)?)?$/);
    if (!match) throw new ToolError(`"${chunk}" is not a page range. Use numbers like 1-3, 7.`);

    const start = Number(match[1]);
    const isRange = chunk.includes('-');
    const end = isRange ? (match[2] ? Number(match[2]) : total) : start;

    if (start < 1 || end < 1) throw new ToolError('Pages start at 1.');
    if (start > total || end > total) {
      throw new ToolError(`This document has ${total} page${total === 1 ? '' : 's'}, so "${chunk}" is out of range.`);
    }
    if (end < start) throw new ToolError(`"${chunk}" runs backwards. Put the lower page first.`);

    for (let p = start; p <= end; p += 1) indices.push(p - 1);
  }

  if (!indices.length) throw new ToolError('Enter which pages you want, for example 1-3, 7.');
  return indices;
}

/* ------------------------------------------------------------------ tools */

/** Removes the password and all permission restrictions from a PDF. */
export async function unlockPdf(file, password = '') {
  return withWorkspace(async (dir) => {
    const input = path.join(dir, 'in.pdf');
    const output = path.join(dir, 'out.pdf');
    await writeFile(input, file.buffer);

    await qpdf(['--decrypt', `--password=${password}`, input, '--', output], {
      badPassword: password
        ? 'That password did not open the file. Check it and try again.'
        : 'This PDF needs its password to be unlocked. Enter it above and run again.',
    });

    return { buffer: await readFile(output), filename: withExtension(file.originalname, 'pdf') };
  });
}

/** Applies AES-256 encryption so the PDF asks for a password on open. */
export async function protectPdf(file, password) {
  if (!password) throw new ToolError('Choose a password to lock the file with.');
  if (password.length < 4) throw new ToolError('Use a password of at least 4 characters.');

  return withWorkspace(async (dir) => {
    const input = path.join(dir, 'in.pdf');
    const output = path.join(dir, 'out.pdf');
    await writeFile(input, file.buffer);

    // Same password for opening and for owner permissions.
    await qpdf(['--encrypt', password, password, '256', '--', input, output]);

    return { buffer: await readFile(output), filename: withExtension(file.originalname, 'pdf') };
  });
}

/** Converts a PDF into an editable .docx via LibreOffice's PDF import. */
export async function pdfToWord(file, { ocr = false, languages = ['eng'] } = {}) {
  await assertNotEncrypted(file.buffer);

  let source = file.buffer;
  if (ocr) {
    // LibreOffice can only lay out text that exists. On a scan there is none,
    // so the page arrives as one flat picture; OCR puts a text layer there
    // first and the conversion then has something to work with.
    const { makeSearchable } = await import('./ocr.js');
    source = await makeSearchable(source, { languages });
  }

  return withWorkspace(async (dir) => {
    const input = path.join(dir, 'in.pdf');
    await writeFile(input, source);

    const buffer = await libreOffice(dir, input, 'docx:MS Word 2007 XML', 'writer_pdf_import');
    return { buffer, filename: withExtension(file.originalname, 'docx') };
  });
}

/** Converts .doc/.docx/.odt/.rtf/.txt into a PDF via LibreOffice. */
export async function wordToPdf(file) {
  return withWorkspace(async (dir) => {
    const ext = path.extname(safeName(file.originalname)).toLowerCase() || '.docx';
    const input = path.join(dir, `in${ext}`);
    await writeFile(input, file.buffer);

    const buffer = await libreOffice(dir, input, 'pdf:writer_pdf_Export');
    return { buffer, filename: withExtension(file.originalname, 'pdf') };
  });
}

/** Joins PDFs end to end, in the order given. */
export async function mergePdfs(files) {
  if (files.length < 2) throw new ToolError('Add at least two PDFs to merge.');

  const merged = await PDFDocument.create();
  for (const file of files) {
    const doc = await loadPdf(file.buffer, `"${safeName(file.originalname)}"`);
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((page) => merged.addPage(page));
  }

  return {
    buffer: Buffer.from(await merged.save()),
    filename: 'merged.pdf',
  };
}

/**
 * Splits a PDF either into one file per page (returned as a list for zipping)
 * or into a single PDF holding the requested pages.
 */
export async function splitPdf(file, { mode = 'ranges', ranges = '' } = {}) {
  const source = await loadPdf(file.buffer);
  const total = source.getPageCount();
  const stem = path.parse(safeName(file.originalname)).name || 'document';

  if (mode === 'each') {
    if (total < 2) throw new ToolError('This PDF has a single page, so there is nothing to split.');
    const parts = [];
    for (let i = 0; i < total; i += 1) {
      const out = await PDFDocument.create();
      const [page] = await out.copyPages(source, [i]);
      out.addPage(page);
      parts.push({
        buffer: Buffer.from(await out.save()),
        filename: `${stem}-page-${String(i + 1).padStart(String(total).length, '0')}.pdf`,
      });
    }
    return { parts, filename: `${stem}-pages.zip` };
  }

  const indices = parsePageRanges(ranges, total);
  const out = await PDFDocument.create();
  const pages = await out.copyPages(source, indices);
  pages.forEach((page) => out.addPage(page));

  return {
    buffer: Buffer.from(await out.save()),
    filename: `${stem}-extract.pdf`,
  };
}

// Ghostscript's named presets are not enough on their own: since 9.23 it
// defaults to PassThroughJPEGImages, which copies existing JPEG streams
// verbatim so no downsampling ever happens. Each level therefore states its
// image resolution outright, and the threshold is dropped from the default
// 1.5 to 1.0 so a level engages as soon as the image exceeds its target.
const GS_LEVELS = {
  light:    { preset: '/prepress', dpi: 300, quality: 90 },
  balanced: { preset: '/ebook',    dpi: 150, quality: 75 },
  strong:   { preset: '/screen',   dpi: 72,  quality: 55 },
};

function gsImageArgs({ preset, dpi, quality }) {
  return [
    `-dPDFSETTINGS=${preset}`,
    '-dPassThroughJPEGImages=false',
    '-dDownsampleColorImages=true',
    '-dColorImageDownsampleType=/Bicubic',
    `-dColorImageResolution=${dpi}`,
    '-dColorImageDownsampleThreshold=1.0',
    '-dDownsampleGrayImages=true',
    '-dGrayImageDownsampleType=/Bicubic',
    `-dGrayImageResolution=${dpi}`,
    '-dGrayImageDownsampleThreshold=1.0',
    '-dDownsampleMonoImages=true',
    '-dMonoImageDownsampleType=/Subsample',
    `-dMonoImageResolution=${dpi * 4}`,
    '-dAutoFilterColorImages=false',
    '-dColorImageFilter=/DCTEncode',
    '-dAutoFilterGrayImages=false',
    '-dGrayImageFilter=/DCTEncode',
    `-dJPEGQ=${quality}`,
    '-dCompressFonts=true',
    '-dSubsetFonts=true',
  ];
}

/** Rewrites a PDF through Ghostscript, downsampling the images inside it. */
export async function compressPdf(file, { level = 'balanced' } = {}) {
  const settings = GS_LEVELS[level];
  if (!settings) throw new ToolError('Pick one of the three compression levels.');
  await assertNotEncrypted(file.buffer);

  return withWorkspace(async (dir) => {
    const input = path.join(dir, 'in.pdf');
    const output = path.join(dir, 'out.pdf');
    await writeFile(input, file.buffer);

    try {
      await run(
        GS,
        [
          '-sDEVICE=pdfwrite',
          '-dCompatibilityLevel=1.7',
          ...gsImageArgs(settings),
          '-dNOPAUSE',
          '-dQUIET',
          '-dBATCH',
          '-dSAFER',
          `-sOutputFile=${output}`,
          input,
        ],
        { timeout: CONVERT_TIMEOUT, maxBuffer: 1 << 24 },
      );
    } catch (err) {
      if (/password|encrypt/i.test(`${err.stderr || ''}`)) {
        throw new ToolError('This PDF is password-protected. Unlock it first, then try again.');
      }
      throw new ToolError('Ghostscript could not compress this file. It may be corrupt.');
    }

    const buffer = await readFile(output);
    // Compression is lossy in effort but must never be lossy in value: if the
    // rewrite came out larger, hand back the original instead.
    if (buffer.length >= file.buffer.length) {
      return {
        buffer: file.buffer,
        filename: withExtension(file.originalname, 'pdf'),
        note: 'This file was already well compressed, so the original is unchanged.',
      };
    }

    return { buffer, filename: withExtension(file.originalname, 'pdf') };
  });
}
