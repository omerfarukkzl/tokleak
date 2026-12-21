import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { main, type Io } from '../src/cli';
import { prescribe, renderDoctor, rulesBlock, upsertBlock, RULES_BEGIN, RULES_END } from '../src/doctor';
import { analyze } from '../src/analyze';
import { readStdinJson, runHook, runHookSafely } from '../src/guard/hook';
import { defaultBaseCommand, guardStatus, installGuards, isTokleakHookCommand, uninstallGuards } from '../src/guard/install';
import { BackupSet, DEFAULT_CONFIG, loadConfig, readEvents, saveConfig, undoLatest } from '../src/guard/store';
import { readSessionTail } from '../src/guard/tail';
import { renderStatusline } from '../src/statusline';
import { ClaudeLog } from './helpers/claudeLog';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tokleak-home-'));
  process.env.TOKLEAK_HOME = home;
  process.env.CODEX_HOME = mkdtempSync(join(tmpdir(), 'tokleak-nocodex-'));
});

/** A session whose last response carried `ctx` tokens with a 1h cache. */
const bigSession = (ctx = 200_000, id = 'g1') => {
  const log = new ClaudeLog(id, '/work/guard');
  log.ttl = '1h';
  log.user('hi').assistant({ cacheRead: ctx });
  const { file, root } = log.write();
  const tail = readFileSync(file, 'utf8').trim().split('\n').at(-1)!;
  const lastMs = Date.parse((JSON.parse(tail) as { timestamp: string }).timestamp);
  return { file, root, lastMs };
};

const prompt = (file: string, text = 'continue', session = 'g1') => ({
  session_id: session,
  transcript_path: file,
  prompt: text,
  hook_event_name: 'UserPromptSubmit',
});

describe('session tail', () => {
  it('reads the last response, ttl and context', async () => {
    const { file } = bigSession(200_000);
    const t = await readSessionTail(file);
    expect(t?.ttl).toBe('1h');
    expect(t?.model).toBe('claude-opus-5-5');
    expect(t?.contextTokens).toBe(200_000 + 10 + 100 + 50);
  });

  it('returns undefined after a compaction or with no responses', async () => {
    const log = new ClaudeLog('c1').user('a').assistant({ cacheRead: 300_000 }).compact();
    expect(await readSessionTail(log.write().file)).toBeUndefined();
    const empty = new ClaudeLog('c2').user('a');
    expect(await readSessionTail(empty.write().file)).toBeUndefined();
  });

  it('reads only the end of large files and finds the ttl further back', async () => {
    const log = new ClaudeLog('t1');
    log.ttl = '1h';
    log.user('a').assistant({ cacheRead: 1000 });
    log.raw({ type: 'assistant', timestamp: '2026-12-01T11:00:00Z', isSidechain: false, message: { model: 'claude-opus-5-5', usage: { input_tokens: 5, cache_read_input_tokens: 50_000 } } });
    const t = await readSessionTail(log.write().file);
    expect(t).toMatchObject({ ttl: '1h', contextTokens: 50_005, lastResponseAt: '2026-12-01T11:00:00Z' });
    const big = new ClaudeLog('t2').user('a').assistant({ cacheRead: 9_000 });
    for (let i = 0; i < 50; i++) big.raw({ type: 'user', pad: 'x'.repeat(2000) });
    expect((await readSessionTail(big.write().file, 10_000))?.contextTokens).toBeUndefined();
  });
});

