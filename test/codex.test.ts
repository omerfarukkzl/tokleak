import { utimesSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { codexCommand, codexFailed, discoverCodexSessions, isCodexRollout, parseCodexSession } from '../src/adapters/codex';
import { analyze } from '../src/analyze';
import { ClaudeLog } from './helpers/claudeLog';
import { CodexLog } from './helpers/codexLog';

describe('parseCodexSession', () => {
  it('reads requests, usage, model, tools and compactions', async () => {
    const log = new CodexLog('c1', '/work/app', 'gpt-a');
    log.usage({ input: 5000, cached: 3000, write: 500, output: 80 }, true); // duplicate count
    log.command('npm test').output(400, 1).usage({ input: 6000, cached: 5000 });
    log.script('const r = await tools.exec_command({"cmd":"rg -n foo src","yield_time_ms":1000}); text(r)').output(4000, 0, 'custom');
    log.usage();
    log.script("await tools.exec_command({ cmd: `cat 'src/app.ts'` })").output(100, 0, 'custom').usage();
    log.script('await tools.apply_patch("*** Begin Patch")').output(20, 0, 'custom');
    log.compact().turn('gpt-b').usage();
    log.raw('not json').raw('{"type":"response_item","payload":{"type":"function_call_output","call_id":"missing","output":"x"}}');

    const s = await parseCodexSession(log.write().file);
    expect(s).toMatchObject({ id: 'c1', agent: 'codex', project: '/work/app', compactions: [4] });
    expect(s.requests).toHaveLength(5);
    expect(s.requests[0]!.usage).toEqual({ input: 1500, output: 80, cacheRead: 3000, cacheWrite: 500 });
    expect(s.requests[0]!.model).toBe('gpt-a');
    expect(s.requests[4]!.model).toBe('gpt-b');
    expect(s.startedAt).toBeDefined();

    const [test, rg, cat, patch] = s.toolCalls;
    expect(test).toMatchObject({ name: 'exec_command', input: { command: 'npm test' }, requestIndex: 1, isError: true, resultChars: 400 });
    expect(rg).toMatchObject({ name: 'exec', input: { command: 'rg -n foo src' }, requestIndex: 2, isError: false, resultTokens: 1000 });
    expect(cat!.input.command).toBe("cat 'src/app.ts'");
    expect(patch).toMatchObject({ name: 'apply_patch' });
  });

  it('falls back to the file path when the rollout has no session_meta', async () => {
    const log = new CodexLog('x');
    const file = log.write().file;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, '{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":5},"last_token_usage":{"input_tokens":5}}}}\n');
    const s = await parseCodexSession(file);
    expect(s.id).toBe(file);
    expect(s.requests).toHaveLength(1);
    expect(await isCodexRollout(file)).toBe(false);
  });
});

describe('helpers', () => {
  it('extracts commands', () => {
    expect(codexCommand('exec_command', { cmd: 'ls' })).toBe('ls');
    expect(codexCommand('shell', { command: ['bash', '-lc', 'make'] })).toBe('bash -lc make');
    expect(codexCommand('exec', {}, 'tools.exec_command({cmd: "echo \\"hi\\""})')).toBe('echo "hi"');
    expect(codexCommand('exec', {}, 'tools.web__run({})')).toBeUndefined();
    expect(codexCommand('other', {}, 'cmd: "x"')).toBeUndefined();
  });
  it('detects failures', () => {
    expect(codexFailed('{"exit_code":2}')).toBe(true);
    expect(codexFailed('{"exit_code": 0}')).toBe(false);
    expect(codexFailed('Process exited with code 1\n')).toBe(true);
    expect(codexFailed('Exit code: 0')).toBe(false);
    expect(codexFailed('all good')).toBe(false);
  });
});

describe('discoverCodexSessions', () => {
  it('finds rollouts by cwd and age', async () => {
    const { root, file } = new CodexLog('a', '/work/a').write();
    const old = new CodexLog('b', '/work/b').write(root).file;
    utimesSync(old, new Date('2020-01-01'), new Date('2020-01-01'));
    expect((await discoverCodexSessions(root)).map((f) => f.file)).toEqual([file, old]);
    expect((await discoverCodexSessions(root, { cwd: '/work/b' })).map((f) => f.file)).toEqual([old]);
    expect(await discoverCodexSessions(root, { sinceMs: Date.parse('2021-01-01') })).toEqual([{ file, mtimeMs: expect.any(Number), agent: 'codex' }]);
    expect(await discoverCodexSessions('/nonexistent')).toEqual([]);
  });
});

describe('Codex sessions in reports', () => {
  it('runs detectors on Codex sessions and reports unpriced models in tokens', async () => {
    const codex = new CodexLog('w', '/work/demo');
    codex.usage();
    for (let i = 0; i < 3; i++) codex.command('npm test').output(200, 1).usage({ input: 30_000, cached: 29_000 });
    codex.command('cat src/big.ts').output(60_000).usage({ input: 50_000, cached: 30_000 });
    for (let i = 0; i < 30; i++) codex.usage({ input: 60_000, cached: 59_000 });
    const claude = new ClaudeLog('cl').user('hi').assistant();
    const sessions = [await parseCodexSession(codex.write().file), await (await import('../src/adapters/claude')).parseClaudeSession(claude.write().file)];
    const report = analyze(sessions);
    const detectors = new Set(report.findings.map((f) => f.detector));
    expect(detectors).toContain('retry-loop');
    expect(detectors).toContain('carry');
    expect(report.findings.find((f) => f.detector === 'retry-loop')?.wastedUsd).toBeUndefined();
    expect(report.totals.unpricedSessions).toBe(1);
    expect(report.totals.costUsd).toBeGreaterThan(0);
  });
});

describe('cache-miss on Codex', () => {
  it('sees a rebuild as uncached input when the provider reports no cache writes', async () => {
    const log = new CodexLog('cm', '/w', 'gpt-a');
    log.usage({ input: 60_000, cached: 0 }).usage({ input: 61_000, cached: 60_000 });
    log.turn('gpt-b').usage({ input: 62_000, cached: 0 });
    const report = analyze([await parseCodexSession(log.write().file)], { detectors: ['cache-miss'] });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ pattern: 'Cache: model switch', wastedTokens: 61_000 });
  });
});
