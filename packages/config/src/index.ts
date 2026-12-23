import { z } from 'zod';

/**
 * Typed, validated, environment-scoped configuration. Loading fails closed: a missing or
 * invalid critical value aborts startup. Error messages name the offending keys but never
 * echo values, because values may be secrets (connection strings embed passwords).
 */

export const DEPLOY_ENVIRONMENTS = ['local', 'ci', 'staging', 'production'] as const;
export type DeployEnvironment = (typeof DEPLOY_ENVIRONMENTS)[number];

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export class ConfigError extends Error {
  readonly keys: readonly string[];
  constructor(keys: readonly string[], reason: string) {
    super(`Invalid configuration (${reason}): ${keys.join(', ')}`);
    this.name = 'ConfigError';
    this.keys = keys;
  }
}

const postgresUrl = z
  .string()
  .min(1)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'postgres:' || u.protocol === 'postgresql:';
    } catch {
      return false;
    }
  }, 'must be a postgres:// URL');

function isRemoteEnvironment(env: DeployEnvironment): boolean {
  return env === 'staging' || env === 'production';
}

/**
 * A Cloud SQL socket directory, as Cloud Run mounts it for an attached instance:
 * /cloudsql/<project>:<region>:<instance> (ADR-0057).
 */
const CLOUD_SQL_SOCKET =
  /^\/cloudsql\/[a-z][a-z0-9-]{4,28}[a-z0-9]:[a-z]+-[a-z]+[0-9]+:[a-z][a-z0-9-]{0,96}[a-z0-9]$/;

export type DatabaseTransport = 'tls' | 'cloud_sql_socket' | 'insecure';

/**
 * How a database URL reaches its server, judged the way the driver reads it (ADR-0057). The
 * driver uses a `host` query parameter instead of the URL's own host, so that parameter is what
 * decides.
 *
 * - `tls`: a network address with exactly `sslmode=verify-full`: the server's certificate and
 *   name are both checked.
 * - `cloud_sql_socket`: exactly host `localhost`, no port, and one query parameter
 *   `host=/cloudsql/<project>:<region>:<instance>`, with no `sslmode`. Cloud Run's Cloud SQL proxy sits behind that socket: it encrypts the connection
 *   and checks the service's identity. The application opens no network connection itself.
 * - `insecure`: anything else, including any other socket path, other spellings of a socket,
 *   and a socket address that also asks for TLS (the driver would attempt TLS on the socket).
 */
export function databaseTransport(url: string): DatabaseTransport {
  const u = new URL(url);
  const hosts = u.searchParams.getAll('host');
  // Verified TLS means exactly one `sslmode=verify-full` and nothing that changes what it means
  // (ADR-0061). The driver takes the LAST `sslmode` when it is repeated, treats `require` as
  // unverified once `uselibpqcompat` is set, and will weaken `require` in its next major version.
  const sslmodes = u.searchParams.getAll('sslmode');
  const tls =
    sslmodes.length === 1 &&
    sslmodes[0] === 'verify-full' &&
    !u.searchParams.has('uselibpqcompat') &&
    !u.searchParams.has('ssl');
  let urlHost: string;
  try {
    urlHost = decodeURIComponent(u.hostname);
  } catch {
    return 'insecure';
  }
  // A socket written into the URL's host position: not the accepted spelling.
  if (urlHost.startsWith('/')) return 'insecure';
  if (hosts.length === 0) return tls ? 'tls' : 'insecure';
  if (hosts.length > 1) return 'insecure';
  const host = hosts[0]!;
  if (!host.startsWith('/')) return tls ? 'tls' : 'insecure';
  const canonical =
    CLOUD_SQL_SOCKET.test(host) &&
    u.hostname === 'localhost' &&
    u.port === '' &&
    !u.searchParams.has('sslmode') &&
    !u.searchParams.has('ssl') &&
    !u.searchParams.has('port');
  return canonical ? 'cloud_sql_socket' : 'insecure';
}

function parse<T extends z.ZodType>(
  schema: T,
  env: Readonly<Record<string, string | undefined>>,
): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const keys = [...new Set(result.error.issues.map((i) => String(i.path[0] ?? '(root)')))];
    throw new ConfigError(keys, 'missing or malformed');
  }
  return result.data;
}

