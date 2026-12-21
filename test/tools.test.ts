import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { runHook } from '../src/guard/hook';
import { DEFAULT_CONFIG, readEvents, saveConfig } from '../src/guard/store';
import { pruneOutputs, trimText } from '../src/guard/tools';

let home: string;
let work: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tokleak-home-'));
  work = mkdtempSync(join(tmpdir(), 'tokleak-work-'));
});

const cfg = DEFAULT_CONFIG.guards.trim;
type Out = { hookSpecificOutput: Record<string, unknown> } | undefined;
const run = async (event: Parameters<typeof runHook>[0], input: Record<string, unknown>, now = 1_000_001) =>
  (await runHook(event, { session_id: 's1', ...input }, { home, now })) as Out;

describe('trimText', () => {
  it('keeps head, tail and every error line up to the limit', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
    lines[500] = 'TypeError: boom';
    lines[700] = 'test x FAILED';
    const r = trimText(lines.join('\n'), cfg)!;
    expect(r.text).toContain('line 0');
    expect(r.text).toContain('line 59');
    expect(r.text).not.toContain('line 60\n');
    expect(r.text).toContain('TypeError: boom');
    expect(r.text).toContain('test x FAILED');
    expect(r.text).toContain('line 999');
    expect(r.text).toMatch(/\[\d+ lines omitted\]/);
    expect(r.errorLines).toBe(2);
    expect(r.totalLines).toBe(1000);
  });

  it('falls back to characters for a few huge lines and skips small savings', () => {
    const r = trimText('x'.repeat(100_000), cfg)!;
    expect(r.text.length).toBeLessThan(13_000);
    expect(r.text).toContain('chars omitted');
    expect(trimText('a\nb\nc', cfg)).toBeUndefined();
  });
});

const bigLog = () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `ok step ${i} ${'.'.repeat(20)}`);
  lines[1500] = 'Error: connection refused';
  return lines.join('\n');
};

