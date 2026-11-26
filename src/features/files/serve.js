// Streams a stored file with Range + conditional requests and safe headers. Active content (HTML, SVG, XML, JS…)
// is never served inline: only raster images, playable media, PDF and (on request) text as text/plain.
const fs = require('fs');
const storage = require('../../core/storage');

const INLINE_RE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/(mp4|webm|ogg|quicktime)|audio\/(mpeg|mp4|ogg|wav|x-wav|webm|x-m4a|aac|flac)|application\/pdf)$/;
const SANDBOX_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";
const PDF_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'";

function disposition(type, name) {
  const ascii = String(name || 'archivo').normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '_').trim() || 'archivo';
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name || 'archivo')}`;
}

/**
 * serve(req, res, file, { download, text })
 *  download: force attachment. text: serve text-like files inline as text/plain (View raw).
 */
function serve(req, res, f, { download = false, text = false } = {}) {
  let full;
  try { full = storage.pathOf(f.disk); } catch { return res.status(404).json({ error: 'Archivo no encontrado', code: 'not_found' }); }
  let stat;
  try { stat = fs.statSync(full); } catch { return res.status(404).json({ error: 'El archivo ya no está disponible', code: 'not_found' }); }

  const mime = String(f.mime || '').toLowerCase();
  const inlineMedia = INLINE_RE.test(mime);
  let type = inlineMedia ? mime : 'application/octet-stream';
  let inline = inlineMedia && !download;
  if (text && !download) { type = 'text/plain; charset=utf-8'; inline = true; }
  const isPdf = inline && mime === 'application/pdf' && !text;

  const etag = `"${f.id}-${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', disposition(inline ? 'inline' : 'attachment', f.name));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Content-Security-Policy', isPdf ? PDF_CSP : SANDBOX_CSP);
  if (isPdf) res.setHeader('X-Frame-Options', 'SAMEORIGIN'); // the PDF viewer embeds it in an <iframe>
  res.setHeader('Cache-Control', inline ? 'private, max-age=3600' : 'private, max-age=60');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', new Date(stat.mtimeMs).toUTCString());

  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').map((s) => s.trim()).includes(etag)) return res.status(304).end();

  const ifRange = req.headers['if-range'];
  const rangeOk = !ifRange || ifRange === etag;
  const range = rangeOk ? /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim()) : null;
  if (range && stat.size > 0 && (range[1] !== '' || range[2] !== '')) {
    let start; let end;
    if (range[1] === '') { start = stat.size - Number(range[2]); end = stat.size - 1; } else {
      start = Number(range[1]); end = range[2] === '' ? stat.size - 1 : Number(range[2]);
    }
    start = Math.max(0, start); end = Math.min(end, stat.size - 1);
    if (!(start <= end) || start >= stat.size) {
      res.setHeader('Content-Range', `bytes */${stat.size}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(full, { start, end });
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    return rs.pipe(res);
  }
  res.setHeader('Content-Length', stat.size);
  if (req.method === 'HEAD') return res.end();
  const rs = fs.createReadStream(full);
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  return rs.pipe(res);
}

module.exports = { serve, disposition, INLINE_RE };
