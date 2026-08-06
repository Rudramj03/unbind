/* Unbind — client workbench.
   Files stay in the browser until Run is pressed; nothing is uploaded before
   that. pdf-lib is used locally to read page counts and spot locked files. */

const { PDFDocument } = window.PDFLib;

const PDF_ONLY = ['pdf'];
const DOC_INPUTS = ['doc', 'docx', 'odt', 'rtf', 'txt'];
const IMAGE_INPUTS = ['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff', 'gif', 'avif', 'heic', 'heif'];

const TOOLS = {
  unlock:            { label: 'Unlock PDF',          accepts: PDF_ONLY,     multiple: false, verb: 'Unlock' },
  protect:           { label: 'Protect PDF',         accepts: PDF_ONLY,     multiple: false, verb: 'Protect' },
  'pdf-to-word':     { label: 'PDF to Word',         accepts: PDF_ONLY,     multiple: false, verb: 'Convert' },
  'word-to-pdf':     { label: 'Word to PDF',         accepts: DOC_INPUTS,   multiple: false, verb: 'Convert' },
  merge:             { label: 'Merge PDFs',          accepts: PDF_ONLY,     multiple: true,  verb: 'Merge' },
  split:             { label: 'Split PDF',           accepts: PDF_ONLY,     multiple: false, verb: 'Split' },
  compress:          { label: 'Compress PDF',        accepts: PDF_ONLY,     multiple: false, verb: 'Compress' },
  ocr:               { label: 'Make PDF searchable', accepts: PDF_ONLY,     multiple: false, verb: 'Read the text' },
  'compress-image':  { label: 'Reduce image size',   accepts: IMAGE_INPUTS, multiple: false, verb: 'Reduce' },
  'convert-image':   { label: 'Change image format', accepts: IMAGE_INPUTS, multiple: false, verb: 'Convert' },
  'image-to-pdf':    { label: 'Images to PDF',       accepts: IMAGE_INPUTS, multiple: true,  verb: 'Build PDF' },
  'pdf-to-image':    { label: 'PDF to images',       accepts: PDF_ONLY,     multiple: false, verb: 'Render' },
};

/** Both grids behave as one picker. */
const toolButtons = () => document.querySelectorAll('.tool');

const el = (id) => document.getElementById(id);

const dom = {
  dropzone:   el('dropzone'),
  fileInput:  el('fileInput'),
  filesPanel: el('filesPanel'),
  filelist:   el('filelist'),
  filesTally: el('filesTally'),
  orderHint:  el('orderHint'),
  clearFiles: el('clearFiles'),
  tools:      el('tools'),
  imageTools: el('imageTools'),
  toolHint:   el('toolHint'),
  runPanel:   el('runPanel'),
  runTitle:   el('runTitle'),
  options:    el('options'),
  runBtn:     el('runBtn'),
  cancelBtn:  el('cancelBtn'),
  progress:   el('progress'),
  progressBar: el('progressBar'),
  status:     el('status'),
  result:     el('result'),
  resultName: el('resultName'),
  resultMeta: el('resultMeta'),
  download:   el('resultDownload'),
  dismiss:    el('resultDismiss'),
  alert:      el('alert'),
};

const state = {
  files: [],       // { id, file, pages, locked, ext }
  tool: null,
  busy: false,
  objectUrl: null,
  xhr: null,
};

let nextId = 1;

/* ------------------------------------------------------------- helpers */

const extOf = (name) => (name.split('.').pop() || '').toLowerCase();

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

function showAlert(message) {
  dom.alert.textContent = message;
  dom.alert.hidden = !message;
}

function setStatus(text, working = false) {
  dom.status.textContent = text;
  dom.status.classList.toggle('is-working', working);
}

/**
 * Hides the finished file and lets go of it. The blob stays in memory for as
 * long as its object URL exists, so dismissing has to revoke the URL rather
 * than only hide the panel — otherwise a run of large files piles up.
 */
function clearResult() {
  dom.result.hidden = true;
  dom.resultName.textContent = '';
  dom.resultMeta.textContent = '';
  dom.download.removeAttribute('href');

  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
  }
}

/* --------------------------------------------------------- file intake */

