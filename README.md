# Unbind

A bindery for PDFs — twelve tools that each do one job.

### Documents

| Tool | What it does | Engine |
| --- | --- | --- |
| Unlock PDF | Removes a password you know, plus permission restrictions | qpdf |
| Protect PDF | Locks a file with AES-256 encryption | qpdf |
| PDF to Word | Converts a PDF into an editable `.docx`; optional OCR first | LibreOffice (+ Tesseract) |
| Word to PDF | Converts `.doc`, `.docx`, `.odt`, `.rtf`, `.txt` into a PDF | LibreOffice |
| Merge PDFs | Joins files in the order you set | pdf-lib |
| Split PDF | Extracts a page range, or gives every page its own file | pdf-lib |
| Compress PDF | Downsamples images at three quality levels | Ghostscript |
| Make PDF searchable | OCRs a scan so its text can be selected and searched | ocrmypdf + Tesseract |

### Images

| Tool | What it does | Engine |
| --- | --- | --- |
| Reduce image size | Re-encodes and optionally caps width (2560/1920/1280/800) | sharp |
| Change image format | Rewrites as JPG, PNG or WebP | sharp |
| Images to PDF | One picture per page, at image size or fitted to A4 | sharp + pdf-lib |
| PDF to images | Renders every page as JPG or PNG at 72/150/300 dpi | Ghostscript |

Image inputs: JPG, PNG, WebP, TIFF, GIF, AVIF. HEIC is accepted but this
server's libheif has no HEVC decoder, so those files are rejected with an
explanation rather than a generic error.

## Running it

```bash
npm install
npm start            # http://localhost:3000
PORT=4173 npm start  # or pick a port
```

### System dependencies

The conversions shell out to real tools rather than approximating them:

```bash
sudo apt-get install -y qpdf ghostscript libreoffice-writer fonts-liberation \
  ocrmypdf tesseract-ocr tesseract-ocr-eng tesseract-ocr-osd \
  tesseract-ocr-hin tesseract-ocr-ben tesseract-ocr-fra tesseract-ocr-deu tesseract-ocr-spa
```

## Deployment

Live at **https://unbind.13-61-25-153.sslip.io**

| Piece | Value |
| --- | --- |
| Process | pm2 app `unbind`, `PORT=5010` |
| Proxy | `/etc/nginx/sites-available/unbind.conf` → `127.0.0.1:5010` |
| TLS | Let's Encrypt, auto-renewed by `certbot.timer` |
| Boot | `pm2-ubuntu` systemd unit, process list saved with `pm2 save` |

```bash
pm2 restart unbind      # after a code change
pm2 logs unbind         # conversion failures land here
sudo nginx -t && sudo systemctl reload nginx
```

The nginx config sets `client_max_body_size 110m` (the app's own cap is 100 MB,
plus multipart overhead) and 300 s proxy timeouts, since a conversion may run
for minutes. Both matter — nginx's 1 MB default would reject almost every real
PDF before it reached the app.

## Android app

`android/` builds a signed APK that wraps the site in a WebView, following the
same manual aapt2 → javac → d8 → apksigner flow the other apps on this host use
(no gradle, which keeps it viable on a small server).

```bash
cd android && ./build.sh      # writes ../public/unbind.apk and android/build/Unbind.apk
```

`make_icons.py` draws the launcher and splash art from the site's own mark, so
nothing binary needs to be checked in. The keystore is created on first build;
its password comes from `$KS_PASS` or `android/.ks_pass` (git-ignored — losing
it means a new signing identity and no upgrade path for installed copies).

### Why there is a JavaScript bridge

A WebView's `DownloadListener` never fires for `blob:` URLs, and every result
Unbind produces is a blob on an `<a download>`. Without help the download button
does nothing at all inside the app.

`MainActivity` injects a shim on page load that intercepts those clicks, and
`DownloadBridge` writes the bytes into Downloads — through `MediaStore` on
Android 10+, and a plain file with `WRITE_EXTERNAL_STORAGE` below that. The blob
crosses **in 384 KB slices** rather than one string: at the 100 MB upload limit a
single base64 handover would mean a ~130 MB Java string plus its JS twin, which
reliably kills a mid-range phone. Chunking keeps peak memory flat at any file
size. `MediaStore` rows are held `IS_PENDING` until the last byte lands, so no
other app sees a half-written file.

