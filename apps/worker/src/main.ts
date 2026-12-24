import { setTimeout as sleep } from 'node:timers/promises';
import pino from 'pino';
import { loadWorkerConfig } from '@eventhub/config';
import { createPool, outboxHealth } from '@eventhub/db';
import {
  InMemoryEmailSender,
  InMemoryObjectStore,
  redactingLogOptions,
  type EmailSender,
  type ObjectStore,
} from '@eventhub/kernel';
import { LocalDirectoryObjectStore } from '@eventhub/kernel/object-stores';
import { CloudStorageObjectStore, cloudStorageBucket } from '@eventhub/kernel/gcs-object-store';
import {
  SupabaseStorageObjectStore,
  supabaseStorageBucket,
} from '@eventhub/kernel/supabase-object-store';
import { deleteAssetObjectsConsumer } from './consumers/delete-asset-objects.ts';
import { SuppressingEmailSender, suppressionLookup } from './adapters/suppressing-email-sender.ts';
import { LocalFileEmailSender } from './adapters/local-file-email-sender.ts';
import { ResendEmailSender } from './adapters/resend-email-sender.ts';
import { sendInvitationEmailConsumer } from './consumers/send-invitation-email.ts';
import { sendMfaChangedEmailConsumer } from './consumers/send-mfa-email.ts';
import { sendSecurityChangedEmailConsumer } from './consumers/send-security-change-email.ts';
import { sendTwoStepReminderConsumer } from './consumers/send-two-step-reminder.ts';
import { sendSupportAccessEmailConsumer } from './consumers/send-support-access-email.ts';
import { sendDataDownloadEmailConsumer } from './consumers/send-data-download-email.ts';
import { sendAnnouncementConsumer } from './consumers/send-announcement.ts';
import { closeWaitlistsOnce } from './waitlist-closer.ts';
import { sendEventRemindersOnce } from './event-reminders.ts';
import { raisePaymentAlertsOnce } from './payment-alerts.ts';
import { runRetentionOnce } from './retention.ts';
import { sendFeedbackRequestsOnce } from './event-feedback.ts';
import {
  sendRegistrationCancelledConsumer,
  sendRegistrationConfirmationConsumer,
  sendRegistrationDeclinedConsumer,
} from './consumers/send-registration-email.ts';
import {
  sendGuestTicketConsumer,
  sendGuestWithdrawnConsumer,
} from './consumers/send-guest-ticket-email.ts';
import { sendPaymentAlertConsumer } from './consumers/send-payment-alert-email.ts';
import { sendOrderRefundedConsumer } from './consumers/send-refund-email.ts';
import { sendSecondPaymentConsumer } from './consumers/send-second-payment-email.ts';
import { sendSecondPaymentReturnedConsumer } from './consumers/send-second-payment-returned-email.ts';
import { sendTicketsIssuedConsumer } from './consumers/send-ticket-email.ts';
import {
  sendPasswordChangedEmailConsumer,
  sendPasswordResetEmailConsumer,
} from './consumers/send-password-reset-email.ts';
import { sendVerificationEmailConsumer } from './consumers/send-verification-email.ts';
import { OutboxDispatchPublisher } from './outbox-dispatch-publisher.ts';
import { relayOnce } from './outbox-relay.ts';

const config = loadWorkerConfig(process.env);
const logger = pino({
  level: config.logLevel,
  ...redactingLogOptions(),
});

function selectEmailSender(): EmailSender {
  switch (config.email.sender) {
    case 'in_memory':
      return new InMemoryEmailSender();
    case 'local_file':
      return new LocalFileEmailSender(config.email.localDir!);
    case 'resend':
      return new ResendEmailSender(config.email.resend!);
  }
}

/** Where deleted images are removed from (ADR-0042); null when not configured. */
function selectObjectStore(): ObjectStore | null {
  const c = config.objectStore;
  if (!c) return null;
  if (c.adapter === 'supabase') {
    return new SupabaseStorageObjectStore(
      supabaseStorageBucket({ ...c.supabase!, bucket: c.bucket! }),
    );
  }
  if (c.adapter === 'gcs') return new CloudStorageObjectStore(cloudStorageBucket(c.bucket!));
  return c.adapter === 'local_directory'
    ? new LocalDirectoryObjectStore(c.directory!)
    : new InMemoryObjectStore();
}