function assertDatabaseTls(
  environment: DeployEnvironment,
  entries: Readonly<Record<string, string>>,
): void {
  if (!isRemoteEnvironment(environment)) return;
  const insecure = Object.entries(entries)
    .filter(([, url]) => databaseTransport(url) === 'insecure')
    .map(([k]) => k);
  if (insecure.length > 0) {
    throw new ConfigError(
      insecure,
      `sslmode=verify-full (given once), or the Cloud SQL socket form (ADR-0057), is mandatory in ${environment}`,
    );
  }
}

/**
 * Object storage for uploaded images (ADR-0042). Optional: without it, image uploads report
 * themselves as unavailable.
 * - `gcs`: a private Cloud Storage bucket (ADR-0056, the chosen platform). Credentials come from
 *   Application Default Credentials (the service account), never from configuration.
 * - `supabase`: a private Supabase Storage bucket (ADR-0054; built, not in use). The secret key
 *   comes from the environment (the secret store), never from a file in the repository.
 * Only these two are allowed in staging/production.
 * - `local_directory` (local development, e2e) and `in_memory` (tests) are refused in
 *   staging/production, so no remote environment silently keeps files on one machine's disk.
 */
export const OBJECT_STORE_ADAPTERS = ['supabase', 'gcs', 'local_directory', 'in_memory'] as const;
export type ObjectStoreAdapter = (typeof OBJECT_STORE_ADAPTERS)[number];
export interface ObjectStoreConfig {
  adapter: ObjectStoreAdapter;
  /** Present for `local_directory`. */
  directory: string | undefined;
  /** Present for `gcs` and `supabase`. */
  bucket: string | undefined;
  /** Present for `supabase`. */
  supabase: { url: string; secretKey: string } | undefined;
}

/** Cloud Storage bucket names (no dots: domain-named buckets need verification). */
const GCS_BUCKET_NAME = /^[a-z0-9][a-z0-9_-]{1,61}[a-z0-9]$/;

const objectStoreFields = {
  OBJECT_STORE: z.enum(OBJECT_STORE_ADAPTERS).optional(),
  OBJECT_STORE_DIR: z.string().min(1).optional(),
  GCS_BUCKET: z.string().regex(GCS_BUCKET_NAME, 'a Cloud Storage bucket name').optional(),
  SUPABASE_URL: z
    .string()
    .regex(/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/, 'https://<project>.supabase.co')
    .optional(),
  SUPABASE_STORAGE_BUCKET: z
    .string()
    .regex(GCS_BUCKET_NAME, 'a bucket name (lowercase letters, digits, - and _)')
    .optional(),
  SUPABASE_SECRET_KEY: z.string().min(20).max(1000).optional(),
};

function objectStoreConfig(
  environment: DeployEnvironment,
  c: {
    OBJECT_STORE?: ObjectStoreAdapter | undefined;
    OBJECT_STORE_DIR?: string | undefined;
    GCS_BUCKET?: string | undefined;
    SUPABASE_URL?: string | undefined;
    SUPABASE_STORAGE_BUCKET?: string | undefined;
    SUPABASE_SECRET_KEY?: string | undefined;
  },
): ObjectStoreConfig | null {
  if (!c.OBJECT_STORE) return null;
  if (
    c.OBJECT_STORE !== 'gcs' &&
    c.OBJECT_STORE !== 'supabase' &&
    isRemoteEnvironment(environment)
  ) {
    throw new ConfigError(
      ['OBJECT_STORE'],
      `local-only object stores are refused in ${environment}; use supabase (ADR-0054)`,
    );
  }
  if (c.OBJECT_STORE === 'supabase') {
    const missing = (
      ['SUPABASE_URL', 'SUPABASE_STORAGE_BUCKET', 'SUPABASE_SECRET_KEY'] as const
    ).filter((k) => !c[k]);
    if (missing.length > 0)
      throw new ConfigError([...missing], 'required when OBJECT_STORE=supabase');
  }
  if (c.OBJECT_STORE === 'local_directory' && !c.OBJECT_STORE_DIR) {
    throw new ConfigError(['OBJECT_STORE_DIR'], 'required when OBJECT_STORE=local_directory');
  }
  if (c.OBJECT_STORE === 'gcs' && !c.GCS_BUCKET) {
    throw new ConfigError(['GCS_BUCKET'], 'required when OBJECT_STORE=gcs');
  }
  return {
    adapter: c.OBJECT_STORE,
    directory: c.OBJECT_STORE === 'local_directory' ? c.OBJECT_STORE_DIR : undefined,
    bucket:
      c.OBJECT_STORE === 'gcs'
        ? c.GCS_BUCKET
        : c.OBJECT_STORE === 'supabase'
          ? c.SUPABASE_STORAGE_BUCKET
          : undefined,
    supabase:
      c.OBJECT_STORE === 'supabase'
        ? { url: c.SUPABASE_URL!, secretKey: c.SUPABASE_SECRET_KEY! }
        : undefined,
  };
}

