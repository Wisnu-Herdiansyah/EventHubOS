import { describe, expect, it } from 'vitest';
import { breaches, percentile, runLoad, summarize, type ScenarioResult } from './load.ts';

describe('load generator (ADR-0079)', () => {
  it('takes nearest-rank percentiles', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 0.5)).toBe(50);
    expect(percentile(sorted, 0.95)).toBe(95);
    expect(percentile(sorted, 0.99)).toBe(99);
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([], 0.95)).toBe(0);
  });

  it('counts errors and statuses', () => {
    const r = summarize(
      { name: 's', budgetP95Ms: 100, ratePerSecond: 2 },
      [
        { ms: 10, status: 202 },
        { ms: 20, status: 429 },
        { ms: 30, status: 'network' },
        { ms: 40, status: 202 },
      ],
      (s) => s === 202,
      2,
    );
    expect(r).toMatchObject({
      requests: 4,
      errors: 2,
      dropped: 0,
      achievedRate: 2,
      targetRate: 2,
    });
    expect(r.statuses).toEqual({ '202': 2, '429': 1, network: 1 });
  });

  const base: ScenarioResult = {
    name: 's',
    requests: 100,
    errors: 0,
    dropped: 0,
    targetRate: 10,
    achievedRate: 10,
    p50Ms: 50,
    p95Ms: 300,
    p99Ms: 400,
    maxMs: 500,
    budgetP95Ms: 300,
    statuses: { '200': 100 },
  };

  it('passes a run within budget, the 95th percentile exactly at it included', () => {
    expect(breaches([base])).toEqual([]);
  });

  it('flags errors, a slow 95th percentile, a short rate and an empty run', () => {
    expect(breaches([{ ...base, errors: 1 }])[0]!.reason).toBe('1 failed requests');
    expect(breaches([{ ...base, dropped: 2 }])[0]!.reason).toBe(
      '2 arrivals were not sent (too many requests still open)',
    );
    expect(breaches([{ ...base, p95Ms: 300.1 }])[0]!.reason).toBe('p95 300.1 ms over 300 ms');
    expect(breaches([{ ...base, achievedRate: 8.9 }])[0]!.reason).toBe(
      'only 8.9/s of 10/s were sent',
    );
    expect(breaches([{ ...base, achievedRate: 9 }])).toEqual([]);
    expect(breaches([{ ...base, requests: 0, achievedRate: 0 }]).map((b) => b.reason)).toEqual([
      'no requests were made',
    ]);
  });

  it('starts requests at the asked rate without waiting for answers', async () => {
    let started = 0;
    const [r] = await runLoad(
      [
        {
          name: 'slow',
          ratePerSecond: 50,
          budgetP95Ms: 1000,
          okStatuses: [200],
          send: async () => {
            started++;
            await new Promise((res) => setTimeout(res, 200));
            return new Response('ok', { status: 200 });
          },
        },
      ],
      1,
    );
    // 50 started in one second although each took 200 ms: the open model.
    expect(started).toBeGreaterThanOrEqual(48);
    expect(r!.errors).toBe(0);
    expect(r!.p50Ms).toBeGreaterThanOrEqual(190);
  });

  it('counts a request that cannot answer in time as a failure', async () => {
    const [r] = await runLoad(
      [
        {
          name: 'hung',
          ratePerSecond: 5,
          budgetP95Ms: 1000,
          okStatuses: [200],
          send: () => new Promise<Response>(() => undefined),
        },
      ],
      1,
      { timeoutMs: 100 },
    );
    expect(r!.requests).toBe(5);
    expect(r!.errors).toBe(5);
    expect(r!.statuses).toEqual({ network: 5 });
  });

  it('reports arrivals past the open-request limit as dropped, not as sent', async () => {
    let sent = 0;
    const [r] = await runLoad(
      [
        {
          name: 'stuck',
          ratePerSecond: 10,
          budgetP95Ms: 5000,
          okStatuses: [200],
          send: () => {
            sent++;
            return new Promise<Response>(() => undefined);
          },
        },
      ],
      1,
      { maxInFlight: 3, timeoutMs: 1500 },
    );
    // Three open requests fill the limit; the other seven arrivals are never sent.
    expect(sent).toBe(3);
    expect(r).toMatchObject({ requests: 3, errors: 3, dropped: 7, achievedRate: 3 });
    expect(breaches([r!]).map((b) => b.reason)).toEqual([
      '3 failed requests',
      '7 arrivals were not sent (too many requests still open)',
      'only 3/s of 10/s were sent',
    ]);
  });

  it('keeps a timed-out send counted against the limit until it really finishes', async () => {
    let active = 0;
    let most = 0;
    let sent = 0;
    const [r] = await runLoad(
      [
        {
          name: 'slow to stop',
          ratePerSecond: 20,
          budgetP95Ms: 5000,
          okStatuses: [200],
          // Ignores its abort signal and answers long after the timeout.
          send: async () => {
            sent++;
            active++;
            most = Math.max(most, active);
            await new Promise((res) => setTimeout(res, 400));
            active--;
            return new Response('late', { status: 200 });
          },
        },
      ],
      1,
      { maxInFlight: 2, timeoutMs: 50 },
    );
    expect(most).toBe(2);
    expect(r!.requests).toBe(sent);
    expect(r!.errors).toBe(sent);
    expect(r!.dropped).toBe(20 - sent);
    expect(r!.dropped).toBeGreaterThan(0);
  });

  it('aborts a request that runs out of time', async () => {
    const signals: AbortSignal[] = [];
    await runLoad(
      [
        {
          name: 'hung',
          ratePerSecond: 2,
          budgetP95Ms: 5000,
          okStatuses: [200],
          send: (_i, signal) => {
            signals.push(signal);
            return new Promise<Response>((_res, rej) => {
              signal.addEventListener('abort', () => rej(new Error('aborted')));
            });
          },
        },
      ],
      1,
      { timeoutMs: 50 },
    );
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});