// Relay + consumer transactions run concurrently, so the pool needs headroom.
const pool = createPool({
  connectionString: config.database.workerUrl,
  applicationName: 'eventhub-worker',
  max: 4,
});
// Bounced and complaining addresses (ADR-0043) are checked before every email, through a
// separate small pool (see suppressionLookup).
const lookupPool = createPool({
  connectionString: config.database.workerUrl,
  applicationName: 'eventhub-worker-suppression',
  max: 2,
});
const emailSender = new SuppressingEmailSender(
  selectEmailSender(),
  suppressionLookup(lookupPool),
  logger,
);
const objectStore = selectObjectStore();
const consumers = [
  sendVerificationEmailConsumer(emailSender, {
    appBaseUrl: config.appBaseUrl,
    ttlSeconds: config.emailVerificationTtlSeconds,
    tokenSecret: config.emailTokenSecret,
  }),
  sendInvitationEmailConsumer(emailSender, {
    appBaseUrl: config.appBaseUrl,
    tokenSecret: config.emailTokenSecret,
  }),
  sendPasswordResetEmailConsumer(emailSender, {
    appBaseUrl: config.appBaseUrl,
    ttlSeconds: config.passwordResetTtlSeconds,
    tokenSecret: config.emailTokenSecret,
  }),
  sendPasswordChangedEmailConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendMfaChangedEmailConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendSecurityChangedEmailConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendSupportAccessEmailConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendDataDownloadEmailConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendTwoStepReminderConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendAnnouncementConsumer(emailSender, { publicSiteUrl: config.publicSiteUrl }),
  sendRegistrationConfirmationConsumer(emailSender, {
    publicSiteUrl: config.publicSiteUrl,
    tokenSecret: config.emailTokenSecret,
  }),
  sendRegistrationCancelledConsumer(emailSender),
  sendRegistrationDeclinedConsumer(emailSender),
  sendTicketsIssuedConsumer(emailSender, { publicSiteUrl: config.publicSiteUrl }),
  sendOrderRefundedConsumer(emailSender),
  sendSecondPaymentConsumer(emailSender),
  sendSecondPaymentReturnedConsumer(emailSender),
  sendPaymentAlertConsumer(emailSender, { appBaseUrl: config.appBaseUrl }),
  sendGuestTicketConsumer(emailSender, { publicSiteUrl: config.publicSiteUrl }),
  sendGuestWithdrawnConsumer(emailSender),
  ...(objectStore ? [deleteAssetObjectsConsumer(objectStore)] : []),
];
// PostgreSQL outbox broker (ADR-0009): the outbox table is the durable queue.
const publisher = new OutboxDispatchPublisher(pool, consumers);
const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());
process.once('SIGINT', () => controller.abort());

/**
 * Health snapshot for alerting (ADR-0009, runbook). Log-based until the observability stack is
 * chosen: alert on `outbox health` records at level warn/error.
 */
let lastHealthAt = 0;
async function reportHealth(): Promise<void> {
  if (Date.now() - lastHealthAt < config.outbox.healthIntervalMs) return;
  lastHealthAt = Date.now();
  try {
    const h = await outboxHealth(pool);
    const lagging = h.oldestDueAgeSeconds >= config.outbox.lagWarnSeconds;
    const context = { ...h, lagWarnSeconds: config.outbox.lagWarnSeconds };
    if (h.dead > 0) logger.error(context, 'outbox health: dead-lettered events need attention');
    else if (lagging) logger.warn(context, 'outbox health: delivery is lagging');
    else logger.info(context, 'outbox health');
  } catch (error) {
    logger.error({ err: error }, 'outbox health check failed');
  }
}

/** Waitlists of events whose registration has closed (ADR-0038), checked every sweep interval. */
const WAITLIST_CLOSE_INTERVAL_MS = config.sweepIntervalMs;
let lastWaitlistCloseAt = 0;
async function closeWaitlists(): Promise<void> {
  if (Date.now() - lastWaitlistCloseAt < WAITLIST_CLOSE_INTERVAL_MS) return;
  lastWaitlistCloseAt = Date.now();
  try {
    const told = await closeWaitlistsOnce(pool, emailSender, {
      publicSiteUrl: config.publicSiteUrl,
    });
    if (told > 0) logger.info({ told }, 'waitlists closed');
  } catch (error) {
    logger.error({ err: error }, 'closing waitlists failed');
  }
}

