import { describe, expect, test } from 'vitest';
import {
  accountProviderBreakdown,
  formatAccountBreakdown,
  type EngineAccount,
} from '@/lib/mail';

/** the mail header's provider split: "(19 gmail, 13 outlook)". the
 *  parts must always sum to the total, so an unknown provider shows
 *  as other instead of vanishing. fixtures use a bare @example host
 *  (no TLD) so the repo's sanitize gate stays clean -- the engine
 *  only ever requires an '@'. */

const account = (email: string, provider: string): EngineAccount => ({
  key: email,
  email,
  provider,
  historyId: null,
  watchExpiration: null,
  lastSyncAt: null,
  lastSyncError: null,
});

describe('account provider breakdown', () => {
  test('splits gmail and outlook', () => {
    const b = accountProviderBreakdown([
      account('a@example', 'gmail'),
      account('b@example', 'gmail'),
      account('c@example', 'outlook'),
    ]);
    expect(b).toEqual({ gmail: 2, outlook: 1, proton: 0, yahoo: 0, other: 0 });
    expect(formatAccountBreakdown(b)).toBe(' (2 gmail, 1 outlook)');
  });

  test('proton counts as proton, not other', () => {
    const b = accountProviderBreakdown([
      account('a@example', 'gmail'),
      account('p@example', 'proton'),
      account('q@example', 'proton'),
    ]);
    expect(b).toEqual({ gmail: 1, outlook: 0, proton: 2, yahoo: 0, other: 0 });
    expect(formatAccountBreakdown(b)).toBe(' (1 gmail, 0 outlook, 2 proton)');
  });

  test('yahoo counts as yahoo, not other', () => {
    const b = accountProviderBreakdown([
      account('a@example', 'gmail'),
      account('y@example', 'yahoo'),
      account('z@example', 'yahoo'),
    ]);
    expect(b).toEqual({ gmail: 1, outlook: 0, proton: 0, yahoo: 2, other: 0 });
    expect(formatAccountBreakdown(b)).toBe(' (1 gmail, 0 outlook, 2 yahoo)');
  });

  test('unknown providers count as other and show up', () => {
    const b = accountProviderBreakdown([
      account('a@example', 'gmail'),
      account('x@example', 'fastmail'),
    ]);
    expect(b).toEqual({ gmail: 1, outlook: 0, proton: 0, yahoo: 0, other: 1 });
    expect(formatAccountBreakdown(b)).toBe(' (1 gmail, 0 outlook, 1 other)');
  });

  test('empty list formats to nothing', () => {
    const b = accountProviderBreakdown([]);
    expect(b).toEqual({ gmail: 0, outlook: 0, proton: 0, yahoo: 0, other: 0 });
    expect(formatAccountBreakdown(b)).toBe('');
  });

  test('parts always sum to the total', () => {
    const list = [
      account('a@example', 'gmail'),
      account('b@example', 'outlook'),
      account('c@example', 'outlook'),
      account('d@example', 'proton'),
      account('e@example', 'icloud'),
      account('f@example', 'yahoo'),
    ];
    const b = accountProviderBreakdown(list);
    expect(b.gmail + b.outlook + b.proton + b.yahoo + b.other).toBe(list.length);
  });
});
