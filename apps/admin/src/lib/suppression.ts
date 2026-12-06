/**
 * When EventHub forgets a suppressed address (ADR-0074, migration 0043): a bounce 12 months after
 * the last bounce, or 30 days after it was lifted if that comes first; a spam complaint 24 months
 * after the last complaint. The worker's sweep runs daily, so this is the earliest day.
 */
export function suppressionForgottenAt(s: {
  reason: 'bounce' | 'complaint';
  lastEventAt: string;
  liftedAt: string | null;
}): Date {
  const addMonths = (iso: string, months: number) => {
    const d = new Date(iso);
    d.setUTCMonth(d.getUTCMonth() + months);
    return d;
  };
  if (s.reason === 'complaint') return addMonths(s.lastEventAt, 24);
  const afterBounce = addMonths(s.lastEventAt, 12);
  if (!s.liftedAt) return afterBounce;
  const afterLift = new Date(new Date(s.liftedAt).getTime() + 30 * 24 * 60 * 60 * 1000);
  return afterLift < afterBounce ? afterLift : afterBounce;
}

/** The date as staff read it, e.g. "6 December 2027" (UTC). */
export function formatForgottenOn(d: Date): string {
  return d.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
