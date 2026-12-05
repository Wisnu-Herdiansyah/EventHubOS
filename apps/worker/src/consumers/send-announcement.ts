import { z } from 'zod';
import { escapeHtml, richTextToHtml, type EmailSender, type RichText } from '@eventhub/kernel';
import type { EventConsumer } from './consumer.ts';

export const ANNOUNCEMENT_REQUESTED = 'announcement.requested';

const payload = z.object({ announcementId: z.uuid() });

export interface AnnouncementEmailOptions {
  /** {handle} template of public sites (ADR-0021), or null: no event link. */
  publicSiteUrl: string | null;
}

/**
 * Emails an announcement to its recipients (ADR-0037), one message each. Someone who cancelled
 * after it was sent is skipped, never emailed. Each recipient is marked delivered or skipped in
 * the consumer's transaction. If sending fails partway, the marks roll back with it and the retry
 * goes through the list again: the per-recipient message ID is the provider's idempotency key, so
 * the people already emailed are not emailed twice.
 */
export function sendAnnouncementConsumer(
  sender: EmailSender,
  options: AnnouncementEmailOptions,
): EventConsumer {
  return {
    name: 'announcement.send_emails',
    eventTypes: [ANNOUNCEMENT_REQUESTED],
    async handle(event, client) {
      const p = payload.parse(event.payload);
      if (!event.organizationId) return;
      const { rows } = await client.query<{
        out_registration_id: string;
        out_email: string;
        out_name: string;
        out_active: boolean;
        out_subject: string;
        out_body: string;
        out_event_name: string;
        out_org_name: string;
        out_handle: string | null;
        out_event_slug: string;
      }>('SELECT * FROM eventhub.announcement_pending($1, $2)', [
        p.announcementId,
        event.organizationId,
      ]);
      // ADR-0077: a rich-text announcement also goes out as HTML, rendered by EventHub from the
      // stored blocks (never stored HTML). The plain-text version is always sent too.
      const contentRow = rows.length
        ? await client.query<{ content: RichText | null }>(
            'SELECT eventhub.announcement_content($1, $2) AS content',
            [p.announcementId, event.organizationId],
          )
        : null;
      const content = contentRow?.rows[0]?.content ?? null;
      const contentHtml = content ? richTextToHtml(content) : null;
      for (const r of rows) {
        if (r.out_active) {
          const site =
            options.publicSiteUrl && r.out_handle
              ? `${options.publicSiteUrl.replace('{handle}', r.out_handle)}/${r.out_event_slug}`
              : null;
          await sender.send({
            messageId: `${event.eventId}-${r.out_registration_id}`,
            to: r.out_email,
            template: 'event_announcement',
            // The event name first, so people see at once where it comes from.
            subject: `${r.out_event_name}: ${r.out_subject}`,
            text: [
              `Hello ${r.out_name},`,
              '',
              r.out_body,
              '',
              '—',
              `Sent by ${r.out_org_name} to people who signed up for ${r.out_event_name}.`,
              ...(site ? [`Event page: ${site}`] : []),
            ].join('\n'),
            ...(contentHtml
              ? {
                  html: announcementHtml(contentHtml, {
                    name: r.out_name,
                    orgName: r.out_org_name,
                    eventName: r.out_event_name,
                    site,
                  }),
                }
              : {}),
          });
        }
        await client.query('SELECT eventhub.announcement_mark($1, $2, $3, $4)', [
          p.announcementId,
          event.organizationId,
          r.out_registration_id,
          r.out_active,
        ]);
      }
    },
  };
}

/**
 * The HTML email around an announcement's rendered content: greeting, content and footer. Every
 * value from the database is escaped here; the content was rendered by richTextToHtml.
 */
export function announcementHtml(
  contentHtml: string,
  v: { name: string; orgName: string; eventName: string; site: string | null },
): string {
  const footer = `Sent by ${escapeHtml(v.orgName)} to people who signed up for ${escapeHtml(v.eventName)}.`;
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>',
    '<body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5;color:#1a2238;max-width:40rem;margin:0 auto;padding:1rem">',
    `<p>Hello ${escapeHtml(v.name)},</p>`,
    contentHtml,
    '<hr style="border:none;border-top:1px solid #d9d4c7;margin:1.5rem 0">',
    `<p style="font-size:0.875rem;color:#5b6275">${footer}${
      v.site
        ? `<br>Event page: <a href="${escapeHtml(v.site)}" rel="noopener noreferrer">${escapeHtml(v.site)}</a>`
        : ''
    }</p>`,
    '</body></html>',
  ].join('\n');
}