describe('output trim guard (G3)', () => {
  it('trims long Bash output, saves the full text and logs the saving', async () => {
    const stdout = bigLog();
    const resp = { stdout, stderr: '', interrupted: false, isImage: false, noOutputExpected: false };
    const out = await run('post-tool-use', { tool_name: 'Bash', tool_input: { command: 'make' }, tool_response: resp, tool_use_id: 'toolu_1' });
    const updated = out!.hookSpecificOutput.updatedToolOutput as typeof resp;
    expect(out!.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(updated.interrupted).toBe(false);
    expect(updated.stdout).toMatch(/^\[tokleak trimmed this output/);
    expect(updated.stdout).toContain('Error: connection refused');
    expect(updated.stdout.length).toBeLessThan(stdout.length / 4);
    const file = join(home, 'out', 'toolu_1.txt');
    expect(updated.stdout).toContain(file);
    expect(readFileSync(file, 'utf8')).toBe(stdout);
    const [ev] = await readEvents(home);
    expect(ev).toMatchObject({ guard: 'trim', action: 'trim', tool: 'Bash', detail: file });
    expect(ev!.tokens).toBeGreaterThan(10_000);
  });

  it('leaves short, image and already persisted output alone, and respects config', async () => {
    const base = { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't' };
    expect(await run('post-tool-use', { ...base, tool_response: { stdout: 'a\nb', stderr: '' } })).toBeUndefined();
    expect(await run('post-tool-use', { ...base, tool_response: { stdout: bigLog(), stderr: '', persistedOutputPath: '/x' } })).toBeUndefined();
    expect(await run('post-tool-use', { ...base, tool_response: { stdout: bigLog(), stderr: '', isImage: true } })).toBeUndefined();
    await saveConfig({ ...DEFAULT_CONFIG, guards: { ...DEFAULT_CONFIG.guards, trim: { ...cfg, enabled: false } } }, home);
    expect(await run('post-tool-use', { ...base, tool_response: { stdout: bigLog(), stderr: '' } })).toBeUndefined();
  });

  it('trims MCP results given as content blocks or a string, but not images', async () => {
    const text = bigLog();
    const blocks = await run('post-tool-use', { tool_name: 'mcp__db__query', tool_response: [{ type: 'text', text }], tool_use_id: 'm1' });
    const b = blocks!.hookSpecificOutput.updatedToolOutput as { type: string; text: string }[];
    expect(b).toHaveLength(1);
    expect(b[0]!.text).toMatch(/^\[tokleak trimmed this MCP result/);
    const s = await run('post-tool-use', { tool_name: 'mcp__db__query', tool_response: text, tool_use_id: 'm2' });
    expect(typeof s!.hookSpecificOutput.updatedToolOutput).toBe('string');
    const img = [{ type: 'text', text }, { type: 'image', data: 'x', mimeType: 'image/png' }];
    expect(await run('post-tool-use', { tool_name: 'mcp__x__y', tool_response: img })).toBeUndefined();
    expect(await run('post-tool-use', { tool_name: 'WebFetch', tool_response: text })).toBeUndefined();
  });

  it('prunes saved outputs older than a week', async () => {
    const dir = join(home, 'out');
    await run('post-tool-use', { tool_name: 'Bash', tool_response: { stdout: bigLog(), stderr: '' }, tool_use_id: 'old' });
    expect(await pruneOutputs(dir, Date.now())).toBe(0);
    expect(await pruneOutputs(dir, Date.now() + 8 * 86400_000)).toBe(1);
    expect(existsSync(join(dir, 'old.txt'))).toBe(false);
  });
});

describe('re-read guard (G4)', () => {
  const read = (file: string, extra: Record<string, unknown> = {}) => ({ tool_name: 'Read', tool_input: { file_path: file, ...extra } });

  it('denies an unchanged re-read once, allows the next, and allows after a change', async () => {
    const file = join(work, 'big.ts');
    writeFileSync(file, 'x'.repeat(40_000));
    expect(await run('pre-tool-use', read(file))).toBeUndefined();
    const denied = await run('pre-tool-use', read(file), 1_000_001 + 5 * 60_000);
    expect(denied!.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(denied!.hookSpecificOutput.permissionDecisionReason).toMatch(/has not changed since you read it 5 min ago/);
    expect(await run('pre-tool-use', read(file))).toBeUndefined(); // escape hatch
    const [ev] = await readEvents(home);
    expect(ev).toMatchObject({ guard: 'reread', action: 'deny', detail: file });

    writeFileSync(file, 'y'.repeat(40_001));
    expect(await run('pre-tool-use', read(file))).toBeUndefined();
  });

  it('tracks ranges and subagents separately, skips small files and resets on compaction', async () => {
    const file = join(work, 'big.ts');
    writeFileSync(file, 'x'.repeat(40_000));
    await run('pre-tool-use', read(file));
    expect(await run('pre-tool-use', read(file, { offset: 10, limit: 50 }))).toBeUndefined();
    expect(await run('pre-tool-use', { ...read(file), agent_id: 'sub1' })).toBeUndefined();

    await runHook('session-start', { session_id: 's1', source: 'compact' }, { home });
    expect(await run('pre-tool-use', read(file))).toBeUndefined();

    const small = join(work, 'small.ts');
    writeFileSync(small, 'tiny');
    await run('pre-tool-use', read(small));
    expect(await run('pre-tool-use', read(small))).toBeUndefined();
    expect(await run('pre-tool-use', read(join(work, 'missing.ts')))).toBeUndefined();
  });

  it('treats a touched file as changed', async () => {
    const file = join(work, 'big.ts');
    writeFileSync(file, 'x'.repeat(40_000));
    await run('pre-tool-use', read(file));
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(await run('pre-tool-use', read(file))).toBeUndefined();
  });
});

describe('retry loop guard (G5)', () => {
  const fail = (command: string) => ({ tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1\nboom' });

  it('adds context on the third failure of the same command, and resets after a success', async () => {
    expect(await run('post-tool-use-failure', fail('npm test'))).toBeUndefined();
    expect(await run('post-tool-use-failure', fail('npm  test '))).toBeUndefined();
    const third = await run('post-tool-use-failure', fail('npm test'));
    expect(third!.hookSpecificOutput).toMatchObject({ hookEventName: 'PostToolUseFailure' });
    expect(third!.hookSpecificOutput.additionalContext).toMatch(/failed 3 times/);
    const [ev] = await readEvents(home);
    expect(ev).toMatchObject({ guard: 'retry', action: 'context', detail: 'npm test' });

    await run('post-tool-use', { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok', stderr: '' } });
    expect(await run('post-tool-use-failure', fail('npm test'))).toBeUndefined();
  });

  it('ignores interrupts, other tools, other commands and a disabled guard', async () => {
    for (let i = 0; i < 3; i++) {
      expect(await run('post-tool-use-failure', { ...fail('a'), is_interrupt: true })).toBeUndefined();
      expect(await run('post-tool-use-failure', { tool_name: 'Read', tool_input: { file_path: '/x' }, error: 'no' })).toBeUndefined();
      expect(await run('post-tool-use-failure', fail(`cmd ${i}`))).toBeUndefined();
    }
    await saveConfig({ ...DEFAULT_CONFIG, guards: { ...DEFAULT_CONFIG.guards, retry: { enabled: false, failures: 3 } } }, home);
    for (let i = 0; i < 3; i++) expect(await run('post-tool-use-failure', fail('b'))).toBeUndefined();
  });
});