/** Public event site address with a {handle} placeholder (ADR-0021). */
const publicSiteUrlField = z
  .string()
  .regex(/^https?:\/\/\{handle\}\.[a-z0-9.-]+(:\d+)?$/i, 'e.g. https://{handle}.eventhub.example')
  .optional();

/**
 * Payment gateways (ADR-0070, ADR-0081).  `in_memory` is a fake. `xendit` is
 * Xendit in its test mode (ADR-0090): refused in staging and production until it has passed the
 * gateway contract against Xendit itself.
 */
export const PAYMENT_GATEWAYS = ['in_memory', 'xendit'] as const;

const baseSchema = z.object({
  EVENTHUB_ENV: z.enum(DEPLOY_ENVIRONMENTS),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
});

/** Breached-password screening adapters (ADR-0078); only the first is allowed remotely. */
export const BREACHED_PASSWORD_CHECKS = ['pwned_passwords', 'in_memory', 'off'] as const;
/** Where rate-limit counters live (ADR-0076). */
export const RATE_LIMIT_STORES = ['in_memory', 'valkey'] as const;

const apiSchema = baseSchema.extend({
  HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  HTTP_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_APP_URL: postgresUrl,
  // 'false' (default), 'true' (local/ci only), or a comma-separated list of trusted proxy IPs/CIDRs
  // (e.g. the admin web app's address) whose X-Forwarded-For is believed for client IPs. Apps
  // without a fixed address sign the visitor's address instead (VISITOR_ADDRESS_KEY, ADR-0058).
  TRUST_PROXY: z
    .string()
    .default('false')
    .transform((v, ctx): boolean | string[] => {
      if (v === 'false') return false;
      if (v === 'true') return true;
      const list = v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const ok =
        list.length > 0 &&
        list.every((s) => /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(s) && /[.:]/.test(s));
      if (!ok) {
        ctx.addIssue({
          code: 'custom',
          message: 'Use false, true, or a list of IPs/CIDRs',
        });
        return z.NEVER;
      }
      return list;
    }),
  /**
   * The key shared with the admin and site apps, which sign each visitor's address with it
   * (ADR-0058). Secret. Optional: without it, signed addresses are ignored.
   */
  VISITOR_ADDRESS_KEY: z.string().min(32).max(200).optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(300),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
  // Idle timeout (ADR-0018). Activity is recorded every 5 minutes, hence the 15-minute floor.
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(15).max(1440).default(60),
  LOGIN_MAX_FAILURES: z.coerce.number().int().min(3).max(50).default(5),
  LOGIN_LOCK_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  INVITATION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  /**
   * 32 random bytes, base64, sealing authenticator-app secrets (ADR-0022). Required in staging and
   * production; without it locally, two-step verification reports itself as unavailable.
   */
  MFA_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine(
      (v) => v === undefined || Buffer.from(v, 'base64').length === 32,
      'Must be 32 bytes, base64-encoded (e.g. openssl rand -base64 32)',
    ),
  /**
   * The admin app's origin, e.g. https://admin.eventhub.example (ADR-0033). Passkeys are bound to
   * its host name; without it, passkeys report themselves as unavailable.
   */
  PASSKEY_ORIGIN: z
    .url({ protocol: /^https?$/ })
    .optional()
    .refine((v) => v === undefined || new URL(v).origin === v.replace(/\/$/, ''), {
      message: 'Use an origin only, e.g. https://admin.eventhub.example',
    }),
  ...objectStoreFields,
  /**
   * Signing secret of the email provider's delivery webhook (ADR-0043), `whsec_` + base64.
   * Without it the webhook route is off (404) and no bounces are recorded.
   */
  RESEND_WEBHOOK_SECRET: z
    .string()
    .regex(/^(whsec_)?[A-Za-z0-9+/]{22,}={0,2}$/, 'Use the whsec_… secret of the webhook')
    .optional(),
  /**
   * Breached-password screening (ADR-0078): `pwned_passwords` asks the Pwned Passwords range
   * API (no key needed); `in_memory` uses a short built-in list (tests); `off` skips it. Only
   * `pwned_passwords` is allowed in staging and production.
   */
  BREACHED_PASSWORD_CHECK: z.enum(BREACHED_PASSWORD_CHECKS).default('pwned_passwords'),
  /**
   * Rate-limit counters (ADR-0076): `in_memory` counts per API instance; `valkey` shares them
   * through Memorystore for Valkey, falling back to per-instance counting while it is unreachable.
   */
  RATE_LIMIT_STORE: z.enum(RATE_LIMIT_STORES).default('in_memory'),
  /** Secret (may hold a password): valkey://host:port, or valkeys:// for TLS. Never logged. */
  VALKEY_URL: z
    .string()
    .regex(/^valkeys?:\/\/[^\s]+$/, 'Use valkey://host:port or valkeys://host:port')
    .optional(),
  /** The store's server CA certificate (PEM), for valkeys:// with a private CA. Not a secret. */
  VALKEY_CA_CERT: z
    .string()
    .refine((v) => v.includes('-----BEGIN CERTIFICATE-----'), 'Use a PEM certificate')
    .optional(),
  /**
   * Paid tickets (ADR-0081): which payment gateway opens checkouts. `in_memory` is a fake and
   * `xendit` is Xendit's test mode; both are for local and test only. Without a gateway, paid checkout is off.
   */
  PAYMENT_GATEWAY: z.enum(PAYMENT_GATEWAYS).optional(),
  /** Secret: the key the `in_memory` gateway signs its test webhooks with (32+ characters). */
  PAYMENT_TEST_SIGNING_KEY: z.string().min(32).max(200).optional(),
  /** Secret: Xendit's test mode secret key. A live or public key is refused (ADR-0090). */
  XENDIT_SECRET_KEY: z
    .string()
    .regex(/^xnd_development_\S{8,200}$/, "Use Xendit's test mode secret key")
    .optional(),
  /** Secret: the webhook verification token from Xendit's dashboard. */
  XENDIT_WEBHOOK_TOKEN: z.string().min(16).max(200).optional(),
  /** The platform's own Xendit business ID, which receives the platform fee. Not a secret. */
  XENDIT_PLATFORM_ACCOUNT_ID: z
    .string()
    .regex(/^[0-9a-f]{24}$/, 'a 24-character business ID')
    .optional(),
  /**
   * EventHub's platform fee on each order (ADR-0081): basis points of the order amount (250 =
   * 2.5%), plus PLATFORM_FEE_FLAT_RUPIAH per ticket. There is no default: until the rate is set
   * for an environment, paid checkout stays off.
   */
  PLATFORM_FEE_BASIS_POINTS: z.coerce.number().int().min(0).max(10_000).optional(),
  PLATFORM_FEE_FLAT_RUPIAH: z.coerce.number().int().min(0).max(1_000_000).optional(),
  /**
   * What happens to EventHub's platform fee when an organizer refunds an order (ADR-0083). The
   * buyer always gets everything back; `return` takes the fee's part from EventHub, `keep` takes
   * it all from the organizer. There is no default: until it is set, refunds stay off.
   */
  REFUND_PLATFORM_FEE: z.enum(['return', 'keep']).optional(),
  /** Where the payment page sends buyers back to (ADR-0081); the same value as the worker's. */
  PUBLIC_SITE_URL: publicSiteUrlField,
});

