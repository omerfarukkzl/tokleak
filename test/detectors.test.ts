import { describe, expect, it } from 'vitest';
import { parseClaudeSession } from '../src/adapters/claude';
import { analyze } from '../src/analyze';
import { describeCall } from '../src/detectors/types';
import { PriceBook } from '../src/pricing';
import { ClaudeLog } from './helpers/claudeLog';

const parse = (log: ClaudeLog) => parseClaudeSession(log.write().file);

describe('carry detector', () => {
  it('charges a big result for every later request until the end', async () => {
    // 20k-token result at request 0 → enters request 1 → re-sent in requests 2..11 (10×)
    const s = await parse(
      new ClaudeLog().user('run tests').assistant({ tools: [{ name: 'Bash', input: { command: 'npm test' } }] }).results(80_000).assistant().turns(10),
    );
    const r = analyze([s], { detectors: ['carry'] });
    expect(r.findings).toHaveLength(1);
    const f = r.findings[0]!;
    expect(f.wastedTokens).toBe((20_000 - 1_000) * 10);
    expect(f.title).toContain('Bash: npm test');
    expect(f.title).toContain('10×');
    // opus-5-5 cache read $0.20 / MTok
    expect(f.wastedUsd).toBeCloseTo((190_000 * 0.2) / 1e6, 8);
  });

  it('stops counting at a compaction and ignores small results', async () => {
    const s = await parse(
      new ClaudeLog()
        .assistant({ tools: [{ name: 'Bash', input: { command: 'cat big.log' } }, { name: 'Bash', input: { command: 'ls' } }] })
        .results(80_000, 400)
        .assistant()
        .turns(3)
        .compact()
        .turns(20),
    );
    const r = analyze([s], { detectors: ['carry'], detectorOptions: { carryReportTokens: 1 } });
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.wastedTokens).toBe(19_000 * 3);
  });
});

describe('reread detector', () => {
  it('matches Windows reads across separators and clears them on edit', async () => {
    const read = { name: 'Read', input: { file_path: 'C:\\Users\\me\\repo\\src\\app.ts' } };
    const file = 'c:/Users/me/repo/src/app.ts';
    const s = await parse(
      new ClaudeLog()
        .assistant({ tools: [read] }).results(4_000)
        .assistant({ tools: [{ name: 'Bash', input: { command: 'cat ' + file } }] }).results(4_000)
        .assistant({ tools: [{ name: 'Edit', input: { file_path: file } }] }).results(10)
        .assistant({ tools: [read] }).results(4_000)
        .assistant(),
    );
    const { findings } = analyze([s], { detectors: ['reread'] });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.title).toContain('Bash: cat');
  });

  it('flags an unchanged re-read but not one after an edit or compaction', async () => {
    const read = { name: 'Read', input: { file_path: '/src/app.ts' } };
    const s = await parse(
      new ClaudeLog()
        .assistant({ tools: [read] }).results(4_000)
        .assistant({ tools: [read] }).results(4_000) // wasted
        .assistant({ tools: [{ name: 'Edit', input: { file_path: '/src/app.ts' } }] }).results(10)
        .assistant({ tools: [read] }).results(4_000) // fine: edited
        .compact()
        .assistant({ tools: [read] }).results(4_000) // fine: compacted
        .assistant({ tools: [{ name: 'Bash', input: { command: 'cat /src/app.ts' } }] }).results(4_000) // wasted: same full file as the Read above
        .assistant({ tools: [{ name: 'Bash', input: { command: 'cat "/src/app.ts"' } }] }).results(4_000) // wasted
        .assistant(),
    );
    const r = analyze([s], { detectors: ['reread'] });
    expect(r.findings).toHaveLength(3);
    expect(r.findings.every((f) => f.toolCallIds.length === 2)).toBe(true);
    expect(r.findings.every((f) => f.wastedTokens >= 1_000)).toBe(true);
  });

  it('treats different ranges and failed reads as distinct', async () => {
    const s = await parse(
      new ClaudeLog()
        .assistant({ tools: [{ name: 'Read', input: { file_path: '/a', offset: 1, limit: 50 } }] }).results(400)
        .assistant({ tools: [{ name: 'Read', input: { file_path: '/a', offset: 50, limit: 50 } }] }).results(400)
        .assistant({ tools: [{ name: 'Read', input: { file_path: '/a', offset: 50, limit: 50 } }] }).results({ chars: 40, isError: true })
        .assistant(),
    );
    expect(analyze([s], { detectors: ['reread'] }).findings).toHaveLength(0);
  });
});

describe('huge-output detector and totals', () => {
  it('reports big single results and computes waste ratio', async () => {
    const s = await parse(
      new ClaudeLog().assistant({ tools: [{ name: 'mcp__db__query', input: { query: 'select *' } }] }).results(60_000).assistant(),
    );
    const r = analyze([s]);
    const huge = r.findings.filter((f) => f.detector === 'huge-output');
    expect(huge).toHaveLength(1);
    expect(huge[0]!.wastedTokens).toBe(15_000);
    expect(huge[0]!.wastedUsd).toBeCloseTo((15_000 * 4 * 1.25) / 1e6, 8);
    expect(r.totals.costUsd).toBeGreaterThan(0);
    expect(r.totals.wasteRatio).toBeGreaterThan(0);
    expect(r.totals.wasteRatio).toBeLessThanOrEqual(1);
  });

  it('falls back to token ratio for unknown models', async () => {
    const s = await parse(
      new ClaudeLog('s', '/w', 'gpt-x').assistant({ tools: [{ name: 'Bash', input: { command: 'x' } }] }).results(60_000).assistant(),
    );
    const r = analyze([s]);
    expect(r.totals.costUsd).toBeUndefined();
    expect(r.findings[0]!.wastedUsd).toBeUndefined();
    expect(r.totals.wasteRatio).toBeGreaterThan(0);
  });

  it('rejects unknown detectors and skips empty sessions', async () => {
    const empty = await parse(new ClaudeLog().user('hi'));
    expect(analyze([empty]).totals.sessions).toBe(0);
    expect(() => analyze([], { detectors: ['nope'] })).toThrow('Unknown detector');
  });
});