/** Reads page count, pixel size and lock state without sending the file anywhere. */
async function inspect(entry) {
  if (entry.ext === 'pdf') {
    try {
      const doc = await PDFDocument.load(await entry.file.arrayBuffer(), { ignoreEncryption: false });
      entry.pages = doc.getPageCount();
    } catch (err) {
      if (/encrypted/i.test(err.message)) entry.locked = true;
    }
    return;
  }

  if (!IMAGE_INPUTS.includes(entry.ext)) return;
  // The browser decodes it locally, so we can show dimensions before upload.
  // HEIC and some TIFFs will not decode here; the size is simply left off.
  try {
    const bitmap = await createImageBitmap(entry.file);
    entry.dimensions = `${bitmap.width}×${bitmap.height}`;
    bitmap.close();
  } catch {
    entry.dimensions = null;
  }
}

async function addFiles(fileList) {
  const incoming = Array.from(fileList || []);
  if (!incoming.length) return;

  const allowed = new Set([...PDF_ONLY, ...DOC_INPUTS, ...IMAGE_INPUTS]);
  const rejected = [];

  for (const file of incoming) {
    const ext = extOf(file.name);
    if (!allowed.has(ext)) { rejected.push(file.name); continue; }
    if (state.files.some((f) => f.file.name === file.name && f.file.size === file.size)) continue;
    state.files.push({ id: nextId++, file, ext, pages: null, dimensions: null, locked: false, inspected: false });
  }

  showAlert(rejected.length
    ? `Unbind does not handle ${rejected.join(', ')}. Use a PDF, a Word document or an image.`
    : '');

  renderFiles();
  await Promise.all(state.files.filter((f) => !f.inspected).map(async (f) => { f.inspected = true; await inspect(f); }));
  renderFiles();
  refreshTools();

  // A locked PDF has exactly one sensible next step, so offer it.
  if (!state.tool && state.files.some((f) => f.locked)) selectTool('unlock');
}

function removeFile(id) {
  state.files = state.files.filter((f) => f.id !== id);
  renderFiles();
  refreshTools();
}

/* ------------------------------------------------------------ rendering */

function renderFiles() {
  const { files } = state;
  dom.filesPanel.hidden = files.length === 0;
  if (!files.length) { dom.runPanel.hidden = true; return; }

  const total = files.reduce((sum, f) => sum + f.file.size, 0);
  dom.filesTally.textContent = `${files.length} file${files.length === 1 ? '' : 's'} · ${formatBytes(total)}`;

  // Both joining tools care about order, so both get drag handles.
  const sortable = (state.tool === 'merge' || state.tool === 'image-to-pdf') && files.length > 1;
  dom.filelist.classList.toggle('is-sortable', sortable);
  dom.orderHint.hidden = !sortable;

  dom.filelist.innerHTML = '';
  for (const entry of files) {
    const li = document.createElement('li');
    li.className = 'fileitem';
    li.dataset.id = String(entry.id);
    li.draggable = sortable;

    const details = [entry.ext.toUpperCase(), formatBytes(entry.file.size)];
    if (entry.pages) details.push(`${entry.pages} page${entry.pages === 1 ? '' : 's'}`);
    if (entry.dimensions) details.push(`${entry.dimensions} px`);

    li.innerHTML = `
      <span class="fileitem__grip" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
          <circle cx="6" cy="4" r="1.3"/><circle cx="10" cy="4" r="1.3"/>
          <circle cx="6" cy="8" r="1.3"/><circle cx="10" cy="8" r="1.3"/>
          <circle cx="6" cy="12" r="1.3"/><circle cx="10" cy="12" r="1.3"/>
        </svg>
      </span>
      <span class="fileitem__body">
        <span class="fileitem__name"></span>
        <span class="fileitem__meta">${details.join(' · ')}${entry.locked ? ' · <span class="locked">password protected</span>' : ''}</span>
      </span>
      <button class="fileitem__remove" type="button" aria-label="Remove">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
          <path d="M4 4l8 8M12 4l-8 8"/>
        </svg>
      </button>`;

    li.querySelector('.fileitem__name').textContent = entry.file.name;
    li.querySelector('.fileitem__remove').addEventListener('click', () => removeFile(entry.id));
    dom.filelist.appendChild(li);
  }
}

