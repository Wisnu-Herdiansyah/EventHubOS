/**
 * Public site addressing (ADR-0021, D6): https://{handle}.{site domain}/{event-slug}.
 * Pure; unit-tested. Anything that is not exactly one valid handle label directly under the
 * configured domain resolves to nothing (and is answered 404).
 */
export const HANDLE = /^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$/;
export const SLUG = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
/** A library image (ADR-0042): /images/{uuid}/{small|large}.webp */
const IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IMAGE_FILE = /^(small|large)\.webp$/;
/** A ticket order's reference (ADR-0081). */
const ORDER = /^ord-[0-9a-f]{32}$/;

export function handleFromHost(host: string | null, siteDomain: string): string | null {
  if (!host) return null;
  const name = host.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  const suffix = `.${siteDomain.toLowerCase()}`;
  if (!name.endsWith(suffix)) return null;
  const label = name.slice(0, -suffix.length);
  return HANDLE.test(label) ? label : null;
}

/** Internal path for a public URL path, or null when it cannot be an event page. */
export function internalPath(handle: string, pathname: string): string | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length === 0) return `/s/${handle}`;
  // Cancel link from a registration email (ADR-0023); the slug is reserved for this.
  if (parts.length === 1 && parts[0] === 'cancel-registration') return `/c/${handle}`;
  // Feedback link from the email after an event (ADR-0063); this slug is reserved too.
  if (parts.length === 1 && parts[0] === 'feedback') return `/f/${handle}`;
  // Change your own details, from the registration email (ADR-0065); reserved too.
  if (parts.length === 1 && parts[0] === 'manage-registration') return `/m/${handle}`;
  if (parts.length === 1 && SLUG.test(parts[0]!)) return `/s/${handle}/${parts[0]}`;
  // An attendee's ticket (ADR-0029); the registration ID stays in the fragment.
  if (parts.length === 2 && SLUG.test(parts[0]!) && parts[1] === 'ticket') {
    return `/s/${handle}/${parts[0]}/ticket`;
  }
  // Where a ticket order stands: the payment page sends buyers back here (ADR-0081).
  if (parts.length === 2 && parts[0] === 'orders' && ORDER.test(parts[1]!)) {
    return `/o/${handle}/${parts[1]}`;
  }
  // The event as a calendar file (ADR-0048).
  if (parts.length === 2 && SLUG.test(parts[0]!) && parts[1] === 'calendar.ics') {
    return `/k/${handle}/${parts[0]}`;
  }
  // An image used on this organization's published pages (ADR-0042).
  if (
    parts.length === 3 &&
    parts[0] === 'images' &&
    IMAGE_ID.test(parts[1]!) &&
    IMAGE_FILE.test(parts[2]!)
  ) {
    return `/i/${handle}/${parts[1]}/${parts[2]!.replace('.webp', '')}`;
  }
  return null;
}
