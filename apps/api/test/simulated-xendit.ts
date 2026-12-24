import { randomBytes, randomUUID } from 'node:crypto';

export interface Call {
  method: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown> | null;
  redirect: string | undefined;
}
export type Row = Record<string, unknown>;

/**
 * Xendit as its documentation describes it (read 2026-12-23), for the calls the adapter makes.
 * A simulation: it shows the adapter follows the documentation, not that Xendit does.
 */
export class SimulatedXendit {
  static readonly TOKEN = 'placeholder-webhook-token';
  calls: Call[] = [];
  sessions = new Map<string, Row>();
  refunds: Row[] = [];
  /** Answers instead of the simulation, once, for the first call this returns something for. */
  override: ((call: Call) => Response | Error | undefined) | null = null;

  readonly fetch = ((input: string, init: RequestInit) => {
    const url = new URL(input);
    const call: Call = {
      method: init.method!,
      path: url.pathname,
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as Row) : null,
      redirect: init.redirect,
    };
    this.calls.push(call);
    const forced = this.override?.(call);
    if (forced) {
      this.override = null;
      return forced instanceof Error ? Promise.reject(forced) : Promise.resolve(forced);
    }
    return Promise.resolve(this.answer(call, url));
  }) as unknown as typeof fetch;

  json = (status: number, body: unknown) => Response.json(body, { status });
  error = (status: number, code: string) =>
    this.json(status, { error_code: code, message: `private detail for ${code}` });

  answer(call: Call, url: URL): Response {
    const { method, path, body } = call;
    const seller = call.headers.get('for-user-id');
    if (method === 'POST' && path === '/v3/accounts') {
      return this.json(200, { id: randomBytes(12).toString('hex'), status: 'LIVE' });
    }
    if (method === 'POST' && path === '/split_rules') {
      return this.json(200, { id: `splitru_${randomUUID()}` });
    }
    if (method === 'POST' && path === '/sessions') {
      const id = `ps-${randomBytes(12).toString('hex')}`;
      const s = {
        ...body,
        payment_session_id: id,
        payment_link_url: `https://xen.to/${id.slice(-8)}`,
        status: 'ACTIVE',
        business_id: seller,
        payment_id: null,
      };
      this.sessions.set(id, s);
      return this.json(201, s);
    }
    if (method === 'GET' && path.startsWith('/sessions/')) {
      const s = this.sessions.get(path.slice('/sessions/'.length));
      return s && s.business_id === seller ? this.json(200, s) : this.error(404, 'DATA_NOT_FOUND');
    }
    if (path === '/v3/refunds' && call.headers.get('api-version') !== '2024-11-11') {
      return this.error(400, 'API_VALIDATION_ERROR');
    }
    if (method === 'GET' && path === '/v3/refunds') {
      return this.json(
        200,
        this.refunds.filter((r) => r.payment_id === url.searchParams.get('payment_id')),
      );
    }
    if (method === 'POST' && path === '/v3/refunds') {
      const r = { ...body, refund_id: `rfd-${randomUUID()}`, status: 'PENDING', currency: 'IDR' };
      this.refunds.push(r);
      return this.json(200, r);
    }
    return this.error(404, 'DATA_NOT_FOUND');
  }

  session(reference: string): Row {
    return [...this.sessions.values()].find((s) => s.reference_id === reference)!;
  }

  delivery(event: string, data: Row, sentAt: Date) {
    return {
      body: JSON.stringify({ event, created: sentAt.toISOString(), data }),
      headers: { 'x-callback-token': SimulatedXendit.TOKEN },
    };
  }

  /** The split of a paid session's fee, as documented for `split.payment`. */
  splitFor(reference: string, status: 'COMPLETED' | 'FAILED', sentAt: Date) {
    const s = this.session(reference);
    const rule = this.calls.find((c) => c.path === '/split_rules')!.body as {
      routes: { flat_amount: number; reference_id: string; destination_account_id: string }[];
    };
    const route = rule.routes[0]!;
    return this.delivery(
      'split.payment',
      {
        id: randomBytes(12).toString('hex'),
        split_rule_id: `splitru_${randomUUID()}`,
        reference_id: route.reference_id,
        payment_id: s.payment_id,
        // Not documented for a session: it may be Xendit's own.
        payment_reference_id: `xendit-${randomUUID()}`,
        source_account_id: s.business_id,
        destination_account_id: route.destination_account_id,
        status,
        amount: route.flat_amount,
        currency: 'IDR',
        ...(status === 'FAILED' ? { failure_code: 'INSUFFICIENT_BALANCE' } : {}),
      },
      sentAt,
    );
  }

  webhookFor(reference: string, outcome: string, sentAt: Date) {
    const s = this.session(reference);
    if (outcome === 'other') return this.delivery('payment.failure', s, sentAt);
    s.status = outcome === 'paid' ? 'COMPLETED' : 'EXPIRED';
    if (outcome === 'paid') s.payment_id = `py-${randomUUID()}`;
    return this.delivery(
      outcome === 'paid' ? 'payment_session.completed' : 'payment_session.expired',
      { ...s, updated: sentAt.toISOString() },
      sentAt,
    );
  }
}