/** Paid checkout settings (ADR-0081); each part null when not configured. */
export interface PaymentsConfig {
  /** `signingKey`, `secretKey` and `webhookToken` are secrets: never log. */
  gateway:
    | { kind: 'in_memory'; signingKey: string }
    | { kind: 'xendit'; secretKey: string; webhookToken: string; platformAccountId: string }
    | null;
  platformFee: { basisPoints: number; flatRupiahPerTicket: number } | null;
  /** Whether a refund returns the platform fee (ADR-0083); null: refunds are off. */
  refundPlatformFee: 'return' | 'keep' | null;
  publicSiteUrl: string | null;
}

export interface ApiConfig {
  environment: DeployEnvironment;
  /** How new passwords are screened against breached passwords (ADR-0078). */
  breachedPasswordCheck: (typeof BREACHED_PASSWORD_CHECKS)[number];
  /** Shared rate-limit counters (ADR-0076); null counts per instance. `url` is a secret. */
  rateLimitStore: { kind: 'valkey'; url: string; caCert: string | null } | null;
  logLevel: (typeof LOG_LEVELS)[number];
  http: { host: string; port: number; trustProxy: boolean | string[] };
  visitorAddressKey: string | null;
  database: { appUrl: string };
  rateLimitPerMinute: number;
  auth: {
    sessionTtlSeconds: number;
    sessionIdleSeconds: number;
    loginMaxFailures: number;
    loginLockSeconds: number;
  };
  invitations: { ttlSeconds: number };
  /** null: not configured (local/ci only), so MFA enrolment and sign-in report unavailable. */
  mfa: { encryptionKey: Buffer | null };
  /** Passkeys (ADR-0033); null when PASSKEY_ORIGIN is not set. */
  passkeys: { origin: string; rpId: string } | null;
  /** Image storage (ADR-0042); null when OBJECT_STORE is not set. */
  objectStore: ObjectStoreConfig | null;
  /** Secret: never log. Null keeps the email feedback webhook off (ADR-0043). */
  emailWebhookSecret: string | null;
  payments: PaymentsConfig;
}

