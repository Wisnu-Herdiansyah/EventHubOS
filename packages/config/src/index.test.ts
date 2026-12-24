import { describe, expect, it } from 'vitest';
import { ConfigError, loadApiConfig, loadMigratorConfig, loadWorkerConfig } from './index.ts';

// Leak-detection sentinel, not a credential.
const SECRET = 'S3cr3t-should-never-appear'; // pragma: allowlist secret
const localUrl = `postgres://eventhub_app:${SECRET}@localhost:5432/eventhub`;
const MFA_KEY = Buffer.alloc(32, 3).toString('base64');

function captureError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error('expected ConfigError');
}

describe('loadApiConfig: MFA key (ADR-0022)', () => {
  const key = Buffer.alloc(32, 9).toString('base64');
  it('is optional locally and decoded when present', () => {
    expect(loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl }).mfa).toEqual({
      encryptionKey: null,
    });
    const c = loadApiConfig({
      EVENTHUB_ENV: 'local',
      DATABASE_APP_URL: localUrl,
      MFA_ENCRYPTION_KEY: key,
    });
    expect(c.mfa.encryptionKey).toEqual(Buffer.alloc(32, 9));
  });

  it('must be 32 bytes, and never echoes the value', () => {
    const bad = Buffer.from(SECRET).toString('base64');
    const e = captureError(() =>
      loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl, MFA_ENCRYPTION_KEY: bad }),
    );
    expect(e.keys).toEqual(['MFA_ENCRYPTION_KEY']);
    expect(e.message).not.toContain(bad);
  });

  it('is required in staging and production', () => {
    const remoteUrl = `postgres://eventhub_app:${SECRET}@db.internal:5432/eventhub?sslmode=verify-full`;
    for (const env of ['staging', 'production']) {
      const e = captureError(() =>
        loadApiConfig({ EVENTHUB_ENV: env, DATABASE_APP_URL: remoteUrl, TRUST_PROXY: '10.0.0.1' }),
      );
      expect(e.keys).toEqual(['MFA_ENCRYPTION_KEY']);
    }
  });
});

