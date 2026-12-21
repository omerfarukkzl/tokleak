import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type Io } from '../src/cli';
import { CONFIG_KEYS, setConfigValue } from '../src/config';
import { DEFAULT_CONFIG, loadConfig } from '../src/guard/store';

const capture = () => {
  const io = { stdout: '', stderr: '' };
  const handle: Io = { out: (s) => (io.stdout += s), err: (s) => (io.stderr += s), cwd: '/nowhere', color: false };
  return { io, handle };
};

describe('setConfigValue', () => {
  it('sets a numeric guard threshold', () => {
    expect(setConfigValue(DEFAULT_CONFIG, 'guards.trim.minTokens', '6000').guards.trim.minTokens).toBe(6000);
  });

  it('does not change the config it was given', () => {
    setConfigValue(DEFAULT_CONFIG, 'guards.trim.minTokens', '6000');
    expect(DEFAULT_CONFIG.guards.trim.minTokens).toBe(4000);
  });

  it('accepts only true or false for booleans', () => {
    expect(setConfigValue(DEFAULT_CONFIG, 'guards.resume.enabled', 'false').guards.resume.enabled).toBe(false);
    expect(setConfigValue(DEFAULT_CONFIG, 'guards.resume.enabled', 'true').guards.resume.enabled).toBe(true);
    expect(() => setConfigValue(DEFAULT_CONFIG, 'guards.resume.enabled', 'yes')).toThrow('Invalid value for guards.resume.enabled: yes');
  });

  it('rejects negative numbers and a retry count below 1', () => {
    expect(() => setConfigValue(DEFAULT_CONFIG, 'guards.trim.minTokens', '-5')).toThrow('Invalid value');
    expect(() => setConfigValue(DEFAULT_CONFIG, 'guards.trim.minTokens', 'abc')).toThrow('Invalid value');
    expect(() => setConfigValue(DEFAULT_CONFIG, 'guards.retry.failures', '0')).toThrow('Invalid value');
  });

  it('rejects unknown keys', () => {
    expect(() => setConfigValue(DEFAULT_CONFIG, 'guards.trim.colour', '1')).toThrow('Unknown config key: guards.trim.colour');
  });

  it('sets the plan', () => {
    expect(setConfigValue(DEFAULT_CONFIG, 'plan.id', 'max5x').plan.id).toBe('max5x');
    expect(setConfigValue(DEFAULT_CONFIG, 'plan.budgetUsd', '50').plan.budgetUsd).toBe(50);
    expect(() => setConfigValue(DEFAULT_CONFIG, 'plan.id', 'enterprise')).toThrow('Invalid value');
  });

  it('lists every guard field and the plan keys', () => {
    expect(CONFIG_KEYS).toContain('guards.resume.minUsd');
    expect(CONFIG_KEYS).toContain('guards.retry.failures');
    expect(CONFIG_KEYS).toContain('plan.id');
    expect(CONFIG_KEYS).toContain('plan.budgetUsd');
  });
});

describe('config command', () => {
  let home: string;
  const saved = process.env.TOKLEAK_HOME;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tokleak-config-'));
    process.env.TOKLEAK_HOME = home;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.TOKLEAK_HOME;
    else process.env.TOKLEAK_HOME = saved;
  });

  it('defaults the plan when the file has none', async () => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ guards: { trim: { minTokens: 5000 } } }));
    const c = await loadConfig(home);
    expect(c.plan).toEqual({ id: 'none', budgetUsd: 0 });
    expect(c.guards.trim.minTokens).toBe(5000);
  });

  it('sets a value and prints it back as JSON', async () => {
    const a = capture();
    expect(await main(['config', 'set', 'guards.retry.failures', '4'], a.handle)).toBe(0);
    const b = capture();
    expect(await main(['config', 'get', '--json'], b.handle)).toBe(0);
    const out = JSON.parse(b.io.stdout);
    expect(out.schema).toBe(1);
    expect(out.config.guards.retry.failures).toBe(4);
  });

  it('fails with a message on an unknown key', async () => {
    const a = capture();
    await expect(main(['config', 'set', 'nope', '1'], a.handle)).resolves.not.toBe(0);
    expect(a.io.stderr).toContain('Unknown config key: nope');
  });
});
