import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';

import { ToolError, withExtension } from './tools.js';

const run = promisify(execFile);
const GS = '/usr/bin/gs';
const RENDER_TIMEOUT = 120_000;

/** Formats sharp will read here. HEIC covers photos straight off an iPhone. */
export const IMAGE_INPUTS = ['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.gif', '.avif', '.heic', '.heif'];

const OUTPUT_FORMATS = {
  jpeg: { ext: 'jpg', mime: 'image/jpeg' },
  png: { ext: 'png', mime: 'image/png' },
  webp: { ext: 'webp', mime: 'image/webp' },
};

/** Quality settings per level, per encoder. */
const LEVELS = {
  light: { jpeg: 88, webp: 88, effort: 4 },
  balanced: { jpeg: 74, webp: 76, effort: 5 },
  strong: { jpeg: 55, webp: 58, effort: 6 },
};

const WIDTHS = { original: null, 2560: 2560, 1920: 1920, 1280: 1280, 800: 800 };

async function withWorkspace(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'unbind-img-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// HEIF brands that carry HEVC-coded images — what an iPhone produces. Whether
// they decode depends on libheif having an HEVC decoder, which is a build-time
// choice we cannot detect ahead of time, so a failure is reported for what it
// is rather than as "this is not an image".
const HEVC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis']);

function isHevcHeif(buffer) {
  if (buffer.length < 12) return false;
  if (buffer.toString('latin1', 4, 8) !== 'ftyp') return false;
  return HEVC_BRANDS.has(buffer.toString('latin1', 8, 12));
}

/**
 * Opens an image and reads its metadata, turning sharp's errors into ones a
 * person can act on.
 */
async function read(buffer, label) {
  // rotate() with no argument applies the EXIF orientation and then drops it,
  // so a photo taken sideways on a phone comes out the right way up.
  const image = sharp(buffer, { failOn: 'error', animated: false }).rotate();
  try {
    const meta = await image.metadata();
    if (!meta.width || !meta.height) throw new Error('no dimensions');
    return { image, meta };
  } catch {
    if (isHevcHeif(buffer)) {
      throw new ToolError(
        `${label || 'That file'} is an HEVC-coded HEIC, which this server has no decoder for. ` +
          'On an iPhone, Settings → Camera → Formats → Most Compatible saves JPGs instead.',
      );
    }
    throw new ToolError(`${label || 'That file'} is not an image we can read.`);
  }
}

/** Picks the encoder to write back out with. */
function encoderFor(format, meta) {
  if (OUTPUT_FORMATS[format]) return format;
  // Keep the format it arrived in where we can write it; anything exotic
  // (TIFF, HEIC, GIF) becomes a PNG when transparent and a JPEG when not.
  if (meta.format === 'png' || meta.format === 'webp' || meta.format === 'jpeg') return meta.format;
  return meta.hasAlpha ? 'png' : 'jpeg';
}

/**
 * Encodes to PNG twice and keeps whichever came out smaller.
 *
 * Palette quantisation is a large win on screenshots and flat graphics and a
 * large loss on photographs, where dithering adds noise that PNG then has to
 * store. Which one wins is not predictable from the file alone, so both are
 * tried. Palette PNGs keep transparency through a tRNS chunk, so nothing is
 * lost by picking one.
 *
 * adaptiveFiltering is off by default in sharp and matters enormously: without
 * it a smooth gradient barely compresses at all (one 357 KB photo re-encoded
 * to 6 MB), and with it the same photo lands at 82 KB.
 */
async function encodePng(pipeline, effort) {
  const plain = await pipeline
    .clone()
    .png({ compressionLevel: 9, palette: false, adaptiveFiltering: true })
    .toBuffer();

  let paletted;
  try {
    paletted = await pipeline.clone().png({ compressionLevel: 9, palette: true, effort }).toBuffer();
  } catch {
    return plain; // quantisation can refuse very large images
  }

  return paletted.length < plain.length ? paletted : plain;
}

async function applyEncoder(pipeline, encoder, level) {
  const q = LEVELS[level] || LEVELS.balanced;
  if (encoder === 'jpeg') return pipeline.jpeg({ quality: q.jpeg, mozjpeg: true }).toBuffer();
  if (encoder === 'webp') return pipeline.webp({ quality: q.webp, effort: q.effort }).toBuffer();
  return encodePng(pipeline, q.effort);
}

/* ------------------------------------------------------------------ tools */

/**
 * Shrinks an image by re-encoding it and, optionally, capping its width.
 * Never returns something larger than it was given.
 */
export async function compressImage(file, { level = 'balanced', maxWidth = 'original' } = {}) {
  if (!LEVELS[level]) throw new ToolError('Pick one of the three quality levels.');
  if (!(maxWidth in WIDTHS)) throw new ToolError('Pick one of the offered widths.');

  const { image, meta } = await read(file.buffer);
  const cap = WIDTHS[maxWidth];
  const encoder = encoderFor(null, meta);

  let pipeline = image;
  if (cap && meta.width > cap) pipeline = pipeline.resize({ width: cap, withoutEnlargement: true });

  const buffer = await applyEncoder(pipeline, encoder, level);
  const out = await sharp(buffer).metadata();
  const filename = withExtension(file.originalname, OUTPUT_FORMATS[encoder].ext);

  if (buffer.length >= file.buffer.length) {
    return {
      buffer: file.buffer,
      filename: withExtension(file.originalname, OUTPUT_FORMATS[encoderFor(null, meta)].ext),
      note: 'This image was already smaller than anything we could make, so the original is unchanged.',
    };
  }

  return {
    buffer,
    filename,
    note: cap && meta.width > cap ? `Resized from ${meta.width}px to ${out.width}px wide.` : undefined,
  };
}

/** Rewrites an image in a different format. */
export async function convertImage(file, { format = 'jpeg', level = 'light' } = {}) {
  const target = OUTPUT_FORMATS[format];
  if (!target) throw new ToolError('Choose JPG, PNG or WebP.');

  const { image, meta } = await read(file.buffer);

  let pipeline = image;
  // JPEG has no alpha channel, so transparency has to land on something.
  if (format === 'jpeg' && meta.hasAlpha) pipeline = pipeline.flatten({ background: '#ffffff' });

  const buffer = await applyEncoder(pipeline, format, level);
  return {
    buffer,
    filename: withExtension(file.originalname, target.ext),
    note: format === 'jpeg' && meta.hasAlpha ? 'Transparency was filled with white, which JPG requires.' : undefined,
  };
}

const A4 = { width: 595.28, height: 841.89 };

/** Places each image on its own page, in the order given. */
export async function imagesToPdf(files, { pageSize = 'image' } = {}) {
  if (!files.length) throw new ToolError('Add at least one image.');
  if (pageSize !== 'image' && pageSize !== 'a4') throw new ToolError('Choose a page size.');

  const doc = await PDFDocument.create();

  for (const file of files) {
    const label = `"${path.basename(file.originalname)}"`;
    const { image, meta } = await read(file.buffer, label);

    // pdf-lib embeds JPEG and PNG only, so everything else is re-encoded.
    // Transparency is flattened because a PDF page has no alpha behind it.
    const asPng = meta.hasAlpha && meta.format === 'png';
    const bytes = asPng
      ? await image.png().toBuffer()
      : await image.flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true }).toBuffer();

    const embedded = asPng ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);

    if (pageSize === 'a4') {
      const portrait = embedded.height >= embedded.width;
      const page = doc.addPage(portrait ? [A4.width, A4.height] : [A4.height, A4.width]);
      const margin = 28;
      const scale = Math.min(
        (page.getWidth() - margin * 2) / embedded.width,
        (page.getHeight() - margin * 2) / embedded.height,
      );
      const w = embedded.width * scale;
      const h = embedded.height * scale;
      page.drawImage(embedded, {
        x: (page.getWidth() - w) / 2,
        y: (page.getHeight() - h) / 2,
        width: w,
        height: h,
      });
    } else {
      const page = doc.addPage([embedded.width, embedded.height]);
      page.drawImage(embedded, { x: 0, y: 0, width: embedded.width, height: embedded.height });
    }
  }

  const stem = files.length === 1 ? path.parse(path.basename(files[0].originalname)).name : 'images';
  return { buffer: Buffer.from(await doc.save()), filename: `${stem || 'images'}.pdf` };
}

