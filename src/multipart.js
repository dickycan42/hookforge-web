'use strict';
/*
 * Minimal streaming multipart/form-data parser.
 * File parts are streamed to disk (never fully buffered in memory);
 * text fields are collected as strings. Returns { fields, files } where
 * files maps field name -> { path, filename, contentType, size }.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseMultipart(req, destDir, maxBytes = 1024 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ct);
    if (!m) return reject(new Error('missing boundary'));
    const boundary = Buffer.from('--' + (m[1] || m[2]));
    const fields = {};
    const files = {};
    let buf = Buffer.alloc(0);
    let state = 'preamble'; // preamble | headers | body
    let cur = null; // { name, filename, stream, size, chunks }
    let total = 0;
    let failed = false;

    function fail(e) { if (!failed) { failed = true; reject(e); } }

    function endPart() {
      if (!cur) return;
      if (cur.stream) {
        cur.stream.end();
        files[cur.name] = { path: cur.path, filename: cur.filename, contentType: cur.contentType, size: cur.size };
      } else {
        fields[cur.name] = Buffer.concat(cur.chunks).toString('utf8');
      }
      cur = null;
    }

    function startPart(headerText) {
      const disp = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headerText);
      if (!disp) return;
      const name = /name="([^"]*)"/.exec(disp[1]);
      if (!name) return;
      const filename = /filename="([^"]*)"/.exec(disp[1]);
      const type = /content-type:\s*([^\r\n]+)/i.exec(headerText);
      if (filename && filename[1]) {
        const safe = path.basename(filename[1]).replace(/[^\w.\-]+/g, '_') || 'upload';
        const p = path.join(destDir, crypto.randomUUID() + '-' + safe);
        cur = { name: name[1], filename: filename[1], contentType: type ? type[1].trim() : '', path: p, stream: fs.createWriteStream(p), size: 0, chunks: null };
        cur.stream.on('error', fail);
      } else {
        cur = { name: name[1], chunks: [] };
      }
    }

    function writeBody(chunk) {
      if (!cur || chunk.length === 0) return;
      if (cur.stream) { cur.stream.write(chunk); cur.size += chunk.length; }
      else cur.chunks.push(chunk);
    }

    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) { fail(new Error('too large')); req.destroy(); return; }
      buf = Buffer.concat([buf, chunk]);
      // A boundary can only start after CRLF (except the first one).
      // We scan for "\r\n--boundary" and the initial "--boundary".
      for (;;) {
        if (state === 'preamble') {
          const idx = buf.indexOf(boundary);
          if (idx === -1) { buf = buf.slice(Math.max(0, buf.length - boundary.length)); return; }
          buf = buf.slice(idx + boundary.length);
          state = 'after-boundary';
          continue;
        }
        if (state === 'after-boundary') {
          if (buf.length < 2) return;
          if (buf[0] === 0x2d && buf[1] === 0x2d) { endPart(); state = 'done'; resolve({ fields, files }); return; }
          if (buf[0] === 0x0d && buf[1] === 0x0a) buf = buf.slice(2);
          state = 'headers';
          continue;
        }
        if (state === 'headers') {
          const idx = buf.indexOf('\r\n\r\n');
          if (idx === -1) { if (buf.length > 16384) fail(new Error('headers too large')); return; }
          startPart(buf.slice(0, idx).toString('utf8'));
          buf = buf.slice(idx + 4);
          state = 'body';
          continue;
        }
        if (state === 'body') {
          const marker = Buffer.concat([Buffer.from('\r\n'), boundary]);
          const idx = buf.indexOf(marker);
          if (idx === -1) {
            const keep = marker.length + 2;
            if (buf.length > keep) { writeBody(buf.slice(0, buf.length - keep)); buf = buf.slice(buf.length - keep); }
            return;
          }
          writeBody(buf.slice(0, idx));
          buf = buf.slice(idx + marker.length);
          endPart();
          state = 'after-boundary';
          continue;
        }
        return;
      }
    });
    req.on('end', () => { if (state !== 'done') fail(new Error('unexpected end of body')); });
    req.on('error', fail);
  });
}

module.exports = { parseMultipart };