describe('loadApiConfig', () => {
  it('parses a valid local configuration with defaults', () => {
    const c = loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl });
    expect(c.environment).toBe('local');
    expect(c.http).toEqual({ host: '127.0.0.1', port: 3000, trustProxy: false });
    expect(c.logLevel).toBe('info');
    expect(c.invitations).toEqual({ ttlSeconds: 7 * 24 * 3600 });
    expect(c.auth).toEqual({
      sessionTtlSeconds: 43_200,
      sessionIdleSeconds: 3_600,
      loginMaxFailures: 5,
      loginLockSeconds: 900,
    });
  });

  it('bounds the idle session timeout (15 minutes to 24 hours)', () => {
    const base = { EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl };
    expect(loadApiConfig({ ...base, SESSION_IDLE_MINUTES: '30' }).auth.sessionIdleSeconds).toBe(
      1_800,
    );
    for (const bad of ['10', '1441', 'forever']) {
      expect(
        captureError(() => loadApiConfig({ ...base, SESSION_IDLE_MINUTES: bad })).keys,
      ).toEqual(['SESSION_IDLE_MINUTES']);
    }
  });

  it('trusts only listed proxies remotely', () => {
    const tls = `${localUrl}?sslmode=verify-full`;
    expect(
      loadApiConfig({
        EVENTHUB_ENV: 'production',
        DATABASE_APP_URL: tls,
        TRUST_PROXY: '10.0.0.0/8, 192.168.1.5',
        MFA_ENCRYPTION_KEY: MFA_KEY,
      }).http.trustProxy,
    ).toEqual(['10.0.0.0/8', '192.168.1.5']);
    expect(
      captureError(() =>
        loadApiConfig({ EVENTHUB_ENV: 'production', DATABASE_APP_URL: tls, TRUST_PROXY: 'true' }),
      ).keys,
    ).toEqual(['TRUST_PROXY']);
    expect(
      loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl, TRUST_PROXY: 'true' }).http
        .trustProxy,
    ).toBe(true);
    expect(
      captureError(() =>
        loadApiConfig({
          EVENTHUB_ENV: 'local',
          DATABASE_APP_URL: localUrl,
          TRUST_PROXY: 'evil.example',
        }),
      ).keys,
    ).toEqual(['TRUST_PROXY']);
  });

  it('refuses a bare hop count for TRUST_PROXY: the server could not check the caller', () => {
    for (const hops of ['1', '2']) {
      expect(
        captureError(() =>
          loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl, TRUST_PROXY: hops }),
        ).keys,
      ).toEqual(['TRUST_PROXY']);
    }
  });

  it('takes an optional visitor address key of at least 32 characters (ADR-0058)', () => {
    const base = { EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl };
    const key = `marker-${'k'.repeat(25)}`;
    expect(loadApiConfig(base).visitorAddressKey).toBeNull();
    expect(loadApiConfig({ ...base, VISITOR_ADDRESS_KEY: key }).visitorAddressKey).toBe(key);
    const short = `marker-${'k'.repeat(24)}`;
    const error = captureError(() => loadApiConfig({ ...base, VISITOR_ADDRESS_KEY: short }));
    expect(error.keys).toEqual(['VISITOR_ADDRESS_KEY']);
    expect(error.message).not.toContain(short);
  });

  it('runs the worker’s timed jobs once a minute unless told otherwise', () => {
    const base = {
      EVENTHUB_ENV: 'local',
      DATABASE_WORKER_URL: localUrl,
      EVENT_PUBLISHER: 'postgres_outbox',
      EMAIL_SENDER: 'in_memory',
      APP_BASE_URL: 'http://localhost:3001',
      EMAIL_TOKEN_SECRET: 'x'.repeat(40),
    };
    expect(loadWorkerConfig(base).sweepIntervalMs).toBe(60_000);
    expect(loadWorkerConfig({ ...base, SWEEP_INTERVAL_MS: '1000' }).sweepIntervalMs).toBe(1000);
    for (const bad of ['999', '0', 'soon', '3600001']) {
      expect(
        captureError(() => loadWorkerConfig({ ...base, SWEEP_INTERVAL_MS: bad })).keys,
        bad,
      ).toEqual(['SWEEP_INTERVAL_MS']);
    }
  });

  it('bounds authentication settings', () => {
    const e = captureError(() =>
      loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl, LOGIN_MAX_FAILURES: '1' }),
    );
    expect(e.keys).toEqual(['LOGIN_MAX_FAILURES']);
  });

  it('fails closed when a critical value is missing', () => {
    const e = captureError(() => loadApiConfig({ EVENTHUB_ENV: 'local' }));
    expect(e.keys).toEqual(['DATABASE_APP_URL']);
  });

  it('rejects an unknown environment', () => {
    const e = captureError(() =>
      loadApiConfig({ EVENTHUB_ENV: 'prod', DATABASE_APP_URL: localUrl }),
    );
    expect(e.keys).toContain('EVENTHUB_ENV');
  });

  it('never echoes configuration values in errors', () => {
    const e = captureError(() =>
      loadApiConfig({ EVENTHUB_ENV: 'production', DATABASE_APP_URL: localUrl }),
    );
    expect(e.message).not.toContain(SECRET);
    expect(e.keys).toEqual(['DATABASE_APP_URL']);
  });

  it('requires database TLS in staging and production', () => {
    expect(() => loadApiConfig({ EVENTHUB_ENV: 'staging', DATABASE_APP_URL: localUrl })).toThrow(
      ConfigError,
    );
    const ok = loadApiConfig({
      EVENTHUB_ENV: 'production',
      DATABASE_APP_URL: `${localUrl}?sslmode=verify-full`,
      MFA_ENCRYPTION_KEY: MFA_KEY,
    });
    expect(ok.environment).toBe('production');
  });

  it('rejects non-postgres URLs', () => {
    const e = captureError(() =>
      loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: 'mysql://x@y/z' }),
    );
    expect(e.keys).toEqual(['DATABASE_APP_URL']);
  });
});