describe('resume guard (G1)', () => {
  it('holds the first prompt after the cache expired, once', async () => {
    const { file, lastMs } = bigSession();
    const now = lastMs + 5 * 3600_000;
    const r = await runHook('user-prompt-submit', prompt(file), { home, now });
    expect(r?.decision).toBe('block');
    expect(r?.reason).toContain('idle for 5 h');
    expect(r?.reason).toContain('200k tokens');
    expect(r?.reason).toContain('~$1.60');
    expect(r?.reason).toContain('/compact');
    expect(await runHook('user-prompt-submit', prompt(file), { home, now: now + 1000 })).toBeUndefined();
    const events = await readEvents(home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ guard: 'resume', action: 'block', sessionId: 'g1', tokens: 200_160 });
  });

  it('lets prompts through while the cache is warm, for slash commands, and below the threshold', async () => {
    const { file, lastMs } = bigSession();
    expect(await runHook('user-prompt-submit', prompt(file), { home, now: lastMs + 30 * 60_000 })).toBeUndefined();
    expect(await runHook('user-prompt-submit', prompt(file, '/compact'), { home, now: lastMs + 5 * 3600_000 })).toBeUndefined();
    const small = bigSession(50_000, 'g2');
    expect(await runHook('user-prompt-submit', prompt(small.file, 'go', 'g2'), { home, now: small.lastMs + 5 * 3600_000 })).toBeUndefined();
  });

  it('uses the 5 minute lifetime when the session writes 5m caches', async () => {
    const log = new ClaudeLog('g5');
    log.user('a').assistant({ cacheRead: 400_000 });
    const { file } = log.write();
    const lastMs = Date.parse((await readSessionTail(file))!.lastResponseAt);
    const r = await runHook('user-prompt-submit', prompt(file, 'x', 'g5'), { home, now: lastMs + 10 * 60_000 });
    expect(r?.reason).toContain('5m prompt cache');
  });

  it('prefers the numbers Claude Code reports on resume', async () => {
    const { file, lastMs } = bigSession(200_000, 'g3');
    // Resumed 2 minutes after the last response: by idle time the cache is warm, but Claude Code says otherwise.
    const at = lastMs + 120_000;
    await runHook('session-start', { session_id: 'g3', source: 'resume', seconds_since_last_response: 120, context_tokens: 210_000, prompt_cache_likely_expired: true, estimated_cache_write_usd: 2.5 }, { home, now: at });
    const r = await runHook('user-prompt-submit', prompt(file, 'x', 'g3'), { home, now: at + 1000 });
    expect(r?.reason).toContain('210k tokens');
    expect(r?.reason).toContain('~$2.50');
    // Other sources are ignored.
    expect(await runHook('session-start', { session_id: 'g3', source: 'startup' }, { home })).toBeUndefined();
  });

  it('is off when disabled in config and uses the token threshold for unknown models', async () => {
    const { file, lastMs } = bigSession();
    await saveConfig({ ...DEFAULT_CONFIG, guards: { ...DEFAULT_CONFIG.guards, resume: { enabled: false, minUsd: 1, minTokens: 150_000 } } }, home);
    expect(await runHook('user-prompt-submit', prompt(file), { home, now: lastMs + 5 * 3600_000 })).toBeUndefined();
    expect((await loadConfig(home)).guards.resume.enabled).toBe(false);

    await saveConfig({ ...DEFAULT_CONFIG, guards: { ...DEFAULT_CONFIG.guards, resume: { enabled: true, minUsd: 1, minTokens: 150_000 } } }, home);
    const log = new ClaudeLog('u1', '/work/u', 'local-model');
    log.ttl = '1h';
    log.user('a').assistant({ cacheRead: 160_000 });
    const u = log.write().file;
    const uLast = Date.parse((await readSessionTail(u))!.lastResponseAt);
    const r = await runHook('user-prompt-submit', prompt(u, 'x', 'u1'), { home, now: uLast + 2 * 86400_000 });
    expect(r?.reason).toContain('idle for 2 days');
    expect(r?.reason).not.toContain('$');
  });

  it('fails open on bad input, unknown events, missing files and timeouts', async () => {
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    expect(await runHookSafely('user-prompt-submit', async () => undefined)).toBeUndefined();
    expect(await runHookSafely('nope', async () => ({ session_id: 'x' }))).toBeUndefined();
    expect(await runHookSafely('user-prompt-submit', async () => prompt('/no/such/file.jsonl'), { home }, 2000, onErr)).toBeUndefined();
    expect(errors).toHaveLength(1);
    const slow = () => new Promise<undefined>((r) => setTimeout(() => r(undefined), 500));
    expect(await runHookSafely('user-prompt-submit', slow, {}, 20)).toBeUndefined();
    expect(await runHook('user-prompt-submit', { prompt: 'x' }, { home })).toBeUndefined();
    expect(await runHook('user-prompt-submit', { session_id: 'x', prompt: 'x' }, { home })).toBeUndefined();
  });

  it('parses stdin JSON', async () => {
    expect(await readStdinJson(Readable.from(['{"a":', '1}']))).toEqual({ a: 1 });
    expect(await readStdinJson(Readable.from(['not json']))).toBeUndefined();
    expect(await readStdinJson(Readable.from(['[1]']))).toBeUndefined();
    expect(await readStdinJson(Readable.from([]))).toBeUndefined();
  });
});