/** Reminders for events starting within 24 hours (ADR-0062), checked every sweep interval. */
const REMINDER_INTERVAL_MS = config.sweepIntervalMs;
let lastReminderAt = 0;
async function sendReminders(): Promise<void> {
  if (Date.now() - lastReminderAt < REMINDER_INTERVAL_MS) return;
  lastReminderAt = Date.now();
  try {
    const reminded = await sendEventRemindersOnce(pool, emailSender, {
      publicSiteUrl: config.publicSiteUrl,
    });
    if (reminded > 0) logger.info({ reminded }, 'event reminders sent');
  } catch (error) {
    logger.error({ err: error }, 'sending event reminders failed');
  }
}

/** Feedback requests for events that have ended (ADR-0063), checked every sweep interval. */
const FEEDBACK_INTERVAL_MS = config.sweepIntervalMs;
let lastFeedbackAt = 0;
async function sendFeedbackRequests(): Promise<void> {
  if (Date.now() - lastFeedbackAt < FEEDBACK_INTERVAL_MS) return;
  lastFeedbackAt = Date.now();
  try {
    const asked = await sendFeedbackRequestsOnce(pool, emailSender, {
      publicSiteUrl: config.publicSiteUrl,
      tokenSecret: config.emailTokenSecret,
    });
    if (asked > 0) logger.info({ asked }, 'feedback requests sent');
  } catch (error) {
    logger.error({ err: error }, 'sending feedback requests failed');
  }
}

/** Retention (ADR-0074): erase attendee data and delete platform records past their period. */
const RETENTION_INTERVAL_MS = config.sweepIntervalMs;
let lastRetentionAt = 0;
async function applyRetention(): Promise<void> {
  if (Date.now() - lastRetentionAt < RETENTION_INTERVAL_MS) return;
  lastRetentionAt = Date.now();
  try {
    const pass = await runRetentionOnce(pool);
    const rest = [...Object.values(pass.purged), ...Object.values(pass.orders)];
    const purged = rest.reduce((n, v) => n + v, 0);
    // Counts only: never who was erased.
    if (pass.erased + purged > 0) logger.info({ ...pass }, 'retention pass');
  } catch (error) {
    logger.error({ err: error }, 'retention pass failed');
  }
}

/** Refunds the payment provider is silent about (ADR-0089), checked every sweep interval. */
const PAYMENT_ALERT_INTERVAL_MS = config.sweepIntervalMs;
let lastPaymentAlertAt = 0;
async function raisePaymentAlerts(): Promise<void> {
  if (Date.now() - lastPaymentAlertAt < PAYMENT_ALERT_INTERVAL_MS) return;
  lastPaymentAlertAt = Date.now();
  try {
    const raised = await raisePaymentAlertsOnce(pool);
    if (raised > 0) logger.warn({ raised }, 'refunds without an answer: staff alerted');
  } catch (error) {
    logger.error({ err: error }, 'raising payment alerts failed');
  }
}

logger.info(
  {
    adapter: publisher.name,
    // Not `email`: that name is always redacted (ADR-0060).
    emailSender: config.email.sender,
    consumers: consumers.map((c) => c.name),
  },
  'outbox relay started',
);
while (!controller.signal.aborted) {
  try {
    const stats = await relayOnce(pool, publisher, config.outbox, logger);
    if (stats.published + stats.retried + stats.deadLettered > 0) logger.info(stats, 'relay pass');
  } catch (error) {
    logger.error({ err: error }, 'relay pass failed');
  }
  await reportHealth();
  await closeWaitlists();
  await sendReminders();
  await sendFeedbackRequests();
  await applyRetention();
  await raisePaymentAlerts();
  await sleep(config.outbox.pollIntervalMs, undefined, { signal: controller.signal }).catch(
    () => undefined,
  );
}
await Promise.all([pool.end(), lookupPool.end()]);
logger.info('outbox relay stopped');
