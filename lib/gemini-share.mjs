// Resolve a public Gemini share link into a plain-text conversation.
//
// There is no official API for reading Gemini chats. When you tap
// "Share -> Copy public link" in the Gemini app or on gemini.google.com,
// Google creates a public page at gemini.google.com/share/<id>. That page
// loads its conversation through a keyless internal batchexecute RPC
// ("ujx1Bf"). We call the same RPC directly (no cookies, no API key, no
// browser) and parse the positional JSON payload.
//
// This is an unofficial integration: Google can change the RPC at any time.
// If a link stops working, the bridge reports a clear error instead of
// crashing.

const RPC_ID = 'ujx1Bf';
const BATCH_URL = 'https://gemini.google.com/_/BardChatUi/data/batchexecute';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export class ShareError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ShareError';
    this.code = code;
  }
}

function dig(obj, path) {
  let cur = obj;
  for (const key of path) {
    if (!Array.isArray(cur) || typeof key !== 'number' || key < -cur.length || key >= cur.length) {
      return undefined;
    }
    cur = cur[key];
  }
  return cur;
}

function joinStrings(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  let out = '';
  for (const item of value) {
    if (typeof item === 'string') out += item;
    else if (Array.isArray(item)) out += joinStrings(item);
  }
  return out;
}

// Accepts a full share URL, a g.co short link, or a bare share id.
export function extractShare(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  const urlMatch = raw.match(/(?:https?:\/\/)?(?:www\.)?(gemini\.google\.com\/share|g\.co\/gemini\/share)\/([A-Za-z0-9_-]+)/i);
  if (urlMatch) {
    const isShort = /g\.co\//i.test(urlMatch[1]);
    const httpMatch = raw.match(/https?:\/\/[^\s"'<>]+/i);
    return {
      id: urlMatch[2],
      shortUrl: isShort ? (httpMatch ? httpMatch[0] : 'https://' + urlMatch[0]) : null,
    };
  }
  if (/^[A-Za-z0-9_-]{6,80}$/.test(raw)) return { id: raw, shortUrl: null };
  return null;
}

// Scan the batchexecute envelope (starts with )]}' and contains length-prefixed
// JSON chunks) for the first ["wrb.fr","ujx1Bf","<json>",...] entry.
export function parseBatchExecute(text) {
  if (typeof text !== 'string') return null;
  const needle = '[["wrb.fr"';
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(needle, pos);
    if (start < 0) break;
    const end = findJsonArrayEnd(text, start);
    if (end > start) {
      try {
        const obj = JSON.parse(text.slice(start, end + 1));
        if (Array.isArray(obj)) {
          for (const entry of obj) {
            if (
              Array.isArray(entry) &&
              entry[0] === 'wrb.fr' &&
              entry[1] === RPC_ID &&
              typeof entry[2] === 'string'
            ) {
              try {
                return JSON.parse(entry[2]);
              } catch (e) {
                return null;
              }
            }
          }
        }
      } catch (e) {
        // Malformed chunk: keep looking.
      }
    }
    pos = start + needle.length;
  }
  return null;
}

// Return the index of the closing bracket matching text[start] === '['.
function findJsonArrayEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Turn the positional share payload into { title, turns: [{ user, model }] }.
// Gemini's markdown for the model reply is converted to readable plain text.
export function parseSharePayload(inner) {
  if (!Array.isArray(inner) || !Array.isArray(inner[0])) {
    throw new ShareError('parse_error', 'Unexpected response from Gemini.');
  }
  const root = inner[0];
  const rawTurns = Array.isArray(root[1]) ? root[1] : [];
  const titleRaw = dig(root, [2, 1]);
  const title = typeof titleRaw === 'string' && titleRaw.trim() ? titleRaw.trim().slice(0, 160) : 'Gemini chat';
  const turns = [];
  for (const node of rawTurns) {
    if (!Array.isArray(node)) continue;
    const user = joinStrings(dig(node, [2, 0])).trim();
    const modelMd = joinStrings(dig(node, [3, 0, 0, 1]));
    const model = markdownToText(modelMd).trim();
    if (user || model) turns.push({ user, model });
  }
  if (!turns.length) {
    throw new ShareError('empty', 'This share link has no readable conversation text.');
  }
  return { title, turns, turnCount: turns.length };
}

export async function fetchShareConversation(shareId, fetchImpl = fetch) {
  const inner = JSON.stringify([null, shareId, [4]]);
  const freq = JSON.stringify([[[RPC_ID, inner, null, 'generic']]]);
  const body = 'f.req=' + encodeURIComponent(freq);
  const url =
    BATCH_URL +
    '?rpcids=' +
    RPC_ID +
    '&source-path=' +
    encodeURIComponent('/share/' + shareId) +
    '&rt=c';
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': UA,
        Origin: 'https://gemini.google.com',
        Referer: 'https://gemini.google.com/',
        'Accept-Language': 'en-US,en;q=0.9',
        Accept: '*/*',
      },
      body,
    });
  } catch (e) {
    throw new ShareError('network', 'Could not reach Gemini: ' + (e && e.message ? e.message : String(e)));
  }
  if (!res || !res.ok) {
    throw new ShareError('upstream', 'Gemini returned HTTP ' + (res ? res.status : '?') + '.');
  }
  const text = await res.text();
  const payload = parseBatchExecute(text);
  if (!payload) {
    throw new ShareError('not_found', 'Gemini did not return a conversation for this link. It may be deleted or private.');
  }
  return parseSharePayload(payload);
}