export function loadApiConfig(env: Readonly<Record<string, string | undefined>>): ApiConfig {
  const c = parse(apiSchema, env);
  assertDatabaseTls(c.EVENTHUB_ENV, { DATABASE_APP_URL: c.DATABASE_APP_URL });
  if (c.TRUST_PROXY === true && isRemoteEnvironment(c.EVENTHUB_ENV)) {
    // Trusting every hop would let any client spoof its IP and dodge per-IP auth rate limits.
    throw new ConfigError(
      ['TRUST_PROXY'],
      `list the trusted proxy addresses explicitly in ${c.EVENTHUB_ENV}`,
    );
  }
  if (
    c.PASSKEY_ORIGIN &&
    isRemoteEnvironment(c.EVENTHUB_ENV) &&
    !c.PASSKEY_ORIGIN.startsWith('https://')
  ) {
    // Browsers only allow WebAuthn on secure origins; http is for local development.
    throw new ConfigError(['PASSKEY_ORIGIN'], `must use https in ${c.EVENTHUB_ENV}`);
  }
  if (!c.MFA_ENCRYPTION_KEY && isRemoteEnvironment(c.EVENTHUB_ENV)) {
    throw new ConfigError(['MFA_ENCRYPTION_KEY'], `is required in ${c.EVENTHUB_ENV}`);
  }
  // pragma: allowlist nextline secret (a setting name, not a secret)
  if (c.BREACHED_PASSWORD_CHECK !== 'pwned_passwords' && isRemoteEnvironment(c.EVENTHUB_ENV)) {
    throw new ConfigError(
      ['BREACHED_PASSWORD_CHECK'],
      `must be pwned_passwords in ${c.EVENTHUB_ENV}`,
    );
  }
  if (c.RATE_LIMIT_STORE === 'valkey' && !c.VALKEY_URL) {
    throw new ConfigError(['VALKEY_URL'], 'is required when RATE_LIMIT_STORE is valkey');
  }
  if (
    c.RATE_LIMIT_STORE === 'valkey' &&
    isRemoteEnvironment(c.EVENTHUB_ENV) &&
    !c.VALKEY_URL!.startsWith('valkeys://')
  ) {
    // Counters hold hashed addresses only, but traffic leaves the instance: encrypt it, as
    // database connections are (ADR-0061).
    throw new ConfigError(['VALKEY_URL'], `must use valkeys:// (TLS) in ${c.EVENTHUB_ENV}`);
  }
  if (c.PAYMENT_GATEWAY && isRemoteEnvironment(c.EVENTHUB_ENV)) {
    throw new ConfigError(
      ['PAYMENT_GATEWAY'],
      `${c.PAYMENT_GATEWAY} is for local and test use and is refused in ${c.EVENTHUB_ENV}`,
    );
  }
  if (c.PAYMENT_GATEWAY === 'xendit') {
    const missing = (
      ['XENDIT_SECRET_KEY', 'XENDIT_WEBHOOK_TOKEN', 'XENDIT_PLATFORM_ACCOUNT_ID'] as const
    ).filter((key) => !c[key]);
    if (missing.length > 0) throw new ConfigError(missing, 'is required with xendit');
    if (c.REFUND_PLATFORM_FEE === 'return') {
      // Xendit does not return a split on refund, and pauses transfers from February 2027.
      throw new ConfigError(['REFUND_PLATFORM_FEE'], 'xendit cannot return the fee: use keep');
    }
  }
  if (c.PAYMENT_GATEWAY === 'in_memory') {
    if (!c.PAYMENT_TEST_SIGNING_KEY) {
      throw new ConfigError(['PAYMENT_TEST_SIGNING_KEY'], `is required with ${c.PAYMENT_GATEWAY}`);
    }
  }
  if (c.PLATFORM_FEE_FLAT_RUPIAH !== undefined && c.PLATFORM_FEE_BASIS_POINTS === undefined) {
    // Half a fee is a mistake, not a choice: set the rate too (0 for none).
    throw new ConfigError(
      ['PLATFORM_FEE_BASIS_POINTS'],
      'is required with PLATFORM_FEE_FLAT_RUPIAH (0 for no percentage)',
    );
  }
  if (
    c.PUBLIC_SITE_URL &&
    isRemoteEnvironment(c.EVENTHUB_ENV) &&
    !c.PUBLIC_SITE_URL.startsWith('https://')
  ) {
    throw new ConfigError(['PUBLIC_SITE_URL'], `must use https in ${c.EVENTHUB_ENV}`);
  }
  return {
    environment: c.EVENTHUB_ENV,
    breachedPasswordCheck: c.BREACHED_PASSWORD_CHECK,
    rateLimitStore:
      c.RATE_LIMIT_STORE === 'valkey'
        ? { kind: 'valkey', url: c.VALKEY_URL!, caCert: c.VALKEY_CA_CERT ?? null }
        : null,
    logLevel: c.LOG_LEVEL,
    http: { host: c.HTTP_HOST, port: c.HTTP_PORT, trustProxy: c.TRUST_PROXY },
    database: { appUrl: c.DATABASE_APP_URL },
    rateLimitPerMinute: c.RATE_LIMIT_PER_MINUTE,
    auth: {
      sessionTtlSeconds: c.SESSION_TTL_HOURS * 3600,
      sessionIdleSeconds: c.SESSION_IDLE_MINUTES * 60,
      loginMaxFailures: c.LOGIN_MAX_FAILURES,
      loginLockSeconds: c.LOGIN_LOCK_SECONDS,
    },
    invitations: { ttlSeconds: c.INVITATION_TTL_HOURS * 3600 },
    mfa: {
      encryptionKey: c.MFA_ENCRYPTION_KEY ? Buffer.from(c.MFA_ENCRYPTION_KEY, 'base64') : null,
    },
    passkeys: c.PASSKEY_ORIGIN
      ? {
          origin: new URL(c.PASSKEY_ORIGIN).origin,
          rpId: new URL(c.PASSKEY_ORIGIN).hostname,
        }
      : null,
    objectStore: objectStoreConfig(c.EVENTHUB_ENV, c),
    emailWebhookSecret: c.RESEND_WEBHOOK_SECRET ?? null,
    visitorAddressKey: c.VISITOR_ADDRESS_KEY ?? null,
    payments: {
      gateway:
        c.PAYMENT_GATEWAY === 'in_memory'
          ? { kind: 'in_memory', signingKey: c.PAYMENT_TEST_SIGNING_KEY! }
          : c.PAYMENT_GATEWAY === 'xendit'
            ? {
                kind: 'xendit',
                secretKey: c.XENDIT_SECRET_KEY!,
                webhookToken: c.XENDIT_WEBHOOK_TOKEN!,
                platformAccountId: c.XENDIT_PLATFORM_ACCOUNT_ID!,
              }
            : null,
      platformFee:
        c.PLATFORM_FEE_BASIS_POINTS === undefined
          ? null
          : {
              basisPoints: c.PLATFORM_FEE_BASIS_POINTS,
              flatRupiahPerTicket: c.PLATFORM_FEE_FLAT_RUPIAH ?? 0,
            },
      refundPlatformFee: c.REFUND_PLATFORM_FEE ?? null,
      publicSiteUrl: c.PUBLIC_SITE_URL ?? null,
    },
  };
}

