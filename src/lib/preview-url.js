'use strict';

(function () {
// Addresses of pages served from this machine, found in text or typed by hand.
const LINK = /https?:\/\/[^\s"'<>(){}`\\|]+/gi;
const HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// The address as the preview opens it, or '' for anything not on this machine.
function localUrl(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch (_) { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
  if (!HOSTS.has(url.hostname) && !url.hostname.endsWith('.localhost')) return '';
  if (url.username || url.password) return '';
  return url.href;
}

function findLocalUrls(text) {
  const out = new Set();
  for (const [found] of String(text || '').matchAll(LINK)) {
    const plain = found.replace(/[.,;:!?*_~]+$/, '');
    const url = localUrl(plain.replace(/([^:\d])\]$|(:\d+)\]$/, '$1$2'));
    if (url) out.add(url);
  }
  return [...out];
}

(function publish(exports) {
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
  if (typeof window !== 'undefined') window.HuskPreviewUrl = exports;
})({ localUrl, findLocalUrls });
})();