/** Greys out tools that cannot act on what is currently loaded. */
function refreshTools() {
  const exts = state.files.map((f) => f.ext);
  let blockedByCount = false;
  let anyUsable = false;

  for (const button of toolButtons()) {
    const tool = TOOLS[button.dataset.tool];
    const typeOk = exts.every((e) => tool.accepts.includes(e));
    const countOk = tool.multiple || exts.length <= 1;
    const usable = !exts.length || (typeOk && countOk);

    button.disabled = !usable;
    if (usable) anyUsable = true;
    else if (typeOk && !countOk) blockedByCount = true;
    if (!usable && state.tool === button.dataset.tool) selectTool(null);
  }

  // Only explain a dimmed tool when the reason is not already obvious from its
  // name: "Word to PDF" being unavailable for a PDF needs no commentary.
  const kinds = [...new Set(exts)].map((e) => `.${e}`).join(', ');
  let hint = '';
  if (exts.length && !anyUsable) {
    hint = `No tool here takes ${kinds} files together. Try removing some.`;
  } else if (blockedByCount) {
    hint = 'The dimmed tools work on one file at a time. Merge joins them, or remove files to use the others.';
  }
  dom.toolHint.textContent = hint;
  dom.toolHint.hidden = !hint;

  if (state.tool) renderOptions();
}

/* -------------------------------------------------------------- options */

function field(label, help, control) {
  return `<div class="field">
    <label class="field__label" for="${control.id}">${label}</label>
    ${control.html}
    ${help ? `<p class="field__help">${help}</p>` : ''}
  </div>`;
}

function passwordInput(id, placeholder) {
  return {
    id,
    html: `<div class="password">
      <input class="input" type="password" id="${id}" placeholder="${placeholder}" autocomplete="off" spellcheck="false">
      <button class="password__toggle" type="button" data-toggle="${id}">Show</button>
    </div>`,
  };
}

/** Tesseract language packs installed on the server. */
const LANGUAGES = [
  { code: 'eng', name: 'English' },
  { code: 'hin', name: 'Hindi' },
  { code: 'ben', name: 'Bengali' },
  { code: 'fra', name: 'French' },
  { code: 'deu', name: 'German' },
  { code: 'spa', name: 'Spanish' },
];

/** Languages combine, so these are checkboxes rather than a single choice. */
function languagePicker() {
  return `<div class="choices">${LANGUAGES.map((l) => `
    <label class="choice choice--compact">
      <input type="checkbox" name="languages" value="${l.code}" ${l.code === 'eng' ? 'checked' : ''}>
      <strong>${l.name}</strong>
    </label>`).join('')}</div>`;
}

/** Items are laid out in the order given; `checked` marks the default. */
function choices(name, items) {
  const fallback = items.findIndex((i) => i.checked);
  return `<div class="choices">${items.map((item, i) => `
    <label class="choice">
      <input type="radio" name="${name}" value="${item.value}"
             ${(fallback === -1 ? i === 0 : item.checked) ? 'checked' : ''}>
      <strong>${item.title}</strong>
      <small>${item.note}</small>
    </label>`).join('')}</div>`;
}

