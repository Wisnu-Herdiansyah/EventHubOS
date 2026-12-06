/**
 * A small open-model load generator (ADR-0079): each scenario starts requests at a fixed rate,
 * whether or not earlier ones have answered, the way real visitors arrive. It records each
 * request's latency and status, and checks them against the scenario's budget.
 */

export interface Scenario {
  name: string;
  /** Requests started per second. */
  ratePerSecond: number;
  /** The 95th-percentile latency the scenario must stay under, in milliseconds. */
  budgetP95Ms: number;
  /** Statuses that count as success. */
  okStatuses: number[];
  /**
   * Sends request number `i`. `signal` aborts when the request runs out of time; pass it on to
   * `fetch` so a timed-out request really stops.
   */
  send: (i: number, signal: AbortSignal) => Promise<Response>;
}

export interface ScenarioResult {
  name: string;
  /** Requests actually sent. */
  requests: number;
  /** Sent requests that failed, timed out or answered with a status not in `okStatuses`. */
  errors: number;
  /**
   * Arrivals that were never sent because `maxInFlight` requests were already open. They are
   * not in `requests`, `achievedRate` or the latencies, and any of them fails the run.
   */
  dropped: number;
  /** Requests per second asked for, and actually sent. */
  targetRate: number;
  achievedRate: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  budgetP95Ms: number;
  /** Status counts, for the report. */
  statuses: Record<string, number>;
}

export interface Breach {
  scenario: string;
  reason: string;
}

/** The value below which `p` (0–1) of the sorted samples fall (nearest rank). */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(p * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export function summarize(
  scenario: Pick<Scenario, 'name' | 'budgetP95Ms' | 'ratePerSecond'>,
  samples: Array<{ ms: number; status: number | 'network' }>,
  ok: (status: number | 'network') => boolean,
  durationSeconds: number,
  dropped = 0,
): ScenarioResult {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const statuses: Record<string, number> = {};
  for (const s of samples) statuses[String(s.status)] = (statuses[String(s.status)] ?? 0) + 1;
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    name: scenario.name,
    requests: samples.length,
    errors: samples.filter((s) => !ok(s.status)).length,
    dropped,
    targetRate: scenario.ratePerSecond,
    achievedRate: round(samples.length / durationSeconds),
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    maxMs: round(sorted.at(-1) ?? 0),
    budgetP95Ms: scenario.budgetP95Ms,
    statuses,
  };
}

/**
 * Every way the results miss their budgets: any failed request, a 95th percentile over budget,
 * or less than 90% of the asked-for rate (the generator, not the server, was the limit).
 */
export function breaches(results: ScenarioResult[]): Breach[] {
  const out: Breach[] = [];
  for (const r of results) {
    if (r.requests === 0) out.push({ scenario: r.name, reason: 'no requests were made' });
    if (r.errors > 0) out.push({ scenario: r.name, reason: `${r.errors} failed requests` });
    if (r.dropped > 0) {
      out.push({
        scenario: r.name,
        reason: `${r.dropped} arrivals were not sent (too many requests still open)`,
      });
    }
    if (r.p95Ms > r.budgetP95Ms) {
      out.push({ scenario: r.name, reason: `p95 ${r.p95Ms} ms over ${r.budgetP95Ms} ms` });
    }
    if (r.requests > 0 && r.achievedRate < 0.9 * r.targetRate) {
      out.push({
        scenario: r.name,
        reason: `only ${r.achievedRate}/s of ${r.targetRate}/s were sent`,
      });
    }
  }
  return out;
}

/**
 * Runs every scenario at once for `durationSeconds`. Requests still open at the end are awaited
 * until they answer or time out (and counted). A request that times out is aborted, and it
 * still counts against `maxInFlight` (per scenario) until its send has really finished.
 * An arrival that would pass the limit is dropped rather than queued: it is counted in
 * `dropped`, not as a sent request, so the achieved rate stays honest and an overloaded server
 * still fails the run.
 */
export async function runLoad(
  scenarios: Scenario[],
  durationSeconds: number,
  options: { maxInFlight?: number; timeoutMs?: number } = {},
): Promise<ScenarioResult[]> {
  const maxInFlight = options.maxInFlight ?? 500;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const started = performance.now();
  const end = started + durationSeconds * 1000;

  const perScenario = scenarios.map(async (scenario) => {
    const samples: Array<{ ms: number; status: number | 'network' }> = [];
    // Sends still running, counted against `maxInFlight` until they really settle (a send that
    // ignores its abort signal keeps its place), and the samples still to be recorded.
    const inFlight = new Set<Promise<unknown>>();
    const recording: Array<Promise<void>> = [];
    let dropped = 0;
    const total = Math.floor(scenario.ratePerSecond * durationSeconds);
    for (let i = 0; i < total; i++) {
      const due = started + (i * 1000) / scenario.ratePerSecond;
      const wait = due - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (performance.now() > end) break;
      if (inFlight.size >= maxInFlight) {
        dropped++;
        continue;
      }
      const t0 = performance.now();
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'network'>((r) => {
        timer = setTimeout(() => {
          abort.abort();
          r('network');
        }, timeoutMs);
      });
      const sent = Promise.resolve()
        .then(() => scenario.send(i, abort.signal))
        .then(async (res) => {
          await res.arrayBuffer().catch(() => undefined);
          return res.status;
        })
        .catch(() => 'network' as const);
      inFlight.add(sent);
      void sent.finally(() => inFlight.delete(sent));
      recording.push(
        Promise.race([sent, timedOut]).then((status) => {
          clearTimeout(timer);
          samples.push({ ms: performance.now() - t0, status });
        }),
      );
    }
    await Promise.all(recording);
    const ok = (s: number | 'network') => s !== 'network' && scenario.okStatuses.includes(s);
    return summarize(scenario, samples, ok, durationSeconds, dropped);
  });
  return Promise.all(perScenario);
}

/** A plain-text table of the results. */
export function formatReport(results: ScenarioResult[]): string {
  const head = [
    'scenario',
    'requests',
    'rate/s',
    'errors',
    'dropped',
    'p50',
    'p95',
    'p99',
    'max',
    'budget',
  ];
  const rows = results.map((r) => [
    r.name,
    String(r.requests),
    String(r.achievedRate),
    String(r.errors),
    String(r.dropped),
    `${r.p50Ms}`,
    `${r.p95Ms}`,
    `${r.p99Ms}`,
    `${r.maxMs}`,
    `p95 ≤ ${r.budgetP95Ms}`,
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ');
  return [line(head), ...rows.map(line)].join('\n') + '\n(latencies in ms)';
}
