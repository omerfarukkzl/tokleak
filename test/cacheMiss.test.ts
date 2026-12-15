import { describe, expect, it } from 'vitest';
import { parseClaudeSession } from '../src/adapters/claude';
import { analyze } from '../src/analyze';
import { PriceBook } from '../src/pricing';
import { ClaudeLog } from './helpers/claudeLog';

const run = async (log: ClaudeLog) => {
  const { file } = log.write();
  const session = await parseClaudeSession(file);
  return { session, report: analyze([session], { detectors: ['cache-miss'] }) };
};

/** A session whose cache holds ~50k tokens. */
const warm = (ttl: '5m' | '1h' = '1h') => {
  const log = new ClaudeLog('cm');
  log.ttl = ttl;
  return log.user('start').assistant({ cacheRead: 0, cacheWrite: 50_000 }).user('go').assistant({ cacheRead: 50_000, cacheWrite: 100 });
};
const PREV = 10 + 50_000 + 100; // context of the warm request

describe('cache-miss', () => {
  it('reports a model switch with read-vs-write price difference', async () => {
    const { report } = await run(warm().user('go').assistant({ model: 'claude-sonnet-5-5', cacheRead: 0, cacheWrite: 50_200 }));
    const [f] = report.findings;
    expect(report.findings).toHaveLength(1);
    expect(f).toMatchObject({ detector: 'cache-miss', pattern: 'Cache: model switch', wastedTokens: PREV });
    expect(f!.title).toContain('opus-5-5 → sonnet-5-5');
    expect(f!.wastedUsd).toBeCloseTo((PREV * (2 * 2 - 0.1)) / 1e6, 8);
  });

  it('reports a resume after the cache lifetime, minus what a summary would keep', async () => {
    const { report } = await run(warm('1h').idle(90).user('back').assistant({ cacheRead: 0, cacheWrite: 50_200 }));
    const [f] = report.findings;
    expect(f).toMatchObject({ pattern: 'Cache: resumed after a break', wastedTokens: PREV - 10_000 });
    expect(f!.title).toMatch(/during a (90m|2h) break/);
    expect(f!.wastedUsd).toBeCloseTo(((PREV - 10_000) * 8) / 1e6, 8);
  });

  it('uses the 5-minute lifetime when the session never wrote 1h cache', async () => {
    const { report } = await run(warm('5m').idle(10).user('back').assistant({ cacheRead: 0, cacheWrite: 50_200 }));
    expect(report.findings[0]?.pattern).toBe('Cache: resumed after a break');
  });

  it('calls a rebuild within the lifetime a prefix change', async () => {
    const { report } = await run(warm('1h').idle(30).user('back').assistant({ cacheRead: 2_000, cacheWrite: 48_200 }));
    expect(report.findings[0]).toMatchObject({ pattern: 'Cache: prompt prefix changed', wastedTokens: PREV - 2_000 });
  });

  it('ignores rebuilds after compaction, small losses and warm caches', async () => {
    const compacted = await run(warm().compact().user('go').assistant({ cacheRead: 0, cacheWrite: 5_000 }));
    expect(compacted.report.findings).toEqual([]);
    const small = new ClaudeLog('s').user('a').assistant({ cacheRead: 0, cacheWrite: 15_000 }).user('b').assistant({ model: 'claude-sonnet-5-5', cacheRead: 0, cacheWrite: 15_000 });
    expect((await run(small)).report.findings).toEqual([]);
    const ok = await run(warm().user('go').assistant({ cacheRead: 50_100, cacheWrite: 300 }));
    expect(ok.report.findings).toEqual([]);
  });

  it('reports each cache rebuild separately and without USD for unknown models', async () => {
    const log = warm().user('a').assistant({ model: 'mystery-1', cacheRead: 0, cacheWrite: 50_200 }).user('b').assistant({ cacheRead: 0, cacheWrite: 50_300 });
    const { report } = await run(log);
    expect(report.findings).toHaveLength(2);
    expect(report.findings.find((f) => f.title.includes('mystery-1 →'))?.wastedUsd).toBeDefined();
    expect(report.findings.find((f) => f.title.includes('→ mystery-1'))?.wastedUsd).toBeUndefined();
  });
});

describe('1-hour cache pricing', () => {
  it('parses 1h writes and prices them at 2× input', async () => {
    const { session } = await run(warm('1h'));
    expect(session.requests[0]!.usage.cacheWrite1h).toBe(50_000);
    const prices = new PriceBook();
    const u = { input: 0, output: 0, cacheRead: 0, cacheWrite: 1_000_000, cacheWrite1h: 400_000 };
    expect(prices.cost('claude-opus-5-5', u)).toBeCloseTo(0.6 * 5 + 0.4 * 8, 8);
    expect(prices.writeRate('claude-opus-5-5', '5m')).toBeCloseTo(5 / 1e6, 12);
    expect(prices.writeRate('nope', '1h')).toBeUndefined();
  });
});