const OPTION_VIEWS = {
  unlock: () => field(
    'Password',
    'Leave this empty if the PDF opens without a password but blocks printing or copying.',
    passwordInput('password', 'The password that opens the file'),
  ),

  protect: () => field(
    'New password',
    'Anyone opening the file will need this. There is no way to recover it.',
    passwordInput('password', 'At least 4 characters'),
  ),

  merge: () => '<p class="field__help">Files are joined top to bottom. Drag them in the list above to change the order.</p>',

  split: () => `
    <div class="field field--wide">
      <span class="field__label">What to split</span>
      ${choices('mode', [
        { value: 'ranges', title: 'A page range', note: 'One PDF with just those pages', checked: true },
        { value: 'each',   title: 'Every page',   note: 'A zip with one PDF per page' },
      ])}
    </div>
    <div class="field field--narrow" id="rangeField">
      <label class="field__label" for="ranges">Pages</label>
      <input class="input input--mono" type="text" id="ranges" placeholder="1-3, 7, 12-" autocomplete="off">
      <p class="field__help">Use commas for separate pieces. Leave the end off a range to run to the last page.</p>
    </div>`,

  ocr: () => `
    <div class="field field--wide">
      <span class="field__label">Language of the text</span>
      ${languagePicker()}
      <p class="field__help">Pick every language that appears in the document.</p>
    </div>
    <div class="field field--wide">
      <span class="field__label">Pages that already have text</span>
      ${choices('mode', [
        { value: 'skip',  title: 'Leave them alone', note: 'Only reads pages with no text', checked: true },
        { value: 'force', title: 'Redo it anyway',   note: 'Re-reads every page from the image' },
      ])}
    </div>
    <p class="field__help">Scans take a while — roughly a few seconds a page.</p>`,

  'pdf-to-word': () => `
    <label class="toggle">
      <input type="checkbox" id="ocrToggle">
      <span class="toggle__box" aria-hidden="true"></span>
      <span class="toggle__text">
        <strong>Read the text first (OCR)</strong>
        <small>Turn this on for scans. Without it, a scanned page converts as a picture with no editable text.</small>
      </span>
    </label>
    <div class="field field--wide" id="ocrLangField" hidden>
      <span class="field__label">Language of the text</span>
      ${languagePicker()}
    </div>`,

  'compress-image': () => `
    <div class="field field--wide">
      <span class="field__label">Quality</span>
      ${choices('level', [
        { value: 'light',    title: 'Light',    note: 'Barely touched' },
        { value: 'balanced', title: 'Balanced', note: 'Good for web and email', checked: true },
        { value: 'strong',   title: 'Strong',   note: 'Smallest file' },
      ])}
    </div>
    <div class="field field--wide">
      <span class="field__label">Largest width</span>
      ${choices('maxWidth', [
        { value: 'original', title: 'Leave as is', note: 'Keep the full size', checked: true },
        { value: '2560',     title: '2560 px',     note: 'Large screens' },
        { value: '1920',     title: '1920 px',     note: 'Full HD' },
        { value: '1280',     title: '1280 px',     note: 'Web and email' },
        { value: '800',      title: '800 px',      note: 'Thumbnails' },
      ])}
      <p class="field__help">Images already narrower than this are left alone.</p>
    </div>`,

  'convert-image': () => `<div class="field field--wide">
    <span class="field__label">Save as</span>
    ${choices('format', [
      { value: 'jpeg', title: 'JPG',  note: 'Smallest, no transparency', checked: true },
      { value: 'png',  title: 'PNG',  note: 'Lossless, keeps transparency' },
      { value: 'webp', title: 'WebP', note: 'Small and keeps transparency' },
    ])}
  </div>`,

  'image-to-pdf': () => `<div class="field field--wide">
    <span class="field__label">Page size</span>
    ${choices('pageSize', [
      { value: 'image', title: 'Match the image', note: 'Each page is the picture’s own size', checked: true },
      { value: 'a4',    title: 'Fit to A4',       note: 'Centred on an A4 page with a margin' },
    ])}
    <p class="field__help">Pages come out in the order above. Drag the list to change it.</p>
  </div>`,

  'pdf-to-image': () => `
    <div class="field field--wide">
      <span class="field__label">Save pages as</span>
      ${choices('format', [
        { value: 'jpeg', title: 'JPG', note: 'Smaller files', checked: true },
        { value: 'png',  title: 'PNG', note: 'Sharper text and lines' },
      ])}
    </div>
    <div class="field field--wide">
      <span class="field__label">Detail</span>
      ${choices('dpi', [
        { value: '72',  title: '72 dpi',  note: 'Screen previews' },
        { value: '150', title: '150 dpi', note: 'Good all round', checked: true },
        { value: '300', title: '300 dpi', note: 'Print quality, large files' },
      ])}
      <p class="field__help">A PDF with more than one page comes back as a zip.</p>
    </div>`,

  // Ordered from gentlest to hardest, so the row reads as a scale.
  compress: () => `<div class="field field--wide">
    <span class="field__label">How hard to squeeze</span>
    ${choices('level', [
      { value: 'light',    title: 'Light',    note: 'Keeps print quality — 300 dpi' },
      { value: 'balanced', title: 'Balanced', note: 'Good on screen and in print — 150 dpi', checked: true },
      { value: 'strong',   title: 'Strong',   note: 'Smallest file, softer images — 72 dpi' },
    ])}
  </div>`,
};

function renderOptions() {
  const tool = TOOLS[state.tool];
  dom.runTitle.textContent = `${tool.label} — settings`;
  dom.runBtn.textContent = tool.verb;
  dom.options.innerHTML = OPTION_VIEWS[state.tool] ? OPTION_VIEWS[state.tool]() : '';

  for (const toggle of dom.options.querySelectorAll('[data-toggle]')) {
    toggle.addEventListener('click', () => {
      const input = el(toggle.dataset.toggle);
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      toggle.textContent = hidden ? 'Hide' : 'Show';
      input.focus();
    });
  }

  // The language picker is only relevant once OCR is switched on.
  const ocrToggle = el('ocrToggle');
  const ocrLangField = el('ocrLangField');
  if (ocrToggle && ocrLangField) {
    const sync = () => { ocrLangField.hidden = !ocrToggle.checked; };
    ocrToggle.addEventListener('change', sync);
    sync();
  }

  // The page-range box only applies to one of the two split modes.
  const rangeField = el('rangeField');
  if (rangeField) {
    const sync = () => {
      const mode = dom.options.querySelector('input[name="mode"]:checked')?.value;
      rangeField.hidden = mode !== 'ranges';
    };
    dom.options.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', sync));
    sync();
  }
}

