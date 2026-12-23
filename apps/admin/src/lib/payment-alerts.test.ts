import { PAYMENT_ALERT_KINDS } from '@eventhub/kernel';
import { describe, expect, it } from 'vitest';
import { alertNextStep, alertTitle } from './payment-alerts';

describe('payment alerts (ADR-0089)', () => {
  it('names every kind differently and says what to do', () => {
    expect(new Set(PAYMENT_ALERT_KINDS.map(alertTitle)).size).toBe(PAYMENT_ALERT_KINDS.length);
    for (const k of PAYMENT_ALERT_KINDS) expect(alertNextStep(k), k).toMatch(/provider|organizer/);
  });
});
