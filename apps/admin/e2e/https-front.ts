/**
 * An HTTPS front for the admin app, for WebKit's test runs only (ADR-0079).
 *
 * The session cookie is `__Host-` and Secure (lib/session.ts). Chromium and Firefox treat
 * http://localhost as a secure origin and keep it; WebKit does not, so on plain HTTP nobody stays
 * signed in there. Rather than weaken the cookie for tests, WebKit reaches the admin app through
 * this front, as browsers reach it in production: over HTTPS.
 *
 * The certificate is self-signed, made for this run only with `openssl`, and deleted with its
 * directory when the run ends. Requests pass through unchanged, Host and X-Forwarded-For
 * included, so the app sees the origin the browser used.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer, type Server } from 'node:https';
import { join } from 'node:path';

function openssl(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`openssl failed: ${err.trim()}`)),
    );
  });
}

/** A one-day self-signed certificate for `localhost`, written into `dir`. */
export async function localhostCertificate(dir: string): Promise<{ key: Buffer; cert: Buffer }> {
  const keyPath = join(dir, 'localhost-key.pem');
  const certPath = join(dir, 'localhost-cert.pem');
  await openssl([
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost',
    '-keyout',
    keyPath,
    '-out',
    certPath,
  ]);
  return { key: await readFile(keyPath), cert: await readFile(certPath) };
}

/** Listens on `port` (localhost) over HTTPS and forwards everything to `targetPort` over HTTP. */
export function startHttpsFront(
  tls: { key: Buffer; cert: Buffer },
  port: number,
  targetPort: number,
): Promise<Server> {
  const server = createServer(tls, (req, res) => {
    const upstream = httpRequest(
      {
        host: 'localhost',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, 'x-forwarded-proto': 'https' },
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.rawHeaders);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, 'localhost', () => resolve(server));
  });
}