// Full flow: validate link, follow g.co redirects if needed, fetch + parse.
export async function resolveGeminiShare(input, fetchImpl = fetch) {
  const parsed = extractShare(input);
  if (!parsed) {
    throw new ShareError('invalid_url', 'Paste a Gemini share link like https://gemini.google.com/share/... or https://g.co/gemini/share/...');
  }
  let id = parsed.id;
  if (parsed.shortUrl) {
    try {
      const res = await fetchImpl(parsed.shortUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': UA, Accept: 'text/html' },
      });
      const finalUrl = (res && res.url) || '';
      const m1 = finalUrl.match(/gemini\.google\.com\/share\/([A-Za-z0-9_-]+)/);
      if (m1) id = m1[1];
      else if (res && typeof res.text === 'function') {
        const html = await res.text();
        const m2 = html.match(/gemini\.google\.com\/share\/([A-Za-z0-9_-]+)/);
        if (m2) id = m2[1];
      }
    } catch (e) {
      // Fall back to the id from the short URL path.
    }
  }
  const conversation = await fetchShareConversation(id, fetchImpl);
  return { ...conversation, shareId: id };
}

// ---------------------------------------------------------------------------
// Markdown -> plain text for a 336x384 watch screen.

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

function inlineMarkdown(line) {
  let s = line;
  // Inline code: keep content, drop backticks.
  s = s.replace(/`([^`\n]+)`/g, '$1');
  // Images -> [image] or [image: alt].
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, alt) => (alt ? '[image: ' + alt + ']' : '[image]'));
  // Links -> text (url), or just url when the label is empty.
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, label, url) => {
    const cleanUrl = url.replace(/^mailto:/, '');
    if (!label || label === url) return cleanUrl;
    if (/^https?:\/\//i.test(cleanUrl)) return label + ' (' + cleanUrl + ')';
    return label;
  });
  // Bare autolinks <https://...>
  s = s.replace(/<(https?:\/\/[^>]+)>/g, '$1');
  // HTML tags -> nothing, <br> -> space.
  s = s.replace(/<br\s*\/?>/gi, ' ');
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  // Emphasis markers.
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  s = s.replace(/__([^_\n]+)__/g, '$1');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1$2');
  s = s.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1$2');
  // Strikethrough
  s = s.replace(/~~([^~\n]+)~~/g, '$1');
  return decodeEntities(s);
}

export function markdownToText(md) {
  if (!md) return '';
  const lines = String(md).replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n');
  const out = [];
  let inCode = false;
  for (let raw of lines) {
    const trimmed = raw.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push(raw.replace(/\s+$/, ''));
      continue;
    }
    // Table separator row.
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(raw)) continue;
    // Table row -> cells joined by a middle dot.
    if (/^\s*\|.*\|\s*$/.test(raw)) {
      const cells = raw
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => inlineMarkdown(c.trim()))
        .filter((c) => c.length > 0);
      if (cells.length) out.push(cells.join('  ·  '));
      continue;
    }
    // Horizontal rule.
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(raw)) {
      out.push('────────');
      continue;
    }
    let line = raw;
    // Headings: strip leading #s.
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    // Blockquote markers.
    line = line.replace(/^(\s*>\s?)+/, '$1');
    // Bullet lists.
    line = line.replace(/^(\s*)[-*+]\s+/, '$1• ');
    // Checkboxes.
    line = line.replace(/^(\s*)• \[[ xX]\]\s+/, '$1• ');
    line = inlineMarkdown(line);
    line = line.replace(/\s+$/, '');
    out.push(line);
  }
  let text = out.join('\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}
