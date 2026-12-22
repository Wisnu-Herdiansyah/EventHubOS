import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { siteConfig, siteDevPort } from '@/lib/config';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { after } from 'next/server';
import { SitePreview } from '@eventhub/microsite';
import { eventDateLine } from '@/lib/format';
import { RegisterForm } from '@/components/register-form';
import { TicketForm } from '@/components/ticket-form';
import { countView } from '@/lib/count-view';
import { countsAsView } from '@/lib/page-views';
import {
  publicEventPage,
  ticketOffer,
  type PublicEventPage as PublicEventPageData,
  type TicketOffer,
} from '@/lib/public-api';

type Params = Promise<{ handle: string; eventSlug: string }>;

/**
 * Tickets (ADR-0081) take the place of the free registration form: the ticket form while on
 * sale, a short status otherwise (ADR-0082). Without tickets, the registration form while open
 * or taking a waitlist, or a short status (ADR-0023).
 */
function registerSlot(
  page: PublicEventPageData,
  handle: string,
  eventSlug: string,
  offer: TicketOffer | null,
) {
  if (offer?.selling && offer.ticketTypes.length > 0) {
    return (
      <TicketForm
        handle={handle}
        eventSlug={eventSlug}
        checkoutKey={randomUUID()}
        tickets={offer.ticketTypes}
        privacyPolicyUrl={page.privacyPolicyUrl}
        timeZone={page.timezone}
      />
    );
  }
  // ADR-0082: once an event has ticket types, tickets replace free sign-up even while they are
  // not on sale (the API refuses free sign-up too).
  if (offer && offer.ticketTypes.length > 0) {
    return (
      <p className="site-notice" role="status">
        {page.registration.state === 'cancelled'
          ? 'This event is cancelled, so tickets are not on sale.'
          : 'Tickets are not on sale right now.'}
      </p>
    );
  }
  const r = page.registration;
  if (r.state === 'open' || r.state === 'waitlist') {
    const register = page.sections.find((s) => s.type === 'register');
    return (
      <RegisterForm
        handle={handle}
        eventSlug={eventSlug}
        privacyPolicyUrl={page.privacyPolicyUrl}
        ctaLabel={(register?.type === 'register' && register.ctaLabel) || 'Register'}
        waitlist={r.state === 'waitlist'}
        approval={r.approval}
        questions={r.questions}
      />
    );
  }
  const message =
    r.state === 'not_open_yet'
      ? `Registration opens ${r.opensAt ? eventDateLine(r.opensAt, page.timezone) : 'soon'}.`
      : r.state === 'cancelled'
        ? 'This event is cancelled, so registration is closed.'
        : r.state === 'full'
          ? 'This event is full.'
          : 'Registration is closed.';
  return (
    <p className="site-notice" role="status">
      {message}
    </p>
  );
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { handle, eventSlug } = await params;
  const page = await publicEventPage(handle, eventSlug);
  if (!page) return { title: 'Page not found' };
  const title = page.sharing.title ?? page.name;
  const description = page.sharing.description ?? undefined;
  // The sharing image (ADR-0046), as an absolute address on this event's own site: link
  // previews fetch it from there.
  const { domain, https } = siteConfig();
  const origin = `${https ? 'https' : 'http'}://${handle}.${domain}${siteDevPort()}`;
  const image = page.sharing.imageAssetId
    ? `${origin}/images/${page.sharing.imageAssetId}/large.webp`
    : undefined;
  return {
    title,
    description,
    // Unlisted events are shared by link only.
    robots: page.indexable ? { index: true, follow: true } : { index: false, follow: false },
    openGraph: {
      title,
      description,
      type: 'website',
      ...(image ? { images: [{ url: image }] } : {}),
    },
    twitter: image
      ? { card: 'summary_large_image', title, description, images: [image] }
      : { card: 'summary', title, description },
  };
}

/** A public event page: the published revision, rendered with the editor's own components. */
export default async function PublicEventPage({ params }: { params: Params }) {
  const { handle, eventSlug } = await params;
  const page = await publicEventPage(handle, eventSlug);
  if (!page) notFound();
  const offer = await ticketOffer(handle, eventSlug);
  // Page views (ADR-0044): counted after the response, for real page loads only.
  const h = await headers();
  if (countsAsView(h)) {
    const forwarded = h.get('x-forwarded-for');
    after(() => countView(handle, eventSlug, forwarded));
  }
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <main id="main">
        <SitePreview
          asPage
          brand={page.theme === 'default' ? undefined : page.theme}
          registerSlot={registerSlot(page, handle, eventSlug, offer)}
          name={page.name}
          lang={page.language}
          dateLine={eventDateLine(page.startsAt, page.timezone)}
          sections={page.sections}
          timezone={page.timezone}
          imageUrl={(id) => `/images/${id}/small.webp`}
          calendarHref={`/${eventSlug}/calendar.ics`}
          banner={
            page.cancellation ? (
              <>
                <p className="site-banner__title">This event is cancelled</p>
                <p className="site-banner__text">{page.cancellation.reason}</p>
              </>
            ) : undefined
          }
        />
      </main>
    </>
  );
}