/**
 * Event broker adapters. `postgres_outbox` (ADR-0009): the durable PostgreSQL outbox, delivered
 * to this worker's in-process consumers. Allowed in every environment.
 */
export const EVENT_PUBLISHER_ADAPTERS = ['postgres_outbox'] as const;

/**
 * Email adapters (ADR-0008): `resend` (production provider), plus the local fakes `in_memory` (CI)
 * and `local_file` (JSON files for local development), which are refused in staging/production.
 */
export const EMAIL_SENDER_ADAPTERS = ['resend', 'in_memory', 'local_file'] as const;
const LOCAL_EMAIL_SENDERS: ReadonlySet<string> = new Set(['in_memory', 'local_file']);

/** `Display Name <local@domain>` or a bare address. */
const EMAIL_FROM_RE = /^(?:[^<>\r\n]{1,100} )?<?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/;

const workerSchema = baseSchema.extend({
  DATABASE_WORKER_URL: postgresUrl,
  EVENT_PUBLISHER: z.enum(EVENT_PUBLISHER_ADAPTERS),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1000),
  // How often the timed jobs look for work: waitlist closing, reminders, feedback requests.
  SWEEP_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  OUTBOX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(12),
  OUTBOX_HEALTH_INTERVAL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
  OUTBOX_LAG_WARN_SECONDS: z.coerce.number().int().min(10).max(86_400).default(300),
  EMAIL_SENDER: z.enum(EMAIL_SENDER_ADAPTERS),
  EMAIL_LOCAL_DIR: z.string().min(1).optional(),
  EMAIL_FROM: z.string().regex(EMAIL_FROM_RE).optional(),
  RESEND_API_KEY: z.string().min(10).max(200).optional(),
  RESEND_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://api.resend.com'),
  RESEND_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  APP_BASE_URL: z.url({ protocol: /^https?$/ }),
  EMAIL_VERIFICATION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  // Password reset links are short-lived (ADR-0015).
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(10).max(240).default(60),
  // Secret for deterministic, retry-stable verification tokens (ADR-0008).
  EMAIL_TOKEN_SECRET: z.string().min(32).max(512),
  /**
   * Public event site address with a {handle} placeholder, e.g. https://{handle}.eventhub.example
   * (ADR-0021). Used for registration cancel links (ADR-0023); without it emails say to contact
   * the organizer instead.
   */
  PUBLIC_SITE_URL: publicSiteUrlField,
  ...objectStoreFields,
});