describe('loadWorkerConfig', () => {
  const base = {
    DATABASE_WORKER_URL: localUrl,
    EVENT_PUBLISHER: 'postgres_outbox',
    EMAIL_SENDER: 'in_memory',
    APP_BASE_URL: 'http://localhost:3001/',
    EMAIL_TOKEN_SECRET: 'x'.repeat(32),
  };

  it('accepts local adapters locally and normalises the base URL', () => {
    const c = loadWorkerConfig({ ...base, EVENTHUB_ENV: 'ci' });
    expect(c.eventPublisher).toBe('postgres_outbox');
    expect(c.outbox).toEqual({
      pollIntervalMs: 1000,
      batchSize: 50,
      maxAttempts: 12,
      healthIntervalMs: 60_000,
      lagWarnSeconds: 300,
    });
    expect(c.appBaseUrl).toBe('http://localhost:3001');
    expect(c.emailVerificationTtlSeconds).toBe(86_400);
    expect(c.passwordResetTtlSeconds).toBe(3_600);
  });

  it('takes an optional public site template, HTTPS outside local and CI (ADR-0023)', () => {
    expect(loadWorkerConfig({ ...base, EVENTHUB_ENV: 'local' }).publicSiteUrl).toBeNull();
    expect(
      loadWorkerConfig({
        ...base,
        EVENTHUB_ENV: 'local',
        PUBLIC_SITE_URL: 'http://{handle}.localhost:3002',
      }).publicSiteUrl,
    ).toBe('http://{handle}.localhost:3002');
    expect(
      captureError(() =>
        loadWorkerConfig({
          ...base,
          EVENTHUB_ENV: 'local',
          PUBLIC_SITE_URL: 'https://evil.example',
        }),
      ).keys,
    ).toEqual(['PUBLIC_SITE_URL']);
    const e = captureError(() =>
      loadWorkerConfig({
        ...base,
        EVENTHUB_ENV: 'production',
        DATABASE_WORKER_URL: `${localUrl}?sslmode=verify-full`,
        PUBLIC_SITE_URL: 'http://{handle}.eventhub.example',
      }),
    );
    expect(e.keys).toContain('PUBLIC_SITE_URL');
  });

  it('requires a token secret of at least 32 characters', () => {
    const e = captureError(
      () => loadWorkerConfig({ ...base, EVENTHUB_ENV: 'local', EMAIL_TOKEN_SECRET: 'short' }), // pragma: allowlist secret
    );
    expect(e.keys).toEqual(['EMAIL_TOKEN_SECRET']);
    expect(e.message).not.toContain('short');
  });

  it('refuses local-only adapters in staging and production', () => {
    for (const env of ['staging', 'production']) {
      const e = captureError(() =>
        loadWorkerConfig({
          ...base,
          EVENTHUB_ENV: env,
          DATABASE_WORKER_URL: `${localUrl}?sslmode=verify-full`,
        }),
      );
      expect(e.keys).toEqual(['EMAIL_SENDER', 'APP_BASE_URL']);
    }
  });

  describe('resend', () => {
    // Deliberately low-entropy fixture so secret scanners never mistake it for a real key.
    const API_KEY = `re_${'x'.repeat(24)}`;
    const resend = {
      ...base,
      EVENTHUB_ENV: 'local',
      EMAIL_SENDER: 'resend',
      RESEND_API_KEY: API_KEY,
      EMAIL_FROM: 'EventHub OS <no-reply@mail.example.test>',
    };

    it('loads Resend settings with safe defaults', () => {
      expect(loadWorkerConfig(resend).email).toEqual({
        sender: 'resend',
        localDir: undefined,
        resend: {
          apiKey: API_KEY,
          from: 'EventHub OS <no-reply@mail.example.test>',
          baseUrl: 'https://api.resend.com',
          timeoutMs: 10_000,
        },
      });
    });

    it('requires an API key and a sender address', () => {
      const e = captureError(() =>
        loadWorkerConfig({ ...resend, RESEND_API_KEY: undefined, EMAIL_FROM: undefined }),
      );
      expect(e.keys).toEqual(['RESEND_API_KEY', 'EMAIL_FROM']);
    });

    it('rejects a malformed sender address', () => {
      const e = captureError(() => loadWorkerConfig({ ...resend, EMAIL_FROM: 'not an address' }));
      expect(e.keys).toEqual(['EMAIL_FROM']);
    });

    it('a complete production worker configuration loads (ADR-0009)', () => {
      const c = loadWorkerConfig({
        ...resend,
        EVENTHUB_ENV: 'production',
        DATABASE_WORKER_URL: `${localUrl}?sslmode=verify-full`,
        APP_BASE_URL: 'https://app.eventhub.example',
      });
      expect(c.environment).toBe('production');
      expect(c.eventPublisher).toBe('postgres_outbox');
      expect(c.email.sender).toBe('resend');
    });

    it('still refuses local email adapters in production', () => {
      const e = captureError(() =>
        loadWorkerConfig({
          ...resend,
          EMAIL_SENDER: 'in_memory',
          EVENTHUB_ENV: 'production',
          DATABASE_WORKER_URL: `${localUrl}?sslmode=verify-full`,
          APP_BASE_URL: 'https://app.eventhub.example',
        }),
      );
      expect(e.keys).toEqual(['EMAIL_SENDER']);
    });

    it('requires HTTPS for the Resend endpoint remotely', () => {
      const e = captureError(() =>
        loadWorkerConfig({
          ...resend,
          EVENTHUB_ENV: 'staging',
          DATABASE_WORKER_URL: `${localUrl}?sslmode=verify-full`,
          APP_BASE_URL: 'https://app.eventhub.example',
          RESEND_BASE_URL: 'http://insecure.example',
        }),
      );
      expect(e.keys).toContain('RESEND_BASE_URL');
    });
  });

  it('requires a directory for the local file email sender', () => {
    const e = captureError(() =>
      loadWorkerConfig({ ...base, EVENTHUB_ENV: 'local', EMAIL_SENDER: 'local_file' }),
    );
    expect(e.keys).toEqual(['EMAIL_LOCAL_DIR']);
  });

  it('requires an http(s) application base URL', () => {
    const e = captureError(() =>
      loadWorkerConfig({ ...base, EVENTHUB_ENV: 'local', APP_BASE_URL: 'javascript:alert(1)' }),
    );
    expect(e.keys).toEqual(['APP_BASE_URL']);
  });
});

