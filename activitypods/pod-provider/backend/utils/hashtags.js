const HASHTAG_HASH_RE = /^[#＃]/u;
const HASHTAG_SCAN_RE = /[#＃]([\p{L}\p{M}\p{N}\p{Pc}\u00B7\u30FB\u200C]+)/gu;
const HASHTAG_STRIP_URL_RE = /\bhttps?:\/\/[^\s<>'"]+/giu;
const HASHTAG_SEPARATOR_TRAILING_RE = /[\u00B7\u30FB\u200C]+$/gu;
const HASHTAG_INVALID_EDGE_RE = /^[^\p{L}\p{N}]|[^\p{L}\p{M}\p{N}\p{Pc}]$/u;
const HASHTAG_ALLOWED_BODY_RE = /^[\p{L}\p{M}\p{N}\p{Pc}\u00B7\u30FB\u200C]+$/u;
const HASHTAG_REQUIRES_LETTER_RE = /[\p{L}\p{M}]/u;

function normalizeHashtagBody(value) {
  const normalized = value
    .normalize("NFKC")
    .replace(HASHTAG_SEPARATOR_TRAILING_RE, "");

  if (!normalized) {
    return undefined;
  }

  if (!HASHTAG_ALLOWED_BODY_RE.test(normalized)) {
    return undefined;
  }

  if (HASHTAG_INVALID_EDGE_RE.test(normalized)) {
    return undefined;
  }

  if (!HASHTAG_REQUIRES_LETTER_RE.test(normalized)) {
    return undefined;
  }

  return normalized.toLowerCase();
}

function extractHashtagsFromText(text) {
  if (!text) {
    return [];
  }

  const source = text.replace(HASHTAG_STRIP_URL_RE, " ");
  const hashtags = new Set();
  const matches = source.matchAll(HASHTAG_SCAN_RE);

  for (const match of matches) {
    const body = match[1];
    if (!body) {
      continue;
    }
    const normalized = normalizeHashtagBody(body);
    if (normalized) {
      hashtags.add(normalized);
    }
  }

  return Array.from(hashtags);
}

module.exports = {
  extractHashtagsFromText
};