describe('guard install', () => {
  it('adds hooks next to existing ones, replaces its own, and removes them cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tokleak-claude-'));
    const file = join(dir, 'settings.json');
    const mine = { matcher: '', hooks: [{ type: 'command', command: 'echo mine' }] };
    writeFileSync(file, JSON.stringify({ model: 'opus', hooks: { UserPromptSubmit: [mine] }, statusLine: { type: 'command', command: 'my-line' } }));

    const backups = new BackupSet(home, 'a');
    await installGuards(file, { base: 'npx -y tokleak@0.4.0', statusline: true, backups });
    await installGuards(file, { base: 'npx -y tokleak@0.4.1' }); // reinstall replaces, never duplicates
    const s = JSON.parse(readFileSync(file, 'utf8'));
    expect(s.model).toBe('opus');
    expect(s.statusLine.command).toBe('my-line');
    expect(s.hooks.UserPromptSubmit).toHaveLength(2);
    expect(s.hooks.UserPromptSubmit[0]).toEqual(mine);
    expect(s.hooks.UserPromptSubmit[1].hooks[0]).toEqual({ type: 'command', command: 'npx -y tokleak@0.4.1 hook user-prompt-submit', timeout: 10 });
    expect(s.hooks.SessionStart[0].matcher).toBe('resume|compact');

    const st = await guardStatus(file);
    expect(st.hooks.sort()).toEqual(['PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionStart', 'UserPromptSubmit']);
    expect(st.statusline).toBe(false);

    expect(await uninstallGuards(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ model: 'opus', hooks: { UserPromptSubmit: [mine] }, statusLine: { type: 'command', command: 'my-line' } });
    expect(await uninstallGuards(file)).toBe(false);
    expect(await uninstallGuards(join(dir, 'none.json'))).toBe(false);

    // Undo puts back the file as it was before the first install.
    await installGuards(file, { base: 'x tokleak' });
    expect(await undoLatest(home)).toEqual([file]);
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks.UserPromptSubmit).toEqual([mine]);
    expect(await undoLatest(home)).toBeUndefined();
  });

  it('creates settings and a status line when none exist; undo deletes created files', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tokleak-claude-')), 'sub', 'settings.json');
    await installGuards(file, { base: 'tokleak', hooks: false, statusline: true, backups: new BackupSet(home, 'b') });
    const s = JSON.parse(readFileSync(file, 'utf8'));
    expect(s).toEqual({ statusLine: { type: 'command', command: 'tokleak statusline' } });
    expect((await guardStatus(file)).statusline).toBe(true);
    await undoLatest(home);
    expect(existsSync(file)).toBe(false);
  });

  it('refuses to touch invalid settings', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tokleak-claude-')), 'settings.json');
    writeFileSync(file, '{ broken');
    await expect(installGuards(file, { base: 'tokleak' })).rejects.toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{ broken');
  });

  it('builds the hook command', () => {
    expect(defaultBaseCommand('0.4.0', '/home/u/.npm/_npx/abc/node_modules/.bin/tokleak')).toBe('npx -y tokleak@0.4.0');
    expect(defaultBaseCommand('0.4.0', '')).toBe('npx -y tokleak@0.4.0');
    expect(defaultBaseCommand('0.4.0', '/opt/tok leak/cli.js', '/usr/bin/node')).toBe('/usr/bin/node "/opt/tok leak/cli.js"');
    expect(isTokleakHookCommand('npx -y tokleak@0.4.0 hook user-prompt-submit')).toBe(true);
    expect(isTokleakHookCommand('other hook user-prompt-submit')).toBe(false);
  });
});