describe('loadMigratorConfig', () => {
  it('requires the migrator URL', () => {
    expect(() => loadMigratorConfig({ EVENTHUB_ENV: 'local' })).toThrow(ConfigError);
  });

  describe('passkey origin (ADR-0033)', () => {
    const base = {
      EVENTHUB_ENV: 'local',
      DATABASE_APP_URL: 'postgres://app@localhost:5432/eventhub', // pragma: allowlist secret
    };
    it('is optional, and gives the origin and the host name as relying party ID', () => {
      expect(loadApiConfig(base).passkeys).toBeNull();
      expect(loadApiConfig({ ...base, PASSKEY_ORIGIN: 'http://localhost:3001' }).passkeys).toEqual({
        origin: 'http://localhost:3001',
        rpId: 'localhost',
      });
    });
    it('accepts an origin only', () => {
      expect(() =>
        loadApiConfig({ ...base, PASSKEY_ORIGIN: 'https://admin.example/path' }),
      ).toThrow(ConfigError);
    });
  });
});

describe('object storage (ADR-0042)', () => {
  const api = { EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl };
  const worker = {
    EVENTHUB_ENV: 'ci',
    DATABASE_WORKER_URL: localUrl,
    EVENT_PUBLISHER: 'postgres_outbox',
    EMAIL_SENDER: 'in_memory',
    APP_BASE_URL: 'http://localhost:3001',
    EMAIL_TOKEN_SECRET: 'x'.repeat(32),
  };

  it('is optional: unset means uploads are unavailable', () => {
    expect(loadApiConfig(api).objectStore).toBeNull();
    expect(loadWorkerConfig(worker).objectStore).toBeNull();
  });

  it('accepts the local adapters locally and in CI', () => {
    expect(loadApiConfig({ ...api, OBJECT_STORE: 'in_memory' }).objectStore).toEqual({
      adapter: 'in_memory',
      directory: undefined,
      bucket: undefined,
      supabase: undefined,
    });
    expect(
      loadWorkerConfig({ ...worker, OBJECT_STORE: 'local_directory', OBJECT_STORE_DIR: '/tmp/o' })
        .objectStore,
    ).toEqual({
      adapter: 'local_directory',
      directory: '/tmp/o',
      bucket: undefined,
      supabase: undefined,
    });
  });

  it('needs a directory for local_directory', () => {
    expect(
      captureError(() => loadApiConfig({ ...api, OBJECT_STORE: 'local_directory' })).keys,
    ).toEqual(['OBJECT_STORE_DIR']);
  });

  it('rejects an unknown adapter', () => {
    expect(captureError(() => loadApiConfig({ ...api, OBJECT_STORE: 's3' })).keys).toEqual([
      'OBJECT_STORE',
    ]);
  });

  it('accepts Cloud Storage everywhere, with a valid bucket name (ADR-0051)', () => {
    const remote = {
      DATABASE_APP_URL: `${localUrl}?sslmode=verify-full`,
      MFA_ENCRYPTION_KEY: MFA_KEY,
      OBJECT_STORE: 'gcs',
      GCS_BUCKET: 'eventhub-images-prod',
    };
    for (const env of ['staging', 'production']) {
      expect(loadApiConfig({ EVENTHUB_ENV: env, ...remote }).objectStore, env).toEqual({
        adapter: 'gcs',
        directory: undefined,
        bucket: 'eventhub-images-prod',
        supabase: undefined,
      });
    }
    expect(
      loadApiConfig({ ...api, OBJECT_STORE: 'gcs', GCS_BUCKET: 'dev-images' }).objectStore,
    ).toMatchObject({ adapter: 'gcs', bucket: 'dev-images' });
    expect(captureError(() => loadApiConfig({ ...api, OBJECT_STORE: 'gcs' })).keys).toEqual([
      'GCS_BUCKET',
    ]);
    for (const bad of ['UPPER', 'has.dot', 'gs://bucket', 'a']) {
      expect(
        captureError(() => loadApiConfig({ ...api, OBJECT_STORE: 'gcs', GCS_BUCKET: bad })).keys,
        bad,
      ).toEqual(['GCS_BUCKET']);
    }
  });

  // Not a key: a long enough string for the length rule, deliberately not key-shaped.
  const PLACEHOLDER_KEY = 'x'.repeat(40);

  it('accepts Supabase Storage everywhere, with all three settings (ADR-0054)', () => {
    const supa = {
      OBJECT_STORE: 'supabase',
      SUPABASE_URL: 'https://abcdefghijkl.supabase.co',
      SUPABASE_STORAGE_BUCKET: 'eventhub-images',
      SUPABASE_SECRET_KEY: PLACEHOLDER_KEY,
    };
    for (const env of ['staging', 'production']) {
      expect(
        loadApiConfig({
          EVENTHUB_ENV: env,
          DATABASE_APP_URL: `${localUrl}?sslmode=verify-full`,
          MFA_ENCRYPTION_KEY: MFA_KEY,
          ...supa,
        }).objectStore,
        env,
      ).toEqual({
        adapter: 'supabase',
        directory: undefined,
        bucket: 'eventhub-images',
        supabase: {
          url: 'https://abcdefghijkl.supabase.co',
          secretKey: PLACEHOLDER_KEY,
        },
      });
    }
    expect(
      captureError(() => loadApiConfig({ ...api, OBJECT_STORE: 'supabase' })).keys.toSorted(),
    ).toEqual(['SUPABASE_SECRET_KEY', 'SUPABASE_STORAGE_BUCKET', 'SUPABASE_URL']);
    for (const [key, bad] of [
      ['SUPABASE_URL', 'http://abcdefghijkl.supabase.co'],
      ['SUPABASE_URL', 'https://abcdefghijkl.supabase.co/storage/v1'],
      ['SUPABASE_STORAGE_BUCKET', 'Images'],
      ['SUPABASE_SECRET_KEY', 'x'],
    ] as const) {
      const e = captureError(() => loadApiConfig({ ...api, ...supa, [key]: bad }));
      expect(e.keys, `${key}=${bad}`).toEqual([key]);
      // The rejected value is never echoed back.
      expect(e.message).not.toContain(bad);
    }
  });

  it('refuses the local adapters in staging and production', () => {
    for (const env of ['staging', 'production']) {
      const e = captureError(() =>
        loadApiConfig({
          EVENTHUB_ENV: env,
          DATABASE_APP_URL: `${localUrl}?sslmode=verify-full`,
          MFA_ENCRYPTION_KEY: MFA_KEY,
          OBJECT_STORE: 'local_directory',
          OBJECT_STORE_DIR: '/srv/objects',
        }),
      );
      expect(e.keys).toEqual(['OBJECT_STORE']);
    }
  });
});

