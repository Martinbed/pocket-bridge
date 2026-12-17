#!/usr/bin/env node
// Watch Bridge — a zero-dependency Node server that feeds the Echo and Pocket
// apps for the Amazfit GTS 4 Mini.
//
//   - Gemini chats: paste a public Gemini share link; the bridge resolves the
//     conversation and serves it as JSON.
//   - Photos: the mobile web page crops/resizes photos to 336x384 JPEG and
//     uploads them; the Pocket side service converts them to watch TGA.
//   - Documents: plain-text documents served as JSON for the Pocket reader.
//
// Run:   node server.mjs            (defaults: 0.0.0.0:8787, data in ./data)
// Env:   PORT, HOST, BRIDGE_DATA, BRIDGE_TOKEN, TLS_CERT, TLS_KEY

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createStore } from './lib/store.mjs';
import { resolveGeminiShare, ShareError } from './lib/gemini-share.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');
const VERSION = '1.0.0';

function loadOrCreateToken(dataDir, envToken) {
  if (envToken) return String(envToken);
  const file = path.join(dataDir, 'config.json');
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cfg && typeof cfg.token === 'string' && cfg.token.length >= 8) return cfg.token;
  } catch (e) {
    // first run
  }
  const token = crypto.randomBytes(12).toString('hex');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ token }, null, 2) + '\n', 'utf8');
  return token;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch (e) {
    return false;
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(new Error('too_large'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!done) reject(err);
    });
  });
}

function sendJson(res, payload, status = 200) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Token, X-Photo-Title',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  });
  res.end(body);
}

function fail(res, error, message) {
  sendJson(res, { ok: false, error: error || 'error', message: message || error || 'Error' });
}

function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