function selectTool(name) {
  state.tool = name;

  for (const button of toolButtons()) {
    button.setAttribute('aria-checked', String(button.dataset.tool === name));
  }

  dom.runPanel.hidden = !name || state.files.length === 0;
  clearResult();
  showAlert('');
  setStatus('');

  if (name) renderOptions();
  renderFiles();
}

/* ------------------------------------------------------------------ run */

function collectOptions() {
  const body = {};
  const password = el('password');
  if (password) body.password = password.value;

  const mode = dom.options.querySelector('input[name="mode"]:checked');
  if (mode) body.mode = mode.value;

  const ranges = el('ranges');
  if (ranges) body.ranges = ranges.value;

  for (const name of ['level', 'maxWidth', 'format', 'pageSize', 'dpi', 'mode']) {
    const picked = dom.options.querySelector(`input[name="${name}"]:checked`);
    if (picked) body[name] = picked.value;
  }

  // Languages combine into one tesseract argument, e.g. "eng+hin".
  const langs = [...dom.options.querySelectorAll('input[name="languages"]:checked')].map((i) => i.value);
  if (langs.length) body.languages = langs.join('+');

  const ocrToggle = el('ocrToggle');
  if (ocrToggle) body.ocr = String(ocrToggle.checked);

  return body;
}

/**
 * Sends the job and reports upload progress.
 *
 * This is XMLHttpRequest rather than fetch because fetch cannot report how
 * much of a request body has gone out, and with a 100 MB ceiling the upload
 * is often the longest part of the wait. Once the bytes are sent there is
 * nothing further to measure — the server is working — so the bar switches
 * to an indeterminate sweep instead of pretending to know a percentage.
 */
function send(tool, form, { onUpload, onProcessing }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    state.xhr = xhr;

    xhr.open('POST', `/api/${tool}`);
    xhr.responseType = 'blob';

    xhr.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable) onUpload(e.loaded / e.total);
    });
    xhr.upload.addEventListener('load', () => onProcessing());

    xhr.addEventListener('load', async () => {
      const blob = xhr.response;
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({
          blob,
          filename: xhr.getResponseHeader('X-Unbind-Filename'),
          note: xhr.getResponseHeader('X-Unbind-Note'),
        });
        return;
      }
      // Errors come back as JSON even though we asked for a blob.
      let message = 'That did not work. Try again.';
      try {
        message = JSON.parse(await blob.text()).error || message;
      } catch { /* keep the fallback */ }
      reject(new Error(message));
    });

    xhr.addEventListener('error', () => reject(new Error('The connection dropped before the file arrived.')));
    xhr.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled.'), { cancelled: true })));

    xhr.send(form);
  });
}

function setProgress(fraction) {
  dom.progress.hidden = false;
  if (fraction === null) {
    dom.progress.classList.add('is-indeterminate');
    dom.progressBar.style.width = '';
  } else {
    dom.progress.classList.remove('is-indeterminate');
    dom.progressBar.style.width = `${Math.round(fraction * 100)}%`;
  }
}

function hideProgress() {
  dom.progress.hidden = true;
  dom.progress.classList.remove('is-indeterminate');
  dom.progressBar.style.width = '0%';
}