describe('email webhook secret (ADR-0043)', () => {
  const api = { EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl };
  // Low-entropy fixture: shaped like a secret, never a real one.
  const fixture = `whsec_${'A'.repeat(32)}`; // pragma: allowlist secret

  it('is optional, and passed through when set', () => {
    expect(loadApiConfig(api).emailWebhookSecret).toBeNull();
    expect(loadApiConfig({ ...api, RESEND_WEBHOOK_SECRET: fixture }).emailWebhookSecret).toBe(
      fixture,
    );
  });

  it('rejects something that is not a webhook secret, without echoing it', () => {
    const e = captureError(() => loadApiConfig({ ...api, RESEND_WEBHOOK_SECRET: SECRET }));
    expect(e.keys).toEqual(['RESEND_WEBHOOK_SECRET']);
    expect(e.message).not.toContain(SECRET);
  });
});

describe('loadApiConfig: breached-password screening (ADR-0078)', () => {
  it('asks Pwned Passwords by default; local runs may use the test list or turn it off', () => {
    expect(
      loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl }).breachedPasswordCheck,
    ).toBe('pwned_passwords');
    for (const value of ['in_memory', 'off'] as const) {
      expect(
        loadApiConfig({
          EVENTHUB_ENV: 'ci',
          DATABASE_APP_URL: localUrl,
          BREACHED_PASSWORD_CHECK: value,
        }).breachedPasswordCheck,
      ).toBe(value);
    }
    const e = captureError(() =>
      loadApiConfig({
        EVENTHUB_ENV: 'local',
        DATABASE_APP_URL: localUrl,
        BREACHED_PASSWORD_CHECK: 'sometimes', // pragma: allowlist secret (a setting name, not a secret)
      }),
    );
    expect(e.keys).toEqual(['BREACHED_PASSWORD_CHECK']);
  });

  it('must be pwned_passwords in staging and production', () => {
    const remoteUrl = `postgres://eventhub_app:${SECRET}@db.internal:5432/eventhub?sslmode=verify-full`;
    const remote = {
      DATABASE_APP_URL: remoteUrl,
      TRUST_PROXY: '10.0.0.1',
      MFA_ENCRYPTION_KEY: MFA_KEY,
    };
    for (const env of ['staging', 'production']) {
      for (const value of ['in_memory', 'off']) {
        const e = captureError(() =>
          loadApiConfig({ ...remote, EVENTHUB_ENV: env, BREACHED_PASSWORD_CHECK: value }),
        );
        expect(e.keys, `${env} ${value}`).toEqual(['BREACHED_PASSWORD_CHECK']);
      }
      expect(loadApiConfig({ ...remote, EVENTHUB_ENV: env }).breachedPasswordCheck).toBe(
        'pwned_passwords',
      );
    }
  });
});

