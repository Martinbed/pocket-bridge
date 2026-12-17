# Watch Bridge

A zero-dependency Node server (Node 18+) that feeds **Echo** (Gemini chats) and **Pocket** (photos + documents) on the Amazfit GTS 4 Mini. It also serves a mobile-friendly web page for adding content from your phone.

```bash
node server.mjs
```

Prints the phone URL (with `?t=<token>`), the Bridge URL and the token to enter in the watch apps' settings. Open the URL on your phone and use the page:

- **Choose files** (top of the page) — pick **PDF, DOCX, TXT/MD, PNG or JPG** directly from the phone (multiple files at once). Images are center-cropped to 336 × 384 and JPEG-encoded in the browser (canvas) for Pocket's photo viewer. PDFs are converted to text in the browser with pdf.js (needs internet for the converter script), DOCX with mammoth.js, plain text files are read directly — all become documents for Pocket's reader. Scanned PDFs without a text layer are rejected with a note.
- **Docs / Photos** — browse, preview and delete uploaded items.
- **Chats** — paste a Gemini public share link (`https://gemini.google.com/share/…` or `https://g.co/gemini/share/…`). The bridge resolves the conversation through the keyless `ujx1Bf` batchexecute RPC, converts Gemini markdown to plain text and stores it. Adding the same link again refreshes the snapshot.
- **Setup** — shows the Bridge URL and token, plus an HTTPS reminder.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | Listen port |
| `HOST` | `0.0.0.0` | Listen address |
| `BRIDGE_DATA` | `./data` | Data folder (`config.json`, `chats.json`, `docs.json`, `photos.json`, `photos/<id>.jpg`) |
| `BRIDGE_TOKEN` | generated | API token; otherwise a random token is created on first run and saved to `data/config.json` |
| `TLS_CERT`, `TLS_KEY` | — | Paths to a certificate and key; when both are set the server speaks HTTPS directly |

**HTTPS:** the Zepp app's side service may reject plain `http://` URLs. Put the bridge behind a reverse proxy with a certificate (Caddy, nginx), a Cloudflare Tunnel or Tailscale Funnel, and use the `https://` URL in the app settings. Local HTTP is fine for the phone browser and for testing with `curl`.

## HTTP API

Every `/api/*` JSON endpoint requires the token, via `X-Bridge-Token: <token>`, `Authorization: Bearer <token>`, or `?token=<token>` (the web UI's `?t=<token>` link is read by the page, not the API). API JSON responses always use HTTP 200 with `{ "ok": true, … }` or `{ "ok": false, "error": "code", "message": "…" }` so the watch side service only has to parse the body.

| Method & path | Body / headers | Response |
| --- | --- | --- |
| `GET /api/ping` | — | `{ ok, name, version, counts: { chats, photos, docs } }` |
| `GET /api/chats` | — | `{ ok, chats: [summary] }` (newest first) |
| `POST /api/chats` | JSON `{ url }` | `{ ok, updated, chat, summary, chats }` — resolves the share link |
| `GET /api/chats/:id` | — | `{ ok, chat: { id, title, turns: [{ user, model }], … } }` |
| `DELETE /api/chats/:id` | — | `{ ok, chats }` |
| `GET /api/photos` | — | `{ ok, photos: [{ id, title, width: 336, height: 384, size, createdAt }] }` |
| `POST /api/photos` | raw JPEG body, `X-Photo-Title: <uri-encoded>` | `{ ok, photo, photos }` (JPEG magic bytes checked, max 512 KB) |
| `GET /api/photos/:id` | — | `image/jpeg` bytes |
| `GET /api/photos/:id?b64=1` | — | `{ ok, photo, jpegBase64 }` (used by Pocket's side service) |
| `DELETE /api/photos/:id` | — | `{ ok, photos }` |
| `GET /api/docs` | — | `{ ok, docs: [summary] }` |
| `POST /api/docs` | JSON `{ title, text }` | `{ ok, doc, docs }` |
| `GET /api/docs/:id` | — | `{ ok, doc: { id, title, text, updatedAt } }` |
| `DELETE /api/docs/:id` | — | `{ ok, docs }` |

`GET /` serves the web UI; `GET /manifest.webmanifest` the PWA manifest. Error codes include `unauthorized`, `invalid_url`, `not_found`, `upstream`, `network`, `empty`, `parse_error`, `not_jpeg`, `photo_too_large`, `empty_doc`, `doc_too_large`, `bad_request`.

Limits (in `lib/store.mjs`): 200 chats, 100 photos, 200 docs; photo ≤ 512 KB; doc ≤ 200,000 characters; chat titles/previews are truncated for summaries. Data is stored as plain JSON/files in the data folder; writes are atomic (temp file + rename).

## Gemini share resolution

`lib/gemini-share.mjs`:

- extracts the share id from `gemini.google.com/share/<id>`, `g.co/gemini/share/<id>` (following the redirect) or a bare id;
- `POST https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ujx1Bf&source-path=%2Fshare%2F<id>&rt=c` with `f.req=[[["ujx1Bf","[null,\"<id>\",[4]]",null,"generic"]]]` — no cookies or API key;
- decodes the `wrb.fr` envelope, reads the title from `root[2][1]`, user prompts from `turn[2][0]` and model markdown from `turn[3][0][0][1]`;
- converts markdown to plain text (code fences, emphasis, links, images, tables, lists, headings, blockquotes, entities).

This is an unofficial Google endpoint and may change; failures return `{ ok: false, error: 'not_found' | 'upstream' | 'network' | 'parse_error' | … }` and never crash the server.

## Docker

```bash
docker build -t pocket-bridge .
docker run -d --name pocket-bridge -p 8787:8787 -v pocket-bridge-data:/data -e BRIDGE_TOKEN=<secret> pocket-bridge
```

The image is `node:20-alpine` with no npm dependencies; data lives in `/data` (`BRIDGE_DATA`).

## Tests

```bash
npm test    # node --test test/*.test.mjs — 16 tests, no network needed
```

The tests start the server on an ephemeral port with a temporary data folder and a stubbed Gemini fetch: link extraction, envelope parsing (including junk/length prefixes), markdown conversion, RPC request shape, g.co redirect handling, auth, chats CRUD/update, photo upload/raw/base64/delete, docs CRUD/validation, static page + inline script syntax, persistence across restarts. A manual live check against a real share link was also performed during development.
