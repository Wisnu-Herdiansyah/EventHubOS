import { describe, expect, it } from 'vitest';
import { eventDateLine, rupiah } from './format';

describe('eventDateLine', () => {
  it('shows the start in the event time zone with its offset', () => {
    expect(eventDateLine('2027-03-01T02:00:00Z', 'Asia/Jakarta')).toBe('1 Mar 2027, 09:00 GMT+7');
    expect(eventDateLine('2027-03-01T02:00:00Z', 'UTC')).toBe('1 Mar 2027, 02:00 GMT+0');
  });
});

describe('rupiah', () => {
  it('shows whole rupiah with Indonesian grouping', () => {
    expect(rupiah(150_000)).toBe('Rp 150.000');
    expect(rupiah(1)).toBe('Rp 1');
    expect(rupiah(1_000_000_000)).toBe('Rp 1.000.000.000');
  });
});