describe('loadApiConfig: rate-limit store (ADR-0076)', () => {
  const remoteUrl = `postgres://eventhub_app:${SECRET}@db.internal:5432/eventhub?sslmode=verify-full`;
  const remote = {
    DATABASE_APP_URL: remoteUrl,
    TRUST_PROXY: '10.0.0.1',
    MFA_ENCRYPTION_KEY: MFA_KEY,
  };
  const valkeyUrl = (scheme: string) => `${scheme}://:${'x'.repeat(40)}@10.0.0.5:6379`;

  it('counts per instance unless a Valkey store is chosen', () => {
    expect(
      loadApiConfig({ EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl }).rateLimitStore,
    ).toBeNull();
    expect(
      loadApiConfig({
        EVENTHUB_ENV: 'local',
        DATABASE_APP_URL: localUrl,
        RATE_LIMIT_STORE: 'valkey',
        VALKEY_URL: valkeyUrl('valkey'),
      }).rateLimitStore,
    ).toEqual({ kind: 'valkey', url: valkeyUrl('valkey'), caCert: null });
  });

  it('needs a valid address with valkey, and TLS in staging and production', () => {
    const missing = captureError(() =>
      loadApiConfig({
        EVENTHUB_ENV: 'local',
        DATABASE_APP_URL: localUrl,
        RATE_LIMIT_STORE: 'valkey',
      }),
    );
    expect(missing.keys).toEqual(['VALKEY_URL']);
    for (const bad of ['redis://host:6379', 'http://host', 'valkey://', 'host:6379']) {
      const e = captureError(() =>
        loadApiConfig({
          EVENTHUB_ENV: 'local',
          DATABASE_APP_URL: localUrl,
          RATE_LIMIT_STORE: 'valkey',
          VALKEY_URL: bad,
        }),
      );
      expect(e.keys, bad).toEqual(['VALKEY_URL']);
    }
    const other = captureError(() =>
      loadApiConfig({
        EVENTHUB_ENV: 'local',
        DATABASE_APP_URL: localUrl,
        RATE_LIMIT_STORE: 'redis',
      }),
    );
    expect(other.keys).toEqual(['RATE_LIMIT_STORE']);
    for (const env of ['staging', 'production']) {
      const plain = captureError(() =>
        loadApiConfig({
          ...remote,
          EVENTHUB_ENV: env,
          RATE_LIMIT_STORE: 'valkey',
          VALKEY_URL: valkeyUrl('valkey'),
        }),
      );
      expect(plain.keys, env).toEqual(['VALKEY_URL']);
      const tls = loadApiConfig({
        ...remote,
        EVENTHUB_ENV: env,
        RATE_LIMIT_STORE: 'valkey',
        VALKEY_URL: valkeyUrl('valkeys'),
        VALKEY_CA_CERT: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
      });
      expect(tls.rateLimitStore).toMatchObject({
        kind: 'valkey',
        caCert: expect.stringContaining('BEGIN'),
      });
    }
  });

  it('never puts the store address in an error message', () => {
    const e = captureError(() =>
      loadApiConfig({
        ...remote,
        EVENTHUB_ENV: 'production',
        RATE_LIMIT_STORE: 'valkey',
        VALKEY_URL: valkeyUrl('valkey'),
      }),
    );
    expect(e.message).not.toContain('x'.repeat(40));
    expect(e.message).not.toContain('10.0.0.5');
  });
});

