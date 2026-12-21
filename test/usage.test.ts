import { describe, expect, it } from 'vitest';
import type { SessionTail } from '../src/guard/tail';
import type { ModelRequest, Session, Usage } from '../src/model';
import { PriceBook } from '../src/pricing';
import { buildUsage, buildUsageFromPoints, currentWindow, dedupeSummaries, type UsagePoint } from '../src/usage';

const prices = new PriceBook();
const DAY0 = Date.UTC(2026, 11, 21, 0, 0, 0);
const hm = (h: number, m = 0) => DAY0 + (h * 60 + m) * 60_000;
const u = (x: Partial<Usage> = {}): Usage => ({ input: 100, output: 200, cacheRead: 1000, cacheWrite: 0, ...x });
const pt = (at: number): UsagePoint => ({ at, model: 'claude-opus-5-5', usage: u() });
const noPlan = { id: 'none' as const, budgetUsd: 0 };

function session(id: string, times: (number | undefined)[]): Session {
  const requests: ModelRequest[] = times.map((t, index) => ({
    index,
    id: `${id}-${index}`,
    model: 'claude-opus-5-5',
    usage: u(),
    ...(t === undefined ? {} : { timestamp: new Date(t).toISOString() }),
  }));
  return { id, agent: 'claude-code', file: `/x/${id}.jsonl`, requests, toolCalls: [], compactions: [] };
}

const tail = (lastMs: number, ttl: '5m' | '1h'): SessionTail => ({
  lastResponseAt: new Date(lastMs).toISOString(),
  model: 'claude-opus-5-5',
  contextTokens: 120_000,
  ttl,
});

describe('currentWindow', () => {
  it('starts at the first message floored to the hour and lasts 5 hours', () => {
    expect(currentWindow([pt(hm(9, 10)), pt(hm(11))], hm(12))).toEqual({ start: hm(9), end: hm(14) });
  });

  it('opens a new window at the first message after the previous one ended', () => {
    expect(currentWindow([pt(hm(9, 10)), pt(hm(14, 30))], hm(15))).toEqual({ start: hm(14), end: hm(19) });
  });

  it('is null when the last window ended before now', () => {
    expect(currentWindow([pt(hm(9, 10))], hm(15))).toBeNull();
  });

  it('is null with no messages', () => {
    expect(currentWindow([], hm(15))).toBeNull();
  });
});

describe('buildUsage', () => {
  it('counts requests and cost in the window', () => {
    const r = buildUsage([session('a', [hm(9, 10), hm(11)])], null, noPlan, hm(12), prices);
    expect(r.schema).toBe(1);
    expect(r.window?.requests).toBe(2);
    expect(r.window?.start).toBe(new Date(hm(9)).toISOString());
    expect(r.window?.costUsd).toBeCloseTo(2 * prices.cost('claude-opus-5-5', u())!, 10);
    expect(r.week.requests).toBe(2);
  });

  it('is empty without sessions', () => {
    const r = buildUsage([], null, noPlan, hm(12), prices);
    expect(r.window).toBeNull();
    expect(r.latest).toBeNull();
    expect(r.week.requests).toBe(0);
    expect(r.week.costUsd).toBe(0);
  });

  it('leaves the week out of anything older than 7 days', () => {
    const r = buildUsage([session('a', [hm(9) - 8 * 86_400_000, hm(11)])], null, noPlan, hm(12), prices);
    expect(r.week.requests).toBe(1);
  });

  it('skips requests without a timestamp', () => {
    const r = buildUsage([session('a', [undefined, hm(11)])], null, noPlan, hm(12), prices);
    expect(r.window?.requests).toBe(1);
  });

  it('follows the session cache lifetime', () => {
    const s = session('a', [hm(11, 20)]);
    const r1h = buildUsage([s], { session: s, tail: tail(hm(11, 20), '1h') }, noPlan, hm(12), prices);
    expect(r1h.latest?.ttl).toBe('1h');
    expect(r1h.latest?.cacheSecondsLeft).toBe(1200);
    expect(r1h.latest?.expiresAt).toBe(new Date(hm(12, 20)).toISOString());
    const r5m = buildUsage([s], { session: s, tail: tail(hm(11, 54), '5m') }, noPlan, hm(12), prices);
    expect(r5m.latest?.cacheSecondsLeft).toBe(0);
    expect(r5m.latest?.contextTokens).toBe(120_000);
  });

  it('never reports more cache time than the lifetime when the response is newer than now', () => {
    const s = session('a', [hm(11, 59)]);
    const r = buildUsage([s], { session: s, tail: tail(hm(12) + 5_000, '1h') }, noPlan, hm(12), prices);
    expect(r.latest?.cacheSecondsLeft).toBe(3600);
  });

  it('gives a window percentage only with a budget', () => {
    const s = session('a', [hm(11)]);
    const cost = prices.cost('claude-opus-5-5', u())!;
    const r = buildUsage([s], null, { id: 'custom', budgetUsd: cost * 2 }, hm(12), prices);
    expect(r.plan.windowPercent).toBe(50);
    expect(buildUsage([s], null, { id: 'max5x', budgetUsd: 0 }, hm(12), prices).plan.windowPercent).toBeNull();
  });
});

describe('usage edge cases from review', () => {
  const p = (id: string, at: number) => ({ id, at, model: 'claude-opus-5-5', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });

  it('counts a request carried in a resumed transcript once', () => {
    const out = dedupeSummaries([
      { startedAt: '2026-12-01T10:00:00Z', points: [p('m1', 1), p('m2', 2), p('m3', 3)] },
      { startedAt: '2026-12-01T09:00:00Z', points: [p('m1', 1), p('m2', 2)] },
    ]);
    expect(out.map((x) => x.id).sort()).toEqual(['m1', 'm2', 'm3']);
  });

  it('drops latest when the last timestamp does not parse', () => {
    const r = buildUsageFromPoints(
      [],
      { sessionId: 's', tail: { lastResponseAt: 'garbage', ttl: '5m', contextTokens: 10 } as never },
      { id: 'none', budgetUsd: 0 },
      Date.parse('2026-12-01T10:00:00Z'),
    );
    expect(r.latest).toBeNull();
  });
});