describe('helpers', () => {
  it('prices by longest prefix', () => {
    const p = new PriceBook();
    expect(p.lookup('claude-sonnet-4-5-20250929')?.input).toBe(3);
    expect(p.lookup('claude-opus-4-1-20250805')?.input).toBe(15);
    expect(p.lookup('claude-opus-5-5')?.cacheRead).toBe(0.2);
    expect(p.lookup('gpt-5')).toBeUndefined();
    expect(p.cost('claude-opus-5-5', { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(4 + 20 + 0.2 + 5);
  });

  it('describes calls compactly', () => {
    const c = (input: Record<string, unknown>, name = 'Bash') => ({ id: '1', name, input, requestIndex: 0, resultChars: 0, resultTokens: 0, isError: false });
    expect(describeCall(c({ command: 'npm   test\n --watch' }))).toBe('Bash: npm test --watch');
    expect(describeCall(c({}, 'Task'))).toBe('Task');
    expect(describeCall(c({ command: 'x'.repeat(100) })).length).toBeLessThanOrEqual(66);
    expect(describeCall(c({ file_path: '/Users/alice/secret/src/app.ts' }, 'Read'), 60, true)).toBe('Read: …/app.ts');
    expect(describeCall(c({ file_path: 'C:\\Users\\alice\\secret\\app.ts' }, 'Read'), 60, true)).toBe('Read: …/app.ts');
    expect(describeCall(c({ command: 'npm test -- --token secret123' }), 60, true)).toBe('Bash: npm test …');
    expect(describeCall(c({ command: 'cat /Users/alice/.env' }), 60, true)).toBe('Bash: cat …');
    expect(describeCall(c({ command: 'npm test' }), 60, true)).toBe('Bash: npm test');
    expect(describeCall(c({ query: 'select * from users' }, 'mcp__db__query'), 60, true)).toBe('mcp__db__query: …');
    expect(describeCall(c({}, 'Task'), 60, true)).toBe('Task');
  });
});

describe('resumed sessions', () => {
  it('bills copied turns once and merges findings for the same call', async () => {
    const original = new ClaudeLog('orig', '/w')
      .user('run')
      .assistant({ tools: [{ name: 'Bash', input: { command: 'npm test' } }] })
      .results(80_000)
      .assistant()
      .turns(5);
    const { root } = original.write();
    // A resumed transcript repeats the original lines, then continues with new turns.
    const resumed = new ClaudeLog('resumed', '/w');
    for (const line of original.toString().trim().split('\n')) resumed.raw(JSON.parse(line));
    resumed.turns(4);
    const a = await parseClaudeSession(original.write(root).file);
    const b = await parseClaudeSession(resumed.write(root).file);
    b.startedAt = '2026-12-02T00:00:00.000Z';

    const solo = analyze([a]);
    const both = analyze([a, b]);
    // cost of b = only its 4 new turns
    expect(both.sessions.find((s) => s.id === 'resumed')!.requests).toBe(11);
    const newTurns = b.requests.slice(7).reduce((n, r) => n + r.usage.input + r.usage.output + r.usage.cacheRead + r.usage.cacheWrite, 0);
    expect(both.totals.totalTokens).toBe(solo.totals.totalTokens + newTurns);
    const carry = both.findings.filter((f) => f.detector === 'carry');
    expect(carry).toHaveLength(1);
    expect(carry[0]!.turns).toBe(5 + 4);
    expect(carry[0]!.title).toContain('re-sent 9×');
    expect(both.findings.filter((f) => f.detector === 'huge-output')).toHaveLength(1);
  });

  it('shortens long paths', async () => {
    const { shortenPath } = await import('../src/detectors/types');
    expect(shortenPath('/very/long/path/to/some/project/src/lib/app.ts', 24)).toBe('…/project/src/lib/app.ts');
    expect(shortenPath('C:\\Users\\me\\repo\\src\\app.ts', 12)).toBe('…/src/app.ts');
    expect(shortenPath('C:/Users/me/repo/src/app.ts', 12)).toBe('…/src/app.ts');
    expect(shortenPath('npm test', 4)).toBe('npm test');
  });
});

describe('double counting', () => {
  it('does not report carry for a call already reported as a re-read', async () => {
    const read = { name: 'Read', input: { file_path: '/big.ts' } };
    const s = await parse(new ClaudeLog().assistant({ tools: [read] }).results(40_000).assistant({ tools: [read] }).results(40_000).assistant().turns(20));
    const r = analyze([s]);
    const ids = (d: string) => r.findings.filter((f) => f.detector === d).map((f) => f.toolCallIds.at(-1));
    const reread = ids('reread');
    expect(reread).toHaveLength(1);
    expect(ids('carry')).not.toContain(reread[0]);
    expect(r.totals.wastedUsd!).toBeLessThan(r.totals.costUsd!);
  });
});