const DPIS = { 72: 72, 150: 150, 300: 300 };

/** Renders every page of a PDF to an image, zipped when there is more than one. */
export async function pdfToImages(file, { format = 'jpeg', dpi = '150' } = {}) {
  if (format !== 'jpeg' && format !== 'png') throw new ToolError('Choose JPG or PNG.');
  const resolution = DPIS[String(dpi)];
  if (!resolution) throw new ToolError('Choose 72, 150 or 300 dpi.');

  // Ghostscript writes a blank page for an encrypted PDF rather than failing,
  // so the same guard the PDF tools use applies here.
  try {
    await PDFDocument.load(file.buffer, { ignoreEncryption: false });
  } catch (err) {
    if (/encrypted/i.test(err.message)) {
      throw new ToolError('This PDF is password-protected. Unlock it first, then try again.');
    }
    throw new ToolError('That file is not a readable PDF.');
  }

  return withWorkspace(async (dir) => {
    const input = path.join(dir, 'in.pdf');
    await writeFile(input, file.buffer);

    const ext = format === 'png' ? 'png' : 'jpg';
    const device = format === 'png' ? 'png16m' : 'jpeg';
    const pattern = path.join(dir, `page-%03d.${ext}`);

    try {
      await run(
        GS,
        [
          `-sDEVICE=${device}`,
          `-r${resolution}`,
          '-dTextAlphaBits=4',
          '-dGraphicsAlphaBits=4',
          ...(format === 'jpeg' ? ['-dJPEGQ=88'] : []),
          '-dNOPAUSE',
          '-dQUIET',
          '-dBATCH',
          '-dSAFER',
          `-sOutputFile=${pattern}`,
          input,
        ],
        { timeout: RENDER_TIMEOUT, maxBuffer: 1 << 24 },
      );
    } catch (err) {
      console.error('[gs render]', err.message);
      throw new ToolError('This PDF could not be rendered. Very large pages can exhaust the renderer.');
    }

    const produced = (await readdir(dir)).filter((f) => f.endsWith(`.${ext}`)).sort();
    if (!produced.length) throw new ToolError('No pages came out of that PDF.');

    const stem = path.parse(path.basename(file.originalname)).name || 'document';

    if (produced.length === 1) {
      return {
        buffer: await readFile(path.join(dir, produced[0])),
        filename: `${stem}.${ext}`,
      };
    }

    const parts = [];
    for (const name of produced) {
      const page = name.match(/page-(\d+)/)?.[1] ?? '000';
      parts.push({
        buffer: await readFile(path.join(dir, name)),
        filename: `${stem}-page-${page}.${ext}`,
      });
    }
    return { parts, filename: `${stem}-${ext}.zip` };
  });
}
