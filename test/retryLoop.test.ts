import { describe, expect, it } from 'vitest';
import { parseClaudeSession } from '../src/adapters/claude';
import { analyze } from '../src/analyze';
import { retryKey } from '../src/detectors/retryLoop';
import type { ToolCall } from '../src/model';
import { ClaudeLog } from './helpers/claudeLog';

const findings = async (log: ClaudeLog) => {
  const { file } = log.write();
  return analyze([await parseClaudeSession(file)], { detectors: ['retry-loop'] }).findings;
};
const fail = { chars: 200, isError: true };
const test = { name: 'Bash', input: { command: 'npm test' } };

describe('retry-loop', () => {
  it('reports the same failing call repeated without changes', async () => {
    const log = new ClaudeLog('r');
    for (let i = 0; i < 4; i++) log.user('go').assistant({ tools: [test] }).results(fail);
    const [f, ...rest] = await findings(log);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ detector: 'retry-loop', title: 'Bash: npm test failed 4× in a row', pattern: 'Bash: npm test' });
    expect(f!.toolCallIds).toHaveLength(4);
    expect(f!.wastedUsd).toBeGreaterThan(0);
  });

  it('treats small variations of a command as the same retry', async () => {
    const log = new ClaudeLog('v');
    for (const c of ['npm test', 'npm test -- --runInBand', 'cd app && npm test']) {
      log.user('go').assistant({ tools: [{ name: 'Bash', input: { command: c } }] }).results(fail);
    }
    expect(await findings(log)).toHaveLength(1);
  });

  it('ignores loops broken by an edit, a success or too few attempts', async () => {
    const edited = new ClaudeLog('e');
    edited.user('go').assistant({ tools: [test] }).results(fail).user('go').assistant({ tools: [test] }).results(fail);
    edited.user('go').assistant({ tools: [{ name: 'Edit', input: { file_path: '/a.ts' } }] }).results(10);
    edited.user('go').assistant({ tools: [test] }).results(fail);
    expect(await findings(edited)).toEqual([]);

    const ok = new ClaudeLog('o');
    ok.user('go').assistant({ tools: [test] }).results(fail).user('go').assistant({ tools: [test] }).results(100);
    ok.user('go').assistant({ tools: [test] }).results(fail).user('go').assistant({ tools: [test] }).results(fail);
    expect(await findings(ok)).toEqual([]);
  });

  it('counts parallel failures in one request as one attempt and keeps different inputs apart', async () => {
    const log = new ClaudeLog('p');
    const fetch = (url: string) => ({ name: 'WebFetch', input: { url } });
    log.user('go').assistant({ tools: [fetch('https://a'), fetch('https://a'), fetch('https://a')] }).results(fail, fail, fail);
    log.user('go').assistant({ tools: [fetch('https://b')] }).results(fail);
    log.user('go').assistant({ tools: [fetch('https://c')] }).results(fail);
    expect(await findings(log)).toEqual([]);
  });

  it('builds stable keys', () => {
    const call = (name: string, input: Record<string, unknown>) => ({ name, input }) as ToolCall;
    expect(retryKey(call('X', { b: 1, a: { d: 2, c: [1] } }))).toBe(retryKey(call('X', { a: { c: [1], d: 2 }, b: 1 })));
    expect(retryKey(call('Bash', { command: 'sleep 2; npm test' }))).toBe('Bash:npm test');
  });
});
