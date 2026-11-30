/**
 * Safe HTML-to-text normalization helpers for evaluating product description quality
 * without mutating or destroying the raw stored `product.description` value.
 */

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '-',
  mdash: '-',
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  hellip: '...',
  copy: '(c)',
  reg: '(R)',
  trade: '(TM)',
  deg: '°',
};

export function decodeBasicHtmlEntities(text: string): string {
  if (!text) return '';
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return code === 0xa0 ? ' ' : String.fromCodePoint(code);
      }
      return full;
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return code === 0xa0 ? ' ' : String.fromCodePoint(code);
      }
      return full;
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)
      ? NAMED_HTML_ENTITIES[lower]
      : full;
  });
}

export function stripHtmlTags(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
}

/**
 * Normalizes a raw HTML or plain-text product description into clean plain text
 * suitable for deterministic length and semantic quality checks.
 * Preserves non-HTML text verbatim aside from whitespace normalization.
 */
export function normalizeDescriptionText(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  const withoutTags = stripHtmlTags(raw);
  const decoded = decodeBasicHtmlEntities(withoutTags);
  return decoded.replace(/\s+/g, ' ').trim();
}

export function hasMeaningfulDescription(raw?: string | null, minLength = 15): boolean {
  return normalizeDescriptionText(raw).length >= minLength;
}
