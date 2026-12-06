import { describe, expect, it } from 'vitest';
import { formatForgottenOn, suppressionForgottenAt } from './suppression';

describe('suppressionForgottenAt (ADR-0074)', () => {
  it('forgets a bounce 12 months after the last one', () => {
    const at = suppressionForgottenAt({
      reason: 'bounce',
      lastEventAt: '2026-03-15T10:00:00Z',
      liftedAt: null,
    });
    expect(at.toISOString()).toBe('2027-03-15T10:00:00.000Z');
  });

  it('forgets a lifted bounce 30 days after the lift, unless 12 months come first', () => {
    expect(
      suppressionForgottenAt({
        reason: 'bounce',
        lastEventAt: '2026-03-15T10:00:00Z',
        liftedAt: '2026-04-01T00:00:00Z',
      }).toISOString(),
    ).toBe('2026-05-01T00:00:00.000Z');
    expect(
      suppressionForgottenAt({
        reason: 'bounce',
        lastEventAt: '2026-03-15T10:00:00Z',
        liftedAt: '2027-03-01T00:00:00Z',
      }).toISOString(),
    ).toBe('2027-03-15T10:00:00.000Z');
  });

  it('forgets a complaint 24 months after the last one', () => {
    const at = suppressionForgottenAt({
      reason: 'complaint',
      lastEventAt: '2026-03-15T10:00:00Z',
      liftedAt: null,
    });
    expect(at.toISOString()).toBe('2028-03-15T10:00:00.000Z');
  });

  it('formats the day in UTC', () => {
    expect(formatForgottenOn(new Date('2027-12-06T23:30:00Z'))).toBe('6 December 2027');
  });
});