export function createBridge(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(__dirname, 'data'));
  const token = options.token || loadOrCreateToken(dataDir, process.env.BRIDGE_TOKEN);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const webDir = options.webDir || WEB_DIR;
  const log = options.log || (() => {});
  const store = createStore(dataDir);

  function isAuthorized(req, url) {
    const headerToken = req.headers['x-bridge-token'];
    const auth = req.headers['authorization'];
    const bearer = typeof auth === 'string' && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : '';
    const provided = headerToken || bearer || url.searchParams.get('token') || url.searchParams.get('t') || '';
    return safeEqual(provided, token);
  }

  async function handleApi(req, res, url, parts) {
    const method = req.method || 'GET';
    // parts: ['api', resource, id?]
    const resource = parts[1] || '';
    const id = parts[2] || '';

    if (!isAuthorized(req, url)) {
      return fail(res, 'unauthorized', 'Missing or wrong bridge token.');
    }

    if (resource === 'ping' && method === 'GET') {
      return sendJson(res, { ok: true, name: 'watch-bridge', version: VERSION, counts: store.counts() });
    }

    // ------------------------------------------------------------- chats
    if (resource === 'chats') {
      if (!id && method === 'GET') {
        return sendJson(res, { ok: true, chats: store.listChats() });
      }
      if (!id && method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
        } catch (e) {
          return fail(res, 'bad_request', 'Invalid JSON body.');
        }
        try {
          const conversation = await resolveGeminiShare(body.url || body.shareUrl || body.shareId || '', fetchImpl);
          const saved = store.saveChat({
            shareId: conversation.shareId,
            sourceUrl: body.url || '',
            title: conversation.title,
            turns: conversation.turns,
          });
          log('chat saved: ' + saved.chat.title + ' (' + saved.chat.turns.length + ' turns)');
          return sendJson(res, {
            ok: true,
            updated: saved.updated,
            chat: saved.chat,
            summary: store.listChats().find((c) => c.id === saved.chat.id),
            chats: store.listChats(),
          });
        } catch (e) {
          if (e instanceof ShareError) return fail(res, e.code, e.message);
          log('chat error: ' + (e && e.stack ? e.stack : e));
          return fail(res, 'chat_failed', e && e.message ? e.message : 'Could not load the chat.');
        }
      }
      if (id && method === 'GET') {
        const chat = store.getChat(id);
        if (!chat) return fail(res, 'not_found', 'Chat not found.');
        return sendJson(res, { ok: true, chat });
      }
      if (id && method === 'DELETE') {
        const removed = store.deleteChat(id);
        if (!removed) return fail(res, 'not_found', 'Chat not found.');
        return sendJson(res, { ok: true, chats: store.listChats() });
      }
    }

    // ------------------------------------------------------------ photos
    if (resource === 'photos') {
      if (!id && method === 'GET') {
        return sendJson(res, { ok: true, photos: store.listPhotos() });
      }
      if (!id && method === 'POST') {
        let body;
        try {
          body = await readBody(req, 512 * 1024);
        } catch (e) {
          return fail(res, 'photo_too_large', 'Photo is too large (max 512 KB).');
        }
        let title = 'Photo';
        const rawTitle = req.headers['x-photo-title'];
        if (typeof rawTitle === 'string' && rawTitle) {
          try {
            title = decodeURIComponent(rawTitle);
          } catch (e) {
            title = rawTitle;
          }
        }
        try {
          const photo = store.addPhoto({ buffer: body, title });
          log('photo saved: ' + photo.title + ' (' + photo.size + ' bytes)');
          return sendJson(res, { ok: true, photo, photos: store.listPhotos() });
        } catch (e) {
          return fail(res, e && e.message ? e.message : 'photo_failed', 'Could not save photo: ' + (e && e.message ? e.message : e));
        }
      }
      if (id && method === 'GET') {
        const photo = store.getPhoto(id);
        if (!photo) return fail(res, 'not_found', 'Photo not found.');
        if (url.searchParams.get('b64') === '1') {
          const bytes = store.readPhotoFile(id);
          if (!bytes) return fail(res, 'not_found', 'Photo file missing.');
          return sendJson(res, {
            ok: true,
            photo: { id: photo.id, title: photo.title, width: photo.width, height: photo.height, size: photo.size },
            jpegBase64: bytes.toString('base64'),
          });
        }
        const bytes = store.readPhotoFile(id);
        if (!bytes) return sendText(res, 404, 'Photo file missing');
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': bytes.length,
          'Cache-Control': 'private, max-age=3600',
          'Access-Control-Allow-Origin': '*',
        });
        return res.end(bytes);
      }
      if (id && method === 'DELETE') {
        const removed = store.deletePhoto(id);
        if (!removed) return fail(res, 'not_found', 'Photo not found.');
        return sendJson(res, { ok: true, photos: store.listPhotos() });
      }
    }

    // -------------------------------------------------------------- docs
    if (resource === 'docs') {
      if (!id && method === 'GET') {
        return sendJson(res, { ok: true, docs: store.listDocs() });
      }
      if (!id && method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req, 400 * 1024)).toString('utf8') || '{}');
        } catch (e) {
          return fail(res, 'bad_request', 'Invalid JSON body.');
        }
        try {
          const doc = store.addDoc({ title: body.title, text: body.text });
          log('doc saved: ' + doc.title + ' (' + doc.charCount + ' chars)');
          return sendJson(res, { ok: true, doc, docs: store.listDocs() });
        } catch (e) {
          const code = e && e.message ? e.message : 'doc_failed';
          const msg =
            code === 'empty_doc'
              ? 'Document text is empty.'
              : code === 'doc_too_large'
                ? 'Document is too large (max 200,000 characters).'
                : 'Could not save document.';
          return fail(res, code, msg);
        }
      }
      if (id && method === 'GET') {
        const doc = store.getDoc(id);
        if (!doc) return fail(res, 'not_found', 'Document not found.');
        return sendJson(res, { ok: true, doc });
      }
      if (id && method === 'DELETE') {
        const removed = store.deleteDoc(id);
        if (!removed) return fail(res, 'not_found', 'Document not found.');
        return sendJson(res, { ok: true, docs: store.listDocs() });
      }
    }

    return fail(res, 'not_found', 'Unknown API endpoint.');
  }

  async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch (e) {
      return sendText(res, 400, 'Bad request');
    }
    const method = req.method || 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Token, X-Photo-Title',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      });
      return res.end();
    }

    const parts = url.pathname.split('/').filter(Boolean).map((p) => {
      try {
        return decodeURIComponent(p);
      } catch (e) {
        return p;
      }
    });

    try {
      if (parts[0] === 'api') {
        return await handleApi(req, res, url, parts);
      }
      if (parts.length === 0 || parts[0] === 'index.html') {
        const html = fs.readFileSync(path.join(webDir, 'index.html'));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': html.length,
          'Cache-Control': 'no-cache',
        });
        return res.end(html);
      }
      if (parts[0] === 'manifest.webmanifest') {
        const manifest = JSON.stringify({
          name: 'Watch Bridge',
          short_name: 'Bridge',
          start_url: '/',
          display: 'standalone',
          background_color: '#0b0d17',
          theme_color: '#0b0d17',
        });
        res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
        return res.end(manifest);
      }
      if (parts[0] === 'favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      return sendText(res, 404, 'Not found');
    } catch (e) {
      log('server error: ' + (e && e.stack ? e.stack : e));
      if (!res.headersSent) return fail(res, 'server_error', 'Server error.');
      try {
        res.end();
      } catch (e2) {
        // ignore
      }
    }
  }

  return { handler, store, token, dataDir };
}

