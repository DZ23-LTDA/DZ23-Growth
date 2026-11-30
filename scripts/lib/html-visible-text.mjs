/**
 * Extracts the human-visible text used by the public-route soft-404 check.
 *
 * This intentionally does not mutate markup through repeated replacements:
 * removing one HTML fragment must never assemble a new executable tag. The
 * scanner consumes tags once and skips script/style bodies as opaque regions.
 */
export function extractVisibleText(html) {
  const lower = html.toLowerCase();
  const fragments = [];
  let cursor = 0;

  while (cursor < html.length) {
    const tagStart = html.indexOf('<', cursor);
    if (tagStart < 0) {
      fragments.push(html.slice(cursor));
      break;
    }

    fragments.push(html.slice(cursor, tagStart));
    const tagEnd = html.indexOf('>', tagStart + 1);
    if (tagEnd < 0) {
      fragments.push(html.slice(tagStart));
      break;
    }

    const tagHeader = lower.slice(tagStart + 1, tagEnd).trimStart();
    const tagName = /^\/?([a-z][a-z0-9:-]*)/u.exec(tagHeader)?.[1] ?? '';
    const isClosingTag = tagHeader.startsWith('/');
    cursor = tagEnd + 1;

    if (!isClosingTag && (tagName === 'script' || tagName === 'style')) {
      const closingStart = lower.indexOf(`</${tagName}`, cursor);
      if (closingStart < 0) break;
      const closingEnd = html.indexOf('>', closingStart + tagName.length + 2);
      if (closingEnd < 0) break;
      cursor = closingEnd + 1;
    }
  }

  return fragments.join(' ').replace(/\s+/gu, ' ').trim();
}