describe('loadApiConfig: paid checkout (ADR-0081)', () => {
  const local = { EVENTHUB_ENV: 'local', DATABASE_APP_URL: localUrl };
  const remote = {
    DATABASE_APP_URL: `postgres://eventhub_app:${SECRET}@db.internal:5432/eventhub?sslmode=verify-full`,
    TRUST_PROXY: '10.0.0.1',
    MFA_ENCRYPTION_KEY: MFA_KEY,
  };
  const testKey = 'k'.repeat(40);

  it('is off with nothing set: no gateway, no fee, no number in code', () => {
    expect(loadApiConfig(local).payments).toEqual({
      gateway: null,
      platformFee: null,
      refundPlatformFee: null,
      publicSiteUrl: null,
    });
  });

  it('takes the fee only from configuration; the flat part needs the rate', () => {
    expect(
      loadApiConfig({ ...local, PLATFORM_FEE_BASIS_POINTS: '250' }).payments.platformFee,
    ).toEqual({ basisPoints: 250, flatRupiahPerTicket: 0 });
    expect(
      loadApiConfig({
        ...local,
        PLATFORM_FEE_BASIS_POINTS: '0',
        PLATFORM_FEE_FLAT_RUPIAH: '2500',
      }).payments.platformFee,
    ).toEqual({ basisPoints: 0, flatRupiahPerTicket: 2500 });
    expect(
      captureError(() => loadApiConfig({ ...local, PLATFORM_FEE_FLAT_RUPIAH: '2500' })).keys,
    ).toEqual(['PLATFORM_FEE_BASIS_POINTS']);
    for (const bad of ['-1', '10001', '2.5', 'ten']) {
      expect(
        captureError(() => loadApiConfig({ ...local, PLATFORM_FEE_BASIS_POINTS: bad })).keys,
        bad,
      ).toEqual(['PLATFORM_FEE_BASIS_POINTS']);
    }
  });

  it('takes the refund rule only from configuration (ADR-0083)', () => {
    for (const rule of ['return', 'keep']) {
      expect(
        loadApiConfig({ ...local, REFUND_PLATFORM_FEE: rule }).payments.refundPlatformFee,
      ).toBe(rule);
    }
    expect(
      captureError(() => loadApiConfig({ ...local, REFUND_PLATFORM_FEE: 'yes' })).keys,
    ).toEqual(['REFUND_PLATFORM_FEE']);
  });

  it('allows the in-memory gateway locally only, with its test key', () => {
    expect(
      loadApiConfig({ ...local, PAYMENT_GATEWAY: 'in_memory', PAYMENT_TEST_SIGNING_KEY: testKey })
        .payments.gateway,
    ).toEqual({ kind: 'in_memory', signingKey: testKey });
    expect(
      captureError(() => loadApiConfig({ ...local, PAYMENT_GATEWAY: 'in_memory' })).keys,
    ).toEqual(['PAYMENT_TEST_SIGNING_KEY']);
    expect(
      captureError(() =>
        loadApiConfig({
          ...local,
          PAYMENT_GATEWAY: 'in_memory',
          PAYMENT_TEST_SIGNING_KEY: 'short',
        }),
      ).keys,
    ).toEqual(['PAYMENT_TEST_SIGNING_KEY']);
    expect(captureError(() => loadApiConfig({ ...local, PAYMENT_GATEWAY: 'other' })).keys).toEqual([
      'PAYMENT_GATEWAY',
    ]);
    for (const env of ['staging', 'production']) {
      const e = captureError(() =>
        loadApiConfig({
          ...remote,
          EVENTHUB_ENV: env,
          PAYMENT_GATEWAY: 'in_memory',
          PAYMENT_TEST_SIGNING_KEY: testKey,
        }),
      );
      expect(e.keys, env).toEqual(['PAYMENT_GATEWAY']);
      expect(e.message).not.toContain(testKey);
    }
  });

  it('allows xendit locally only, in test mode, with all its settings (ADR-0090)', () => {
    const xendit = {
      PAYMENT_GATEWAY: 'xendit',
      XENDIT_SECRET_KEY: `xnd_development_${'placeholder'}`,
      XENDIT_WEBHOOK_TOKEN: 'placeholder-webhook-token',
      XENDIT_PLATFORM_ACCOUNT_ID: '0'.repeat(24),
    };
    expect(loadApiConfig({ ...local, ...xendit }).payments.gateway).toEqual({
      kind: 'xendit',
      secretKey: xendit.XENDIT_SECRET_KEY,
      webhookToken: xendit.XENDIT_WEBHOOK_TOKEN,
      platformAccountId: xendit.XENDIT_PLATFORM_ACCOUNT_ID,
    });
    expect(captureError(() => loadApiConfig({ ...local, PAYMENT_GATEWAY: 'xendit' })).keys).toEqual(
      ['XENDIT_SECRET_KEY', 'XENDIT_WEBHOOK_TOKEN', 'XENDIT_PLATFORM_ACCOUNT_ID'],
    );
    for (const key of ['xnd_production_placeholder', 'xnd_public_development_placeholder']) {
      const e = captureError(() => loadApiConfig({ ...local, ...xendit, XENDIT_SECRET_KEY: key }));
      expect(e.keys, key).toEqual(['XENDIT_SECRET_KEY']);
      expect(e.message).not.toContain(key);
    }
    expect(
      loadApiConfig({ ...local, ...xendit, REFUND_PLATFORM_FEE: 'keep' }).payments
        .refundPlatformFee,
    ).toBe('keep');
    expect(
      captureError(() => loadApiConfig({ ...local, ...xendit, REFUND_PLATFORM_FEE: 'return' }))
        .keys,
    ).toEqual(['REFUND_PLATFORM_FEE']);
    for (const env of ['staging', 'production']) {
      expect(
        captureError(() => loadApiConfig({ ...remote, ...xendit, EVENTHUB_ENV: env })).keys,
        env,
      ).toEqual(['PAYMENT_GATEWAY']);
    }
  });

  it('needs an https site address in staging and production', () => {
    const e = captureError(() =>
      loadApiConfig({
        ...remote,
        EVENTHUB_ENV: 'production',
        PUBLIC_SITE_URL: 'http://{handle}.events.example',
      }),
    );
    expect(e.keys).toEqual(['PUBLIC_SITE_URL']);
    expect(
      loadApiConfig({ ...local, PUBLIC_SITE_URL: 'http://{handle}.localhost:3002' }).payments
        .publicSiteUrl,
    ).toBe('http://{handle}.localhost:3002');
  });
});
