import { describe, expect, it } from 'vitest';
import { parseOrderCursor, parseRupiah, rupiah, refundFailureText } from './tickets';

describe('rupiah', () => {
  it('shows whole rupiah with Indonesian grouping', () => {
    expect(rupiah(150_000)).toBe('Rp 150.000');
    expect(rupiah(23_000)).toBe('Rp 23.000');
    expect(rupiah(1)).toBe('Rp 1');
  });
});

describe('parseRupiah', () => {
  it('reads the ways organizers type prices', () => {
    expect(parseRupiah('150000')).toBe(150_000);
    expect(parseRupiah('150.000')).toBe(150_000);
    expect(parseRupiah('1,250,000')).toBe(1_250_000);
    expect(parseRupiah('Rp 75.000')).toBe(75_000);
    expect(parseRupiah('rp75000')).toBe(75_000);
    expect(parseRupiah(' 5000 ')).toBe(5000);
  });

  it('refuses what is not a whole positive amount', () => {
    for (const bad of [
      '',
      '0',
      '-5000',
      '150.5',
      '150,50',
      '1.50.000',
      'ten',
      '1e6',
      '150 000',
      '12.34',
    ]) {
      expect(parseRupiah(bad), bad).toBeNull();
    }
  });
});

describe('refundFailureText', () => {
  it('says why, and that the tickets still work', () => {
    expect(refundFailureText('insufficient_balance')).toMatch(/not have enough balance.*still has/);
    expect(refundFailureText('refused')).toMatch(/provider refused it/);
    expect(refundFailureText('provider_failed')).toMatch(/could not send the money/);
  });
});

describe('parseOrderCursor', () => {
  it('keeps a cursor only when it looks like one', () => {
    expect(parseOrderCursor('MTIz')).toBe('MTIz');
    expect(parseOrderCursor(['abc_-1', 'x'])).toBe('abc_-1');
    expect(parseOrderCursor('not a cursor')).toBeUndefined();
    expect(parseOrderCursor(undefined)).toBeUndefined();
  });
});