describe('statusline', () => {
  const now = 1_800_000_000_000;
  it('shows context, cache time left, cost and the last miss', async () => {
    const line = await renderStatusline(
      {
        model: { id: 'claude-opus-5-5' },
        context_window: { current_usage: { input_tokens: 10, cache_creation_input_tokens: 4000, cache_read_input_tokens: 210_000 } },
        prompt_cache: { warm: true, ttl: '1h', expires_at: now / 1000 + 38 * 60, last_miss_cause: 'model_switch' },
        cost: { total_cost_usd: 3.1 },
      },
      { now },
    );
    expect(line).toBe('ctx 214k · cache 38m · $3.10 · last miss: model switch');
  });

  it('warns when the cache is cold or about to expire', async () => {
    const cold = await renderStatusline(
      { model: { id: 'claude-opus-5-5' }, context_window: { current_usage: { cache_read_input_tokens: 200_000 } }, prompt_cache: { warm: false, ttl: '1h', recache_tokens_if_cold: 200_000 } },
      { now, color: true },
    );
    expect(cold).toContain('cache cold: next prompt rewrites 200k ≈ $1.60');
    expect(cold).toContain('\x1b[31m');
    const soon = await renderStatusline({ prompt_cache: { warm: true, expires_at: now / 1000 + 120 } }, { now });
    expect(soon).toBe('cache 2m');
  });

  it('falls back to the transcript without prompt_cache fields', async () => {
    const { file, lastMs } = bigSession(100_000, 's1');
    const warm = await renderStatusline({ model: { id: 'claude-opus-5-5' }, transcript_path: file }, { now: lastMs + 20 * 60_000 });
    expect(warm).toBe('ctx 100k · cache 40m');
    const cold = await renderStatusline({ model: { id: 'claude-opus-5-5' }, transcript_path: file }, { now: lastMs + 2 * 3600_000 });
    expect(cold).toContain('cache cold');
    expect(await renderStatusline({})).toBe('');
  });
});

describe('doctor', () => {
  /** Sessions resumed after long breaks, with shell output carried and a retry loop. */
  const wastefulRoot = () => {
    const root = mkdtempSync(join(tmpdir(), 'tokleak-doc-'));
    for (let i = 0; i < 3; i++) {
      const log = new ClaudeLog(`d${i}`, '/work/doc');
      log.ttl = '1h';
      log.user('a').assistant({ cacheRead: 150_000 }).idle(600).user('back').assistant({ cacheRead: 0, cacheWrite: 150_100 });
      log.user('test').assistant({ tools: [{ name: 'Bash', input: { command: 'npm test' } }] }).results(400_000).turns(12);
      for (let k = 0; k < 3; k++) log.assistant({ tools: [{ name: 'Bash', input: { command: 'npm run build' } }] }).results({ chars: 200, isError: true });
      log.write(root);
    }
    return root;
  };

  it('prescribes from the report and applies, then undoes', async () => {
    const root = wastefulRoot();
    const io = { stdout: '', stderr: '' };
    const handle: Io = { out: (s) => (io.stdout += s), err: (s) => (io.stderr += s), cwd: '/work/doc', color: false };
    expect(await main(['doctor', '--claude-dir', root, '--command', 'tokleak', '--since', '3650d'], handle)).toBe(0);
    expect(io.stdout).toContain('Install tokleak\'s guards');
    expect(io.stdout).toContain('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=100000');
    expect(io.stdout).toContain('status line');
    expect(io.stdout).toContain('agent rule');
    expect(io.stdout).toContain('tokleak doctor --apply');

    handle.confirm = async () => false;
    expect(await main(['doctor', '--claude-dir', root, '--since', '3650d', '--apply'], handle)).toBe(1);
    expect(existsSync(join(root, 'settings.json'))).toBe(false);

    io.stdout = '';
    expect(await main(['doctor', '--claude-dir', root, '--command', 'tokleak', '--since', '3650d', '--apply', '--yes'], handle)).toBe(0);
    const s = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'));
    expect(s.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS).toBe('100000');
    expect(s.statusLine.command).toBe('tokleak statusline');
    expect(s.hooks.UserPromptSubmit[0].hooks[0].command).toBe('tokleak hook user-prompt-submit');
    const rules = readFileSync(join(root, 'CLAUDE.md'), 'utf8');
    expect(rules).toContain(RULES_BEGIN);
    expect(rules).toContain('Keep command output short');

    // Everything applied: a second run finds nothing left to change in settings.
    io.stdout = '';
    await main(['doctor', '--claude-dir', root, '--since', '3650d'], handle);
    expect(io.stdout).not.toContain("tokleak's guards");

    io.stdout = '';
    await main(['doctor', '--undo'], handle);
    expect(io.stdout).toContain('Restored');
    expect(existsSync(join(root, 'settings.json'))).toBe(false);
    expect(existsSync(join(root, 'CLAUDE.md'))).toBe(false);
  });

  it('has nothing to say for clean sessions and keeps advice-only items unapplied', () => {
    const report = analyze([]);
    const input = { report, settings: { file: 's.json', exists: false, hooks: [], statusline: false }, base: 't', claudeRules: 'C.md', days: 30 };
    expect(prescribe(input)).toEqual([]);
    expect(renderDoctor([], input)).toContain('Nothing to prescribe');

    const switches = new ClaudeLog('m1');
    switches.user('a').assistant({ cacheRead: 300_000 }).user('b').assistant({ cacheRead: 0, cacheWrite: 300_100, model: 'claude-fable-5-2' });
    const sess = { ...input, report: analyze([]) };
    expect(prescribe(sess).find((p) => p.id === 'model-switch')).toBeUndefined();
  });

  it('writes and replaces the rules block', () => {
    const block = rulesBlock(['one']);
    expect(upsertBlock('', block)).toBe(`${block}\n`);
    expect(upsertBlock('# Mine\n', block)).toBe(`# Mine\n\n${block}\n`);
    const once = upsertBlock('# Mine', block);
    const twice = upsertBlock(once, rulesBlock(['two']));
    expect(twice).toContain('- two');
    expect(twice).not.toContain('- one');
    expect(twice.split(RULES_END)).toHaveLength(2);
  });
});