export function startBridge(options = {}) {
  const bridge = createBridge(options);
  const host = options.host || '0.0.0.0';
  const port = options.port === undefined ? 8787 : options.port;
  const tlsCert = options.tlsCert || (process.env.TLS_CERT ? fs.readFileSync(process.env.TLS_CERT) : null);
  const tlsKey = options.tlsKey || (process.env.TLS_KEY ? fs.readFileSync(process.env.TLS_KEY) : null);
  const scheme = tlsCert && tlsKey ? 'https' : 'http';
  const server =
    tlsCert && tlsKey
      ? https.createServer({ cert: tlsCert, key: tlsKey }, bridge.handler)
      : http.createServer(bridge.handler);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : port;
      const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      const url = scheme + '://' + displayHost + ':' + actualPort;
      resolve({
        server,
        store: bridge.store,
        token: bridge.token,
        port: actualPort,
        host,
        scheme,
        url,
        close: () =>
          new Promise((res2) => {
            server.close(() => res2());
          }),
      });
    });
  });
}

function localAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

async function main() {
  const port = process.env.PORT ? Number(process.env.PORT) : 8787;
  const host = process.env.HOST || '0.0.0.0';
  const dataDir = process.env.BRIDGE_DATA ? path.resolve(process.env.BRIDGE_DATA) : path.join(__dirname, 'data');
  const running = await startBridge({
    dataDir,
    host,
    port,
    log: (msg) => console.log('[bridge] ' + msg),
  });
  const token = running.token;
  console.log('');
  console.log('  Watch Bridge ' + VERSION + ' is running');
  console.log('  Data folder: ' + dataDir);
  console.log('');
  console.log('  Open on your phone (same Wi-Fi):');
  for (const ip of localAddresses()) {
    console.log('    ' + running.scheme + '://' + ip + ':' + running.port + '/?t=' + token);
  }
  console.log('    ' + running.scheme + '://127.0.0.1:' + running.port + '/?t=' + token + '   (this computer)');
  console.log('');
  console.log('  Bridge URL for the watch apps: ' + running.scheme + '://<this-computer-ip>:' + running.port);
  console.log('  Bridge token: ' + token);
  console.log('');
  console.log('  Note: the Zepp app may require HTTPS for side-service requests.');
  console.log('  If plain http://<lan-ip> fails, expose this server through an HTTPS');
  console.log('  tunnel or reverse proxy (see README.md).');
  console.log('');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Failed to start bridge:', err);
    process.exit(1);
  });
}
