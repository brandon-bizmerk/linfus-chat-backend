// Private file storage under DATA_DIR/uploads. createFile / saveBuffer / getFile are async (database); the rest is sync.
// Files are only ever served through routes that check access
// (access.canSeeFile). Supports HTTP Range (video/audio seeking) and safe inline types only.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const config = require('../config');
const db = require('../db');
const { newId } = require('./util');

const dir = () => path.join(config.DATA_DIR, 'uploads');
function ensureDir() { fs.mkdirSync(dir(), { recursive: true }); }
function pathOf(disk) {
  const base = path.basename(String(disk || ''));
  if (!base || base !== disk) throw new Error('Nombre de archivo en disco inválido');
  return path.join(dir(), base);
}

// Browsers send UTF-8 names that busboy may decode as latin1: repair them when that is the case.
function fixName(name) {
  let n = String(name || 'archivo');
  try {
    const fixed = Buffer.from(n, 'latin1').toString('utf8');
    if (!fixed.includes('�') && fixed !== n && /[^\x00-\x7f]/.test(n)) n = fixed;
  } catch { /* keep */ }
  n = n.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, '_').trim().slice(0, 200);
  return n || 'archivo';
}

// multer middleware writing to the uploads dir with random names.
function uploader({ maxFiles = 10, maxBytes = config.MAX_UPLOAD_BYTES } = {}) {
  ensureDir();
  return multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, dir()),
      filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
    }),
    limits: { fileSize: maxBytes, files: maxFiles },
  });
}

// Width/height for PNG, GIF, JPEG and WebP (reads only the header).
function imageSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const b = buf.subarray(0, n);
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (b.length > 10 && b.toString('ascii', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = b.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') { const bits = b.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
    }
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
    }
  } catch { /* not an image */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  return { width: null, height: null };
}

// Detect the real type of common formats from magic bytes (never trust the browser's mime for inline serving).
function sniffMime(file, claimed) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    if (b.readUInt32BE(0) === 0x89504e47) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
    if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (b.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  } catch { /* ignore */ } finally { if (fd !== undefined) fs.closeSync(fd); }
  const c = String(claimed || '').toLowerCase().slice(0, 100);
  if (/^image\/(png|jpe?g|gif|webp)$/.test(c)) return 'application/octet-stream'; // claims image but isn't one
  if (c === 'application/pdf') return 'application/octet-stream';
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(c) ? c : 'application/octet-stream';
}

const INLINE_RE = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm|ogg|quicktime)|audio\/(mpeg|mp4|ogg|wav|webm|x-m4a|aac)|application\/pdf)$/;

// Insert a files row for a file already on disk. Resolves to the row.
async function createFile({ disk, name, size, mime, userId = null, channelId = null, messageId = null, kind = 'file' }) {
  const full = pathOf(disk);
  const realMime = sniffMime(full, mime);
  const { width, height } = realMime.startsWith('image/') ? imageSize(full) : { width: null, height: null };
  const row = {
    id: newId('fil'), channel_id: channelId, message_id: messageId, user_id: userId, kind, name: fixName(name),
    size: Number(size) || fs.statSync(full).size, mime: realMime, disk, width, height, created_at: Date.now(),
  };
  await db.run(`INSERT INTO files (id, channel_id, message_id, user_id, kind, name, size, mime, disk, width, height, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [row.id, row.channel_id, row.message_id, row.user_id, row.kind, row.name, row.size, row.mime, row.disk, row.width, row.height, row.created_at]);
  return row;
}

// Save a buffer (bots, AI, exports) as a file. Resolves to the row.
async function saveBuffer(buffer, meta = {}) {
  ensureDir();
  const disk = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(pathOf(disk), buffer);
  return createFile({ ...meta, disk, size: buffer.length });
}

const getFile = async (id) => (id && typeof id === 'string' ? db.get('SELECT * FROM files WHERE id = ?', [id]) : null);
const fileView = (f) => f && ({ id: f.id, name: f.name, size: f.size, mime: f.mime, width: f.width || null, height: f.height || null });

function remove(disk) { try { fs.unlinkSync(pathOf(disk)); } catch { /* already gone */ } }

// Stream a file with Range support. opts.download forces "attachment".
function stream(req, res, f, { download = false } = {}) {
  let full;
  try { full = pathOf(f.disk); } catch { return res.status(404).end(); }
  let stat;
  try { stat = fs.statSync(full); } catch { return res.status(404).json({ error: 'El archivo ya no está disponible', code: 'not_found' }); }
  const inline = INLINE_RE.test(f.mime) && !download;
  res.setHeader('Content-Type', INLINE_RE.test(f.mime) ? f.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Accept-Ranges', 'bytes');
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (range && stat.size > 0) {
    let start = range[1] === '' ? stat.size - Number(range[2]) : Number(range[1]);
    let end = range[1] === '' || range[2] === '' ? stat.size - 1 : Number(range[2]);
    start = Math.max(0, start); end = Math.min(end, stat.size - 1);
    if (start > end || Number.isNaN(start)) { res.setHeader('Content-Range', `bytes */${stat.size}`); return res.status(416).end(); }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(full, { start, end }).pipe(res);
  }
  res.setHeader('Content-Length', stat.size);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(full).on('error', () => res.destroy()).pipe(res);
}

module.exports = { dir, ensureDir, pathOf, fixName, uploader, imageSize, sniffMime, createFile, saveBuffer, getFile, fileView, remove, stream, INLINE_RE };
