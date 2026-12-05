/**
 * Rich text (ADR-0077): the limits and the link rule shared by the API's schema and EventHub's
 * renderer. The block types and the renderer live in @eventhub/microsite.
 */

/** Limits, enforced by the API's schema. */
export const RICH_TEXT_LIMITS = {
  blocks: 100,
  inlinesPerBlock: 100,
  listItems: 50,
  runLength: 2000,
  hrefLength: 2000,
  totalText: 20000,
} as const;

/**
 * A link address EventHub will render: `https:` or `mailto:` only, parsed as a URL, with no
 * whitespace or control characters. Anything else (javascript:, data:, http:, relative) is refused.
 */
export function isSafeHref(href: string): boolean {
  if (href.length === 0 || href.length > RICH_TEXT_LIMITS.hrefLength) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(href)) return false;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return url.hostname.length > 0;
  if (url.protocol === 'mailto:') return url.pathname.includes('@');
  return false;
}
