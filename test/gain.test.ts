import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { compareWindows, guardGains, installedAt, recordInstall, renderGain } from '../src/gain';
import type { GuardEvent } from '../src/guard/store';
import type { ModelRequest, Session, Usage } from '../src/model';
import { PriceBook } from '../src/pricing';

const prices = new PriceBook();
const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

const usage = (u: Partial<Usage>): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...u });

/** A session with one request per given minute; each request has `ctx` tokens in cache. */
function session(id: string, minutes: number[], opts: { ctx?: number; compactions?: number[]; usages?: Partial<Usage>[] } = {}): Session {
  const requests: ModelRequest[] = minutes.map((m, index) => ({
    index,
    id: `${id}-${index}`,
    model: 'claude-opus-5-5',
    usage: usage(opts.usages?.[index] ?? { cacheRead: opts.ctx ?? 100_000, cacheWrite1h: 0 }),
    timestamp: at(m),
  }));
  return { id, agent: 'claude-code', file: `/x/${id}.jsonl`, startedAt: at(minutes[0] ?? 0), requests, toolCalls: [], compactions: opts.compactions ?? [] };
}

const ev = (e: Partial<GuardEvent> & Pick<GuardEvent, 'guard' | 'tokens'>, min: number, sessionId = 's1'): GuardEvent => ({
  ts: at(min),
  action: e.guard === 'resume' ? 'block' : e.guard === 'reread' ? 'deny' : e.guard === 'retry' ? 'context' : 'trim',
  sessionId,
  ...e,
});

describe('guardGains', () => {
  it('prices a trim as one cache write plus a read by every later request', () => {
    const s = session('s1', [0, 1, 2, 3, 4]);
    const [g] = guardGains([ev({ guard: 'trim', tokens: 10_000 }, 1.5)], [s], prices);
    const write = prices.writeRate('claude-opus-5-5', '5m')!;
    const read = prices.readRate('claude-opus-5-5')!;
    // Requests at minute 2, 3, 4: the first writes the output, two more read it.
    expect(g!.usd).toBeCloseTo(10_000 * (write + 2 * read), 8);
    expect(g!.count).toBe(1);
  });

  it('stops counting reads at the next compaction', () => {
    const s = session('s1', [0, 1, 2, 3, 4, 5], { compactions: [4] });
    const [g] = guardGains([ev({ guard: 'reread', tokens: 5_000 }, 1.5)], [s], prices);
    const write = prices.writeRate('claude-opus-5-5', '5m')!;
    const read = prices.readRate('claude-opus-5-5')!;
    expect(g!.usd).toBeCloseTo(5_000 * (write + 1 * read), 8);
  });

  it('counts a held prompt that was sent again and re-wrote the context as no saving', () => {
    const s = session('s1', [0, 200], { usages: [{ cacheRead: 200_000 }, { cacheWrite: 200_000, cacheWrite1h: 200_000 }] });
    const [g] = guardGains([ev({ guard: 'resume', tokens: 200_000, usd: 2 }, 199)], [s], prices);
    expect(g).toMatchObject({ guard: 'resume', count: 1, usd: 0, sentAnyway: 1 });
  });

  it('credits the re-write minus the cost of what was sent instead (a compaction)', () => {
    const s = session('s1', [0, 200], { usages: [{ cacheRead: 200_000 }, { input: 200_000, output: 2_000 }], compactions: [1] });
    const [g] = guardGains([ev({ guard: 'resume', tokens: 200_000, usd: 2 }, 199)], [s], prices);
    const spent = prices.cost('claude-opus-5-5', usage({ input: 200_000, output: 2_000 }))!;
    expect(g!.usd).toBeCloseTo(2 - spent, 8);
    expect(g!.sentAnyway).toBeUndefined();
  });

  it('credits the whole re-write when the session was never continued', () => {
    const s = session('s1', [0]);
    const [g] = guardGains([ev({ guard: 'resume', tokens: 200_000, usd: 1.6 }, 120)], [s], prices);
    expect(g!.usd).toBeCloseTo(1.6, 8);
  });

  it('counts retries without a price and leaves events of unknown sessions unpriced', () => {
    const gains = guardGains([ev({ guard: 'retry', tokens: 100 }, 1), ev({ guard: 'trim', tokens: 9_000 }, 1, 'gone')], [], prices);
    expect(gains.map((g) => g.guard)).toEqual(['trim', 'retry']);
    expect(gains.every((g) => g.usd === undefined)).toBe(true);
  });
});

describe('compareWindows', () => {
  it('splits sessions at the install date into equal windows and classes waste', () => {
    const installed = T0 + 3 * 86_400_000;
    const day = 86_400_000;
    // Before: a 2 h break that re-writes 150k tokens of a 1h cache. After: same session shape without the break.
    const before = session('b1', [0, 1, 121], {
      usages: [{ cacheWrite: 150_000, cacheWrite1h: 150_000 }, { cacheRead: 150_000 }, { cacheWrite: 150_000, cacheWrite1h: 150_000 }],
    });
    const afterStart = (installed - T0) / 60_000 + 60;
    const after = session('a1', [afterStart, afterStart + 1, afterStart + 2], {
      usages: [{ cacheWrite: 150_000, cacheWrite1h: 150_000 }, { cacheRead: 150_000 }, { cacheRead: 150_000 }],
    });
    const old = session('old', [-10 * 24 * 60]);
    const c = compareWindows([before, after, old], installed, 3 * day, prices);
    expect(c.before.sessions).toBe(1);
    expect(c.after.sessions).toBe(1);
    expect(c.before.wasted.resume).toBeGreaterThan(0);
    expect(c.after.wasted.resume).toBe(0);
    const text = renderGain({ installedAt: installed, guards: [], comparison: c }, installed + 3 * day);
    expect(text).toContain('Resume after a break');
    expect(text).toContain('−100%');
    expect(text).toContain('Too early to call: 1 session since install');
  });
});

describe('install date', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tokleak-gain-'));
  });

  it('keeps the first recorded install', async () => {
    await recordInstall(T0, home);
    await recordInstall(T0 + 86_400_000, home);
    expect(await installedAt([], home)).toBe(T0);
  });

  it('falls back to the oldest backup set, then the first event', async () => {
    expect(await installedAt([], home)).toBeUndefined();
    expect(await installedAt([ev({ guard: 'trim', tokens: 1 }, 5)], home)).toBe(T0 + 5 * 60_000);
    mkdirSync(join(home, 'backups', '2026-12-19T11-58-32-377Z'), { recursive: true });
    mkdirSync(join(home, 'backups', '2026-12-20T08-00-00-000Z'), { recursive: true });
    expect(await installedAt([], home)).toBe(Date.parse('2026-12-19T11:58:32.377Z'));
  });

  it('renders a hint when the guards were never installed', () => {
    expect(renderGain({ guards: [] })).toContain('guards not installed');
  });
});
