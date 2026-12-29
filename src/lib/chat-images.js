'use strict';

// The pictures sent in a chat, held in the main process so a thread rebuilt after
// a window reload can show them. Events carry only an id; the bytes stay here.

const crypto = require('node:crypto');

// shortcut: memory only, oldest dropped past this. After a restart the pictures come
// back from the CLI's own log; keep them on disk if a CLI without one can be resumed.
const MAX_CHARS = 64 * 1024 * 1024;

function createChatImages({ maxChars = MAX_CHARS } = {}) {
  const held = new Map();
  let size = 0;
  function keep({ mimeType, data } = {}) {
    if (typeof data !== 'string' || !data || data.length > maxChars || !/^image\/[a-z0-9.+-]+$/i.test(String(mimeType || ''))) return null;
    const url = `data:${mimeType};base64,${data}`;
    const id = crypto.createHash('sha256').update(url).digest('hex').slice(0, 32);
    if (held.delete(id)) size -= url.length;
    held.set(id, url);
    size += url.length;
    for (const [old, was] of held) {
      if (size <= maxChars || old === id) break;
      held.delete(old);
      size -= was.length;
    }
    return id;
  }
  return { keep, get: (id) => held.get(String(id)) || null };
}

module.exports = { createChatImages };