async function run() {
  if (state.busy || !state.tool || !state.files.length) return;

  const tool = TOOLS[state.tool];
  // Merging one file is a no-op; building a PDF from one image is not.
  if (state.tool === 'merge' && state.files.length < 2) {
    showAlert('Add at least two PDFs to merge.');
    return;
  }

  state.busy = true;
  dom.runBtn.disabled = true;
  dom.cancelBtn.hidden = false;
  clearResult();
  showAlert('');
  setStatus('Uploading', true);
  setProgress(0);

  const form = new FormData();
  for (const entry of state.files) form.append('files', entry.file, entry.file.name);
  for (const [key, value] of Object.entries(collectOptions())) form.append(key, value);

  try {
    const sent = await send(state.tool, form, {
      onUpload: (f) => setProgress(f),
      onProcessing: () => { setStatus('Working', true); setProgress(null); },
    });

    const blob = sent.blob;
    const filename = sent.filename ? decodeURIComponent(sent.filename) : 'unbind-output';
    const note = sent.note;

    state.objectUrl = URL.createObjectURL(blob);

    dom.download.href = state.objectUrl;
    dom.download.setAttribute('download', filename);
    dom.resultName.textContent = filename;

    const before = state.files.reduce((sum, f) => sum + f.file.size, 0);
    const shrinks = state.tool === 'compress' || state.tool === 'compress-image';
    const change = shrinks && blob.size < before
      ? ` · ${Math.round((1 - blob.size / before) * 100)}% smaller`
      : '';
    dom.resultMeta.textContent = `${formatBytes(blob.size)}${change}${note ? ` · ${decodeURIComponent(note)}` : ''}`;

    dom.result.hidden = false;
    setStatus('Done');
    dom.result.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  } catch (err) {
    setStatus('');
    showAlert(err.cancelled ? '' : err.message);
  } finally {
    state.busy = false;
    state.xhr = null;
    dom.runBtn.disabled = false;
    dom.cancelBtn.hidden = true;
    hideProgress();
  }
}

/* -------------------------------------------------------- drag and drop */

function bindDropzone() {
  const zone = dom.dropzone;

  ['dragenter', 'dragover'].forEach((type) => zone.addEventListener(type, (e) => {
    e.preventDefault();
    zone.classList.add('is-over');
  }));

  ['dragleave', 'dragend'].forEach((type) => zone.addEventListener(type, (e) => {
    if (e.type === 'dragleave' && zone.contains(e.relatedTarget)) return;
    zone.classList.remove('is-over');
  }));

  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('is-over');
    addFiles(e.dataTransfer.files);
  });

  zone.addEventListener('click', () => dom.fileInput.click());
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dom.fileInput.click(); }
  });

  // Dropping anywhere else on the page should not navigate away from it.
  ['dragover', 'drop'].forEach((type) => window.addEventListener(type, (e) => {
    if (!zone.contains(e.target)) e.preventDefault();
  }));
}

/** Reordering for merge, so the joined document comes out in the right order. */
function bindReorder() {
  let dragged = null;

  dom.filelist.addEventListener('dragstart', (e) => {
    const item = e.target.closest('.fileitem');
    if (!item || !item.draggable) return;
    dragged = item;
    item.classList.add('is-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.dataset.id);
  });

  dom.filelist.addEventListener('dragover', (e) => {
    if (!dragged) return;
    e.preventDefault();
    const over = e.target.closest('.fileitem');
    if (!over || over === dragged) return;

    dom.filelist.querySelectorAll('.is-drop-target').forEach((n) => n.classList.remove('is-drop-target'));
    over.classList.add('is-drop-target');

    const box = over.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    dom.filelist.insertBefore(dragged, after ? over.nextSibling : over);
  });

  dom.filelist.addEventListener('dragend', () => {
    if (!dragged) return;
    dragged.classList.remove('is-dragging');
    dom.filelist.querySelectorAll('.is-drop-target').forEach((n) => n.classList.remove('is-drop-target'));
    dragged = null;

    const order = Array.from(dom.filelist.children).map((n) => Number(n.dataset.id));
    state.files.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  });
}

/* ------------------------------------------------------------------ init */

bindDropzone();
bindReorder();

dom.fileInput.addEventListener('change', (e) => {
  addFiles(e.target.files);
  e.target.value = '';
});

document.querySelectorAll('[data-browse]').forEach((btn) => {
  btn.addEventListener('click', () => dom.fileInput.click());
});

dom.clearFiles.addEventListener('click', () => {
  state.files = [];
  selectTool(null);
  renderFiles();
  refreshTools();
});

for (const grid of [dom.tools, dom.imageTools]) {
  grid.addEventListener('click', (e) => {
    const button = e.target.closest('.tool');
    if (!button || button.disabled) return;
    selectTool(button.dataset.tool === state.tool ? null : button.dataset.tool);
    if (state.tool) dom.runPanel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
}

dom.runBtn.addEventListener('click', run);

dom.cancelBtn.addEventListener('click', () => {
  // Aborting stops the upload immediately; a job already running on the server
  // finishes on its own and its result is simply discarded.
  if (state.xhr) state.xhr.abort();
  setStatus('Cancelled');
});

dom.dismiss.addEventListener('click', () => {
  clearResult();
  setStatus('');
  dom.runBtn.focus();
});

dom.options.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); run(); }
});