export interface WorkerConfig {
  environment: DeployEnvironment;
  logLevel: (typeof LOG_LEVELS)[number];
  database: { workerUrl: string };
  eventPublisher: (typeof EVENT_PUBLISHER_ADAPTERS)[number];
  /** How often the timed jobs look for work (ADR-0038, ADR-0062, ADR-0063). */
  sweepIntervalMs: number;
  outbox: {
    pollIntervalMs: number;
    batchSize: number;
    maxAttempts: number;
    healthIntervalMs: number;
    lagWarnSeconds: number;
  };
  email: {
    sender: (typeof EMAIL_SENDER_ADAPTERS)[number];
    localDir: string | undefined;
    /** Present only when sender is `resend`. The API key is a secret: never log this object. */
    resend: { apiKey: string; from: string; baseUrl: string; timeoutMs: number } | undefined;
  };
  appBaseUrl: string;
  /** {handle} template of public sites, or null. */
  publicSiteUrl: string | null;
  emailVerificationTtlSeconds: number;
  passwordResetTtlSeconds: number;
  /** Secret: never log. */
  emailTokenSecret: string;
  /** Where deleted images are removed from (ADR-0042); null when OBJECT_STORE is not set. */
  objectStore: ObjectStoreConfig | null;
}

export function loadWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  const c = parse(workerSchema, env);
  assertDatabaseTls(c.EVENTHUB_ENV, { DATABASE_WORKER_URL: c.DATABASE_WORKER_URL });
  if (c.EMAIL_SENDER === 'local_file' && !c.EMAIL_LOCAL_DIR) {
    throw new ConfigError(['EMAIL_LOCAL_DIR'], 'required when EMAIL_SENDER=local_file');
  }
  if (c.EMAIL_SENDER === 'resend') {
    const missing = [
      ...(c.RESEND_API_KEY ? [] : ['RESEND_API_KEY']),
      ...(c.EMAIL_FROM ? [] : ['EMAIL_FROM']),
    ];
    if (missing.length > 0) throw new ConfigError(missing, 'required when EMAIL_SENDER=resend');
  }
  if (isRemoteEnvironment(c.EVENTHUB_ENV)) {
    // Local fakes must fail closed remotely. Each key is reported on its own so the remaining
    // blocker is explicit.
    const refused = [
      ...(LOCAL_EMAIL_SENDERS.has(c.EMAIL_SENDER) ? ['EMAIL_SENDER'] : []),
      ...(c.EMAIL_SENDER === 'resend' && !c.RESEND_BASE_URL.startsWith('https://')
        ? ['RESEND_BASE_URL']
        : []),
      ...(c.APP_BASE_URL.startsWith('https://') ? [] : ['APP_BASE_URL']),
      ...(c.PUBLIC_SITE_URL && !c.PUBLIC_SITE_URL.startsWith('https://')
        ? ['PUBLIC_SITE_URL']
        : []),
    ];
    if (refused.length > 0) {
      throw new ConfigError(
        refused,
        `refused in ${c.EVENTHUB_ENV}: local-only email adapters and non-HTTPS URLs`,
      );
    }
  }
  return {
    environment: c.EVENTHUB_ENV,
    logLevel: c.LOG_LEVEL,
    database: { workerUrl: c.DATABASE_WORKER_URL },
    eventPublisher: c.EVENT_PUBLISHER,
    sweepIntervalMs: c.SWEEP_INTERVAL_MS,
    outbox: {
      pollIntervalMs: c.OUTBOX_POLL_INTERVAL_MS,
      batchSize: c.OUTBOX_BATCH_SIZE,
      maxAttempts: c.OUTBOX_MAX_ATTEMPTS,
      healthIntervalMs: c.OUTBOX_HEALTH_INTERVAL_MS,
      lagWarnSeconds: c.OUTBOX_LAG_WARN_SECONDS,
    },
    email: {
      sender: c.EMAIL_SENDER,
      localDir: c.EMAIL_LOCAL_DIR,
      resend:
        c.EMAIL_SENDER === 'resend'
          ? {
              apiKey: c.RESEND_API_KEY!,
              from: c.EMAIL_FROM!,
              baseUrl: c.RESEND_BASE_URL.replace(/\/+$/, ''),
              timeoutMs: c.RESEND_TIMEOUT_MS,
            }
          : undefined,
    },
    appBaseUrl: c.APP_BASE_URL.replace(/\/+$/, ''),
    publicSiteUrl: c.PUBLIC_SITE_URL ?? null,
    emailVerificationTtlSeconds: c.EMAIL_VERIFICATION_TTL_HOURS * 3600,
    passwordResetTtlSeconds: c.PASSWORD_RESET_TTL_MINUTES * 60,
    emailTokenSecret: c.EMAIL_TOKEN_SECRET,
    objectStore: objectStoreConfig(c.EVENTHUB_ENV, c),
  };
}

const migratorSchema = baseSchema.extend({ DATABASE_MIGRATOR_URL: postgresUrl });

export interface MigratorConfig {
  environment: DeployEnvironment;
  database: { migratorUrl: string };
}

export function loadMigratorConfig(
  env: Readonly<Record<string, string | undefined>>,
): MigratorConfig {
  const c = parse(migratorSchema, env);
  assertDatabaseTls(c.EVENTHUB_ENV, { DATABASE_MIGRATOR_URL: c.DATABASE_MIGRATOR_URL });
  return { environment: c.EVENTHUB_ENV, database: { migratorUrl: c.DATABASE_MIGRATOR_URL } };
}