describe('cli subcommands', () => {
  const run = async (argv: string[], stdin?: string, cwd = '/work/x') => {
    const io = { stdout: '', stderr: '' };
    const handle: Io = { out: (s) => (io.stdout += s), err: (s) => (io.stderr += s), cwd, color: false, ...(stdin !== undefined ? { stdin: Readable.from([stdin]) } : {}) };
    const code = await main(argv, handle);
    return { code, ...io };
  };

  it('hook prints the decision JSON and always exits 0', async () => {
    const { file, lastMs } = bigSession(400_000, 'h1');
    // The hook uses the real clock, so the transcript is far in the past: the cache is expired.
    expect(lastMs).toBeLessThan(Date.now());
    const r = await run(['hook', 'user-prompt-submit'], JSON.stringify(prompt(file, 'go', 'h1')));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).decision).toBe('block');
    expect((await run(['hook', 'user-prompt-submit'], 'garbage')).stdout).toBe('');
    expect((await run(['hook', 'bogus'], '{}')).code).toBe(0);
    const missing = await run(['hook', 'user-prompt-submit'], JSON.stringify(prompt('/nope.jsonl', 'go', 'h2')));
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('tokleak hook');
  });

  it('statusline prints one line', async () => {
    expect((await run(['statusline'], JSON.stringify({ cost: { total_cost_usd: 1 } }))).stdout).toBe('$1.00\n');
    expect((await run(['statusline'], '')).stdout).toBe('tokleak\n');
  });

  it('guard install, status and uninstall', async () => {
    const claude = mkdtempSync(join(tmpdir(), 'tokleak-claude-'));
    const project = mkdtempSync(join(tmpdir(), 'tokleak-proj-'));
    mkdirSync(join(project, '.claude'));
    expect((await run(['guard'])).code).toBe(1);
    expect((await run(['guard', '--help'])).stdout).toContain('guard install');
    const inst = await run(['guard', 'install', '--claude-dir', claude, '--command', 'tokleak', '--statusline']);
    expect(inst.stdout).toContain('Guards installed');
    expect(inst.stdout).toContain('Status line set');
    await run(['guard', 'install', '--project', '--command', 'tokleak'], undefined, project);
    expect(existsSync(join(project, '.claude', 'settings.json'))).toBe(true);
    const st = await run(['guard', 'status', '--claude-dir', claude], undefined, project);
    expect(st.stdout).toContain('hooks: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, status line');
    expect(st.stdout).toContain('resume guard: enabled');
    expect(st.stdout).toContain('interventions: 0');
    expect((await run(['guard', 'uninstall', '--claude-dir', claude])).stdout).toContain('Removed');
    expect((await run(['guard', 'uninstall', '--claude-dir', claude])).stdout).toContain('No tokleak hooks');
    await expect(run(['guard', 'explode'])).rejects.toThrow('Unknown guard action');
    expect((await run(['doctor', '--help'])).stdout).toContain('--apply');
    expect((await run(['doctor', '--undo'])).stdout).toContain('Restored');
  });
});
