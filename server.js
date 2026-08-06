import express from 'express';
import multer from 'multer';
import archiver from 'archiver';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  ToolError,
  unlockPdf,
  protectPdf,
  pdfToWord,
  wordToPdf,
  mergePdfs,
  splitPdf,
  compressPdf,
} from './lib/tools.js';
import { runHeavy, queueStats } from './lib/queue.js';
import { ocrPdf, OCR_LANGUAGES } from './lib/ocr.js';
import {
  IMAGE_INPUTS,
  compressImage,
  convertImage,
  imagesToPdf,
  pdfToImages,
} from './lib/images.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT) || 3000;
const MAX_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_FILES = 20;

const app = express();
app.disable('x-powered-by');

// Behind nginx every request arrives from 127.0.0.1, so without this the
// rate limiter keys all visitors into one bucket and a single busy client
// locks out everybody. 'loopback' trusts only the local proxy, so req.ip
// becomes the rightmost address nginx appended — a client cannot spoof it by
// sending its own X-Forwarded-For.
app.set('trust proxy', 'loopback');

/* ------------------------------------------------------------- uploads */

// Files are held in memory only for the life of the request and are never
// written anywhere except a scratch directory that is deleted afterwards.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
});

const PDF_ONLY = ['.pdf'];
const DOC_INPUTS = ['.doc', '.docx', '.odt', '.rtf', '.txt'];

// Listing ten image extensions back to someone helps nobody; each input set
// gets a phrase that reads like a sentence instead.
const KIND = {
  pdf: 'a PDF',
  doc: 'a Word document — .doc, .docx, .odt, .rtf or .txt',
  image: 'an image — JPG, PNG, WebP, TIFF, GIF or AVIF',
};

const TOOLS = {
  unlock: {
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => unlockPdf(files[0], body.password || ''),
  },
  protect: {
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => protectPdf(files[0], body.password || ''),
  },
  'pdf-to-word': {
    heavy: true,
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => pdfToWord(files[0], {
      ocr: body.ocr === 'true',
      languages: String(body.languages || 'eng').split('+').filter(Boolean),
    }),
  },
  'word-to-pdf': {
    heavy: true,
    accepts: DOC_INPUTS,
    kind: KIND.doc,
    multiple: false,
    run: (files) => wordToPdf(files[0]),
  },
  merge: {
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: true,
    run: (files) => mergePdfs(files),
  },
  split: {
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => splitPdf(files[0], { mode: body.mode, ranges: body.ranges }),
  },
  compress: {
    heavy: true,
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => compressPdf(files[0], { level: body.level }),
  },

  'compress-image': {
    accepts: IMAGE_INPUTS,
    kind: KIND.image,
    multiple: false,
    run: (files, body) => compressImage(files[0], { level: body.level, maxWidth: body.maxWidth }),
  },
  'convert-image': {
    accepts: IMAGE_INPUTS,
    kind: KIND.image,
    multiple: false,
    run: (files, body) => convertImage(files[0], { format: body.format }),
  },
  'image-to-pdf': {
    accepts: IMAGE_INPUTS,
    kind: KIND.image,
    multiple: true,
    run: (files, body) => imagesToPdf(files, { pageSize: body.pageSize }),
  },
  ocr: {
    heavy: true,
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => ocrPdf(files[0], { languages: body.languages, mode: body.mode }),
  },
  'pdf-to-image': {
    heavy: true,
    accepts: PDF_ONLY,
    kind: KIND.pdf,
    multiple: false,
    run: (files, body) => pdfToImages(files[0], { format: body.format, dpi: body.dpi }),
  },
};

/* --------------------------------------------------------- rate limiting */

// A small fixed-window limiter: conversions are expensive, and one client
// should not be able to occupy every worker.
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
const hits = new Map();

function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip;
  const record = hits.get(key);

  if (!record || now - record.start > WINDOW_MS) {
    hits.set(key, { start: now, count: 1 });
  } else if (record.count >= MAX_PER_WINDOW) {
    const retryIn = Math.ceil((WINDOW_MS - (now - record.start)) / 1000);
    res.set('Retry-After', String(retryIn));
    return res.status(429).json({ error: `That is a lot of files at once. Try again in ${retryIn} seconds.` });
  } else {
    record.count += 1;
  }

  if (hits.size > 5000) {
    for (const [ip, entry] of hits) if (now - entry.start > WINDOW_MS) hits.delete(ip);
  }
  return next();
}

/* ------------------------------------------------------------------ api */

function sendFile(res, { buffer, filename, note }) {
  res.set({
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(buffer.length),
    'Content-Disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
    'X-Unbind-Filename': encodeURIComponent(filename),
    'Access-Control-Expose-Headers': 'X-Unbind-Filename, X-Unbind-Note',
  });
  if (note) res.set('X-Unbind-Note', encodeURIComponent(note));
  res.send(buffer);
}

function sendZip(res, { parts, filename }) {
  res.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${filename.replace(/"/g, '')}"`,
    'X-Unbind-Filename': encodeURIComponent(filename),
    'Access-Control-Expose-Headers': 'X-Unbind-Filename, X-Unbind-Note',
  });

  const zip = archiver('zip', { zlib: { level: 9 } });
  zip.on('error', () => res.destroy());
  zip.pipe(res);
  for (const part of parts) zip.append(part.buffer, { name: part.filename });
  zip.finalize();
}

app.post('/api/:tool', rateLimit, upload.array('files', MAX_FILES), async (req, res, next) => {
  const tool = TOOLS[req.params.tool];
  if (!tool) return res.status(404).json({ error: 'That tool does not exist.' });

  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'Add a file to get started.' });
  if (!tool.multiple && files.length > 1) {
    return res.status(400).json({ error: 'This tool works on one file at a time.' });
  }

  const wrongType = files.find((f) => !tool.accepts.includes(path.extname(f.originalname).toLowerCase()));
  if (wrongType) {
    return res.status(400).json({
      error: `${path.basename(wrongType.originalname)} is not ${tool.kind}.`,
    });
  }

  try {
    const result = tool.heavy
      ? await runHeavy(() => tool.run(files, req.body || {}))
      : await tool.run(files, req.body || {});
    return result.parts ? sendZip(res, result) : sendFile(res, result);
  } catch (err) {
    return next(err);
  }
});

app.get('/api/health', (req, res) =>
  res.json({ ok: true, queue: queueStats(), languages: Object.keys(OCR_LANGUAGES) }));

/* -------------------------------------------------------------- statics */

// pdf-lib is served from node_modules so the page has no third-party origin
// to reach at runtime.
app.get('/vendor/pdf-lib.min.js', (req, res) => {
  res.type('application/javascript').sendFile(require.resolve('pdf-lib/dist/pdf-lib.min.js'));
});

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

/* --------------------------------------------------------------- errors */

app.use((err, req, res, _next) => {
  if (err instanceof ToolError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `Files need to be under ${MAX_FILE_BYTES / 1024 / 1024} MB.` });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(413).json({ error: `Add up to ${MAX_FILES} files at a time.` });
    }
    return res.status(400).json({ error: 'That upload could not be read.' });
  }

  console.error(err);
  return res.status(500).json({ error: 'Something broke on our side. Try again.' });
});

// Loopback only: nginx is the sole way in, so its body-size cap, timeouts and
// HTTPS redirect cannot be bypassed by hitting the port directly. Matches how
// the other apps on this host bind.
app.listen(PORT, '127.0.0.1', () => {
  console.log(`Unbind is running at http://127.0.0.1:${PORT}`);
});