The file chooser is wired up too (`onShowFileChooser`) — without it every tool
would be unusable, since they all start by picking a file.

## How files are handled

- Nothing is uploaded until **Run** is pressed. Until then the file sits in the
  browser, where pdf-lib reads its page count and notices if it is encrypted.
- Uploads are held in memory for the length of the request. Tools that need a
  file on disk get a private scratch directory that is deleted in a `finally`
  block, whether the tool succeeded or not.
- Nothing is written to a persistent location and nothing is logged about the
  file's contents.

## Layout

```
server.js          Express routes, upload limits, rate limiting, error mapping
lib/tools.js       The seven document tools; external binaries run via execFile
lib/images.js      The four image tools (sharp, plus Ghostscript for rendering)
lib/ocr.js         Tesseract via ocrmypdf; also feeds PDF to Word on scans
lib/queue.js       Semaphore capping concurrent heavy jobs
public/index.html  Single-page workbench
public/styles.css  Design tokens and layout
public/app.js      File intake, tool selection, options, run and download
```

## Notes on the implementation

- **No shell strings.** Every external command runs through `execFile` with an
  argument array, so passwords and filenames are never parsed by a shell.
- **Ghostscript needs more than a preset.** Since 9.23 it defaults to
  `PassThroughJPEGImages`, which copies existing JPEG streams verbatim so
  `-dPDFSETTINGS` alone never downsamples anything. `lib/tools.js` turns that
  off and states image resolutions outright, which is why the three levels
  produce genuinely different files (roughly 86% / 94% / 97% smaller on a
  576 ppi scan).
- **Compression never makes things worse.** If the rewrite comes out larger
  than the original, the original is returned with a note saying so.
- **PNG needs adaptive filtering and a second opinion.** sharp defaults
  `adaptiveFiltering: false`; without it a smooth photo barely compresses (a
  357 KB PNG re-encoded to 6 MB), and with it the same file lands at 82 KB.
  Palette quantisation then wins on flat graphics and loses badly on
  photographs, so `encodePng` writes both and keeps the smaller. Palette PNGs
  carry transparency in a `tRNS` chunk, so nothing is lost either way.
- **`[hidden]` needs help.** The attribute only carries `display: none` at
  user-agent specificity, so `.btn`, `.result` and `.field` — all of which set
  `display` — silently overrode it and kept hidden elements on screen. A single
  `[hidden] { display: none !important }` restores it.
- **Express needs `trust proxy` behind nginx.** Without it every request looks
  like it came from 127.0.0.1, so the per-IP rate limiter degenerates into one
  shared bucket and a single busy client locks out everyone. `'loopback'` trusts
  only the local proxy, so `X-Forwarded-For` cannot be spoofed from outside.
- **EXIF orientation is applied on read** (`sharp().rotate()` with no
  argument), so a photo shot sideways on a phone does not come back sideways.
- **qpdf exit code 3 means warnings, not failure.** It is treated as success
  when output was still produced.
- **LibreOffice gets a private profile per request** (`-env:UserInstallation`),
  so concurrent conversions do not contend over one lock file.

## Load and concurrency

External converters hold a whole document in memory, and this host runs a dozen
other apps beside this one — unbounded concurrency here is a way to OOM the box
and take its neighbours down with it. Tools that spawn LibreOffice, Ghostscript
or Tesseract are marked `heavy` and run through `lib/queue.js`:

| Setting | Default | Env var |
| --- | --- | --- |
| Concurrent heavy jobs | 2 | `UNBIND_MAX_JOBS` |
| Queued jobs before refusing | 8 | `UNBIND_MAX_QUEUE` |
| Longest wait for a slot | 90 s | `UNBIND_QUEUE_TIMEOUT_MS` |

Past the queue limit the request is refused with 503 and a "try again shortly"
message rather than accepted and left to starve. `GET /api/health` reports
`{ active, waiting, limit }`.

## Limits

- 100 MB per file, 20 files per request, 30 requests per minute per IP.
- Image work runs through sharp/libvips; no system package is needed for it.
- PDF to Word rebuilds layout from a page description, so heavily designed
  PDFs convert approximately. For scans, switch on "Read the text first" —
  without it there is no text to lay out and the page converts as a picture.
- Unlock removes passwords you are able to supply. It does not recover or
  break a password you do not know.
- OCR runs at roughly a few seconds per page and gives up after 240 s, which
  sits below nginx's 300 s read timeout so the app is the one that reports it.
