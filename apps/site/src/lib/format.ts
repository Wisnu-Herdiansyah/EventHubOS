/** "1 Mar 2027, 09:00 GMT+7": the event's start in its own time zone. Pure; unit-tested. */
export function eventDateLine(startsAt: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  }).format(new Date(startsAt));
}

/** "Rp 150.000": whole rupiah, as Indonesian buyers read prices (ADR-0081). Pure; unit-tested. */
export function rupiah(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
  })
    .format(amount)
    .replace(/\u00a0/g, ' ');
}
