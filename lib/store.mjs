// Tiny JSON/file store for the bridge. No database, no dependencies.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const LIMITS = {
  maxChats: 200,
  maxPhotos: 100,
  maxDocs: 200,
  maxPhotoBytes: 512 * 1024,
  maxDocChars: 200000,
};

function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(5).toString('hex');
}

function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const value = JSON.parse(text);
    return value;
  } catch (e) {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
  fs.renameSync(tmp, file);
}

function oneLine(text, max) {
  const s = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export function createStore(dataDir) {
  const root = path.resolve(dataDir);
  const photosDir = path.join(root, 'photos');
  fs.mkdirSync(photosDir, { recursive: true });

  const chatsFile = path.join(root, 'chats.json');
  const docsFile = path.join(root, 'docs.json');
  const photosFile = path.join(root, 'photos.json');

  let chats = readJson(chatsFile, []);
  let docs = readJson(docsFile, []);
  let photos = readJson(photosFile, []);
  if (!Array.isArray(chats)) chats = [];
  if (!Array.isArray(docs)) docs = [];
  if (!Array.isArray(photos)) photos = [];

  function saveChats() {
    writeJsonAtomic(chatsFile, chats);
  }
  function saveDocs() {
    writeJsonAtomic(docsFile, docs);
  }
  function savePhotos() {
    writeJsonAtomic(photosFile, photos);
  }

  function chatSummary(chat) {
    const firstTurn = chat.turns && chat.turns[0];
    const previewSource = (firstTurn && (firstTurn.user || firstTurn.model)) || '';
    return {
      id: chat.id,
      title: chat.title,
      turnCount: chat.turns ? chat.turns.length : 0,
      charCount: chat.turns ? chat.turns.reduce((n, t) => n + (t.user ? t.user.length : 0) + (t.model ? t.model.length : 0), 0) : 0,
      preview: oneLine(previewSource, 120),
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
    };
  }

  function docSummary(doc) {
    return {
      id: doc.id,
      title: doc.title,
      charCount: doc.text.length,
      preview: oneLine(doc.text, 120),
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }

  return {
    root,

    counts() {
      return { chats: chats.length, photos: photos.length, docs: docs.length };
    },

    // ------------------------------------------------------------- chats

    listChats() {
      return chats
        .slice()
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map(chatSummary);
    },

    getChat(id) {
      const chat = chats.find((c) => c.id === id);
      return chat ? { ...chat, turns: chat.turns.map((t) => ({ ...t })) } : null;
    },

    saveChat({ shareId, sourceUrl, title, turns }) {
      const now = Date.now();
      const cleanTurns = (turns || [])
        .map((t) => ({ user: String(t.user || ''), model: String(t.model || '') }))
        .filter((t) => t.user || t.model);
      if (!cleanTurns.length) throw new Error('empty_chat');
      let chat = chats.find((c) => c.shareId && shareId && c.shareId === shareId);
      let updated = false;
      if (chat) {
        chat.title = title || chat.title;
        chat.turns = cleanTurns;
        chat.sourceUrl = sourceUrl || chat.sourceUrl;
        chat.updatedAt = now;
        updated = true;
      } else {
        chat = {
          id: newId('c'),
          shareId: shareId || '',
          sourceUrl: sourceUrl || '',
          title: title || 'Gemini chat',
          turns: cleanTurns,
          createdAt: now,
          updatedAt: now,
        };
        chats.push(chat);
      }
      // Keep the newest LIMITS.maxChats entries.
      if (chats.length > LIMITS.maxChats) {
        chats.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
        chats = chats.slice(chats.length - LIMITS.maxChats);
      }
      saveChats();
      return { chat: { ...chat, turns: chat.turns.map((t) => ({ ...t })) }, updated };
    },

    deleteChat(id) {
      const idx = chats.findIndex((c) => c.id === id);
      if (idx < 0) return false;
      chats.splice(idx, 1);
      saveChats();
      return true;
    },

    // ------------------------------------------------------------- photos

    listPhotos() {
      return photos
        .slice()
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map((p) => ({ ...p }));
    },

    getPhoto(id) {
      const photo = photos.find((p) => p.id === id);
      return photo ? { ...photo } : null;
    },

    photoPath(id) {
      return path.join(photosDir, id + '.jpg');
    },

    readPhotoFile(id) {
      const photo = photos.find((p) => p.id === id);
      if (!photo) return null;
      try {
        return fs.readFileSync(path.join(photosDir, photo.id + '.jpg'));
      } catch (e) {
        return null;
      }
    },

    addPhoto({ buffer, title }) {
      if (!buffer || !buffer.length) throw new Error('empty_photo');
      if (buffer.length > LIMITS.maxPhotoBytes) throw new Error('photo_too_large');
      // JPEG magic bytes: FF D8 FF.
      if (!(buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)) {
        throw new Error('not_jpeg');
      }
      const photo = {
        id: newId('p'),
        title: oneLine(title || 'Photo', 80) || 'Photo',
        width: 336,
        height: 384,
        size: buffer.length,
        createdAt: Date.now(),
      };
      fs.writeFileSync(path.join(photosDir, photo.id + '.jpg'), buffer);
      photos.push(photo);
      while (photos.length > LIMITS.maxPhotos) {
        photos.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        const old = photos.shift();
        try {
          fs.unlinkSync(path.join(photosDir, old.id + '.jpg'));
        } catch (e) {
          // ignore
        }
      }
      savePhotos();
      return { ...photo };
    },

    deletePhoto(id) {
      const idx = photos.findIndex((p) => p.id === id);
      if (idx < 0) return false;
      photos.splice(idx, 1);
      try {
        fs.unlinkSync(path.join(photosDir, id + '.jpg'));
      } catch (e) {
        // ignore
      }
      savePhotos();
      return true;
    },

    // -------------------------------------------------------------- docs

    listDocs() {
      return docs
        .slice()
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map(docSummary);
    },

    getDoc(id) {
      const doc = docs.find((d) => d.id === id);
      if (!doc) return null;
      return { id: doc.id, title: doc.title, text: doc.text, createdAt: doc.createdAt, updatedAt: doc.updatedAt };
    },

    addDoc({ title, text }) {
      const cleanText = String(text === undefined || text === null ? '' : text)
        .replace(/\r\n?/g, '\n')
        .trim();
      if (!cleanText) throw new Error('empty_doc');
      if (cleanText.length > LIMITS.maxDocChars) throw new Error('doc_too_large');
      const firstLine = cleanText.split('\n').find((l) => l.trim()) || 'Document';
      const cleanTitle = oneLine(title || firstLine, 80) || 'Document';
      const now = Date.now();
      const doc = {
        id: newId('d'),
        title: cleanTitle,
        text: cleanText,
        createdAt: now,
        updatedAt: now,
      };
      docs.push(doc);
      if (docs.length > LIMITS.maxDocs) {
        docs.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
        docs = docs.slice(docs.length - LIMITS.maxDocs);
      }
      saveDocs();
      return docSummary(doc);
    },

    deleteDoc(id) {
      const idx = docs.findIndex((d) => d.id === id);
      if (idx < 0) return false;
      docs.splice(idx, 1);
      saveDocs();
      return true;
    },
  };
}
