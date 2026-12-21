import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main, parseDuration, VERSION, type Io } from '../src/cli';
import { ClaudeLog } from './helpers/claudeLog';
import { CodexLog } from './helpers/codexLog';

// Keep tests away from the real ~/.codex on the machine running them.
beforeAll(() => {
  process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'tokleak-nocodex-'));
});

const capture = (cwd = '/nowhere') => {
  const io = { stdout: '', stderr: '' };
  const handle: Io = { out: (s) => (io.stdout += s), err: (s) => (io.stderr += s), cwd, color: false };
  return { io, handle };
};

const wasteful = () =>
  new ClaudeLog('sess-big', '/work/demo')
    .user('run tests')
    .assistant({ tools: [{ name: 'Bash', input: { command: 'npm test' } }] })
    .results(80_000)
    .assistant()
    .turns(10);

describe('cli', () => {
  it('prints help and version', async () => {
    const a = capture();
    expect(await main(['--help'], a.handle)).toBe(0);
    expect(a.io.stdout).toContain('Usage');
    const b = capture();
    await main(['-v'], b.handle);
    expect(b.io.stdout.trim()).toBe(VERSION);
  });

  it('reports findings for the current project', async () => {
    const { root } = wasteful().write();
    const c = capture('/work/demo');
    expect(await main(['--claude-dir', root], c.handle)).toBe(0);
    expect(c.io.stdout).toContain('1 session');
    expect(c.io.stdout).toContain('carry');
    expect(c.io.stdout).toContain('Bash: npm test');
    expect(c.io.stdout).toContain('What to change');
    expect(c.io.stdout).toMatch(/Top \d+ of \d+ patterns/);
    expect(c.io.stderr).toBe('');

    const flat = capture('/work/demo');
    await main(['--claude-dir', root, '--flat'], flat.handle);
    expect(flat.io.stdout).toMatch(/Top \d+ of \d+ findings/);
    expect(flat.io.stdout).not.toContain('--flat to list');
  });

  it('falls back to all projects and emits JSON', async () => {
    const { root } = wasteful().write();
    const c = capture('/elsewhere');
    await main(['--claude-dir', root, '--json'], c.handle);
    expect(c.io.stderr).toContain('showing all projects');
    const report = JSON.parse(c.io.stdout);
    expect(report.version).toBe(VERSION);
    expect(report.patterns[0]).toMatchObject({ pattern: 'Bash: npm test' });
    expect(report.totals.sessions).toBe(1);
    expect(report.findings.map((f: { detector: string }) => f.detector).sort()).toEqual(['carry', 'huge-output']);
  });

  it('analyzes explicit files, filters detectors, applies custom pricing', async () => {
    const { root, file } = wasteful().write();
    const pricing = join(root, 'prices.json');
    writeFileSync(pricing, JSON.stringify({ 'claude-opus-5-5': { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }));
    const c = capture();
    await main(['--session', file, '--detectors', 'huge-output', '--pricing', pricing, '--json'], c.handle);
    const report = JSON.parse(c.io.stdout);
    expect(report.findings.every((f: { detector: string }) => f.detector === 'huge-output')).toBe(true);
    expect(report.findings[0].wastedUsd).toBeCloseTo(20_000 / 1e6, 8);
  });

  it('handles no sessions and no findings', async () => {
    const empty = capture();
    await main(['--claude-dir', '/definitely/missing', '--all'], empty.handle);
    expect(empty.io.stdout).toContain('no sessions found');

    const { root } = new ClaudeLog('clean', '/work/clean').user('hi').assistant().write();
    const clean = capture('/work/clean');
    await main(['--claude-dir', root, '--no-subagents'], clean.handle);
    expect(clean.io.stdout).toContain('No avoidable context waste');
  });

  it('parses durations', () => {
    expect(parseDuration('30m')).toBe(1_800_000);
    expect(parseDuration('2w')).toBe(14 * 86_400_000);
    expect(() => parseDuration('soon')).toThrow('Invalid duration');
  });
});

describe('version', () => {
  it('matches package.json', async () => {
    const { readFile } = await import('node:fs/promises');
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });
});

describe('codex', () => {
  const codexLog = () => {
    const log = new CodexLog('cx', '/work/demo');
    log.usage();
    for (let i = 0; i < 3; i++) log.command('npm test').output(300, 1).usage({ input: 40_000, cached: 39_000 });
    return log;
  };

  it('analyzes Codex sessions with --agent codex', async () => {
    const { root } = codexLog().write();
    const c = capture('/work/demo');
    expect(await main(['--agent', 'codex', '--codex-dir', root], c.handle)).toBe(0);
    expect(c.io.stdout).toContain('1 session');
    expect(c.io.stdout).toContain('exec_command: npm test');
    expect(c.io.stdout).toContain('add prices with --pricing');
  });

  it('detects Codex rollouts passed with --session and skips Claude with --agent codex', async () => {
    const { file } = codexLog().write();
    const c = capture();
    await main(['--session', file, '--json'], c.handle);
    const report = JSON.parse(c.io.stdout);
    expect(report.sessions[0].agent).toBe('codex');

    const { root } = wasteful().write();
    const d = capture('/work/demo');
    await main(['--agent', 'codex', '--claude-dir', root, '--all'], d.handle);
    expect(d.io.stdout).toContain('no sessions found');
  });

  it('rejects unknown agents', async () => {
    await expect(main(['--agent', 'gemini'], capture().handle)).rejects.toThrow('Unknown agent');
  });
});

describe('redact', () => {
  const sensitive = () =>
    new ClaudeLog('sess-secret-1234', '/Users/alice/private-repo')
      .raw({ type: 'custom-title', sessionId: 'sess-secret-1234', customTitle: 'Debug secret sk-live-secret' })
      .user('inspect API key')
      .assistant({
        tools: [
          { name: 'Read', input: { file_path: '/Users/alice/private-repo/src/app.ts' } },
          { name: 'Bash', input: { command: 'curl -H "Authorization: Bearer sk-secret" https://internal.example/api' } },
        ],
      })
      .results(80_000, 80_000)
      .assistant()
      .turns(10);

  it('redacts paths, command arguments and session titles in terminal output', async () => {
    const { file } = sensitive().write();
    const c = capture();
    expect(await main(['--session', file, '--flat', '--redact'], c.handle)).toBe(0);
    expect(c.io.stdout).toContain('Read: …/app.ts');
    expect(c.io.stdout).toContain('Bash: curl …');
    expect(c.io.stdout).toContain('sess-sec');
    expect(c.io.stdout).not.toContain('alice');
    expect(c.io.stdout).not.toContain('private-repo');
    expect(c.io.stdout).not.toContain('sk-secret');
    expect(c.io.stdout).not.toContain('sk-live-secret');
  });

  it('redacts paths, command arguments and session titles in JSON output', async () => {
    const { file } = sensitive().write();
    const c = capture();
    expect(await main(['--session', file, '--json', '--redact'], c.handle)).toBe(0);
    const report = JSON.parse(c.io.stdout);
    expect(report.sessions[0].title).toBe('sess-sec');
    expect(report.sessions[0].project).toBeUndefined();
    expect(c.io.stdout).not.toContain('private-repo');
    const titles = report.findings.map((f: { title: string }) => f.title).join('\n');
    expect(titles).toContain('Read: …/app.ts');
    expect(titles).toContain('Bash: curl …');
    expect(c.io.stdout).not.toContain('alice');
    expect(c.io.stdout).not.toContain('sk-secret');
    expect(c.io.stdout).not.toContain('sk-live-secret');
  });
});

describe('JSON for UIs', () => {
  const env = { now: process.env.TOKLEAK_NOW, home: process.env.TOKLEAK_HOME };
  beforeAll(() => {
    process.env.TOKLEAK_HOME = mkdtempSync(join(tmpdir(), 'tokleak-home-'));
    // ClaudeLog writes messages at 2026-12-01T10:00:0n; "now" is ten minutes later.
    process.env.TOKLEAK_NOW = '2026-12-01T10:10:00.000Z';
  });
  afterAll(() => {
    for (const [k, v] of [['TOKLEAK_NOW', env.now], ['TOKLEAK_HOME', env.home]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('usage --json reports the open window and the latest session', async () => {
    const { root } = new ClaudeLog('u-1', '/work/usage').turns(3).write();
    const c = capture();
    expect(await main(['usage', '--json', '--claude-dir', root], c.handle)).toBe(0);
    const out = JSON.parse(c.io.stdout);
    expect(out.schema).toBe(1);
    expect(out.version).toBe(VERSION);
    expect(out.window.requests).toBe(3);
    expect(out.window.start).toBe('2026-12-01T10:00:00.000Z');
    expect(['5m', '1h']).toContain(out.latest.ttl);
    expect(out.latest.sessionId).toBe('u-1');
    expect(out.latest.project).toBe('usage');
  });

  it('usage --json on an empty Claude dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tokleak-empty-'));
    const c = capture();
    expect(await main(['usage', '--json', '--claude-dir', root], c.handle)).toBe(0);
    const out = JSON.parse(c.io.stdout);
    expect(out.window).toBeNull();
    expect(out.latest).toBeNull();
    expect(out.week.requests).toBe(0);
  });

  it('usage --json skips a broken line', async () => {
    const { root } = new ClaudeLog('u-2', '/work/broken').turns(1).raw('{"type":"assistant", not json').turns(1).write();
    const c = capture();
    expect(await main(['usage', '--json', '--claude-dir', root], c.handle)).toBe(0);
    expect(JSON.parse(c.io.stdout).window.requests).toBe(2);
  });

  it('guard status --json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tokleak-claude-'));
    const c = capture();
    expect(await main(['guard', 'status', '--json', '--claude-dir', root], c.handle)).toBe(0);
    const out = JSON.parse(c.io.stdout);
    expect(out.schema).toBe(1);
    expect(Array.isArray(out.user.hooks)).toBe(true);
    expect(out.config.guards.trim.minTokens).toBe(4000);
    expect(out.interventions).toBe(0);
  });

  it('report and gain JSON carry the schema', async () => {
    const { root } = wasteful().write();
    const a = capture();
    await main(['--claude-dir', root, '--all', '--since', '3650d', '--json'], a.handle);
    expect(JSON.parse(a.io.stdout).schema).toBe(1);
    const b = capture();
    await main(['gain', '--json', '--claude-dir', root], b.handle);
    expect(JSON.parse(b.io.stdout).schema).toBe(1);
  });
});
