import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { discoverClaudeSessions, encodeProjectDir, parseClaudeSession } from '../src/adapters/claude';
import { ClaudeLog } from './helpers/claudeLog';

describe('claude adapter', () => {
  it('encodes the drive and separators of a Windows project directory', () => {
    expect(encodeProjectDir('C:\\Users\\me\\repo')).toBe('C--Users-me-repo');
  });

  it('dedupes usage of a response split over several lines', async () => {
    const { file } = new ClaudeLog()
      .user('hi')
      .assistant({ cacheRead: 500, tools: [{ name: 'Read', input: { file_path: '/a.ts' } }, { name: 'Bash', input: { command: 'ls' } }] })
      .results(400, 40)
      .assistant({ cacheRead: 900 })
      .write();
    const s = await parseClaudeSession(file);
    expect(s.requests).toHaveLength(2);
    expect(s.requests[0]!.usage).toEqual({ input: 10, output: 50, cacheRead: 500, cacheWrite: 100 });
    expect(s.toolCalls.map((c) => [c.name, c.requestIndex, c.resultChars, c.resultTokens])).toEqual([
      ['Read', 0, 400, 100],
      ['Bash', 0, 40, 10],
    ]);
    expect(s.project).toBe('/work/demo');
    expect(s.id).toBe('sess-1');
  });

  it('records compactions, errors, and skips synthetic and sidechain lines', async () => {
    const log = new ClaudeLog()
      .user('a')
      .assistant({ tools: [{ name: 'Bash', input: { command: 'false' } }] })
      .results({ chars: 8, isError: true })
      .assistant()
      .compact()
      .assistant()
      .raw({ type: 'assistant', isSidechain: true, message: { id: 'side', model: 'x', usage: { input_tokens: 5 } } })
      .raw({ type: 'assistant', message: { id: 'syn', model: '<synthetic>', usage: { input_tokens: 5 } } })
      .raw('{not json')
      .raw({ type: 'custom-title', customTitle: 'Fix login' });
    const s = await parseClaudeSession(log.write().file);
    expect(s.requests).toHaveLength(3);
    expect(s.compactions).toEqual([2]);
    expect(s.toolCalls[0]!.isError).toBe(true);
    expect(s.title).toBe('Fix login');
  });

  it('counts image results and array text content', async () => {
    const log = new ClaudeLog().assistant({ tools: [{ name: 'Read', input: { file_path: '/p.png' } }] });
    log.raw({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: log.lastToolIds[0], content: [{ type: 'text', text: 'abcd' }, { type: 'image', source: {} }] }] } });
    const s = await parseClaudeSession(log.write().file);
    expect(s.toolCalls[0]!.resultChars).toBe(4 + 1600 * 4);
  });

  it('discovers sessions and subagents, filters by cwd and time', async () => {
    const { root, file } = new ClaudeLog('main', '/work/demo').user('x').assistant().write();
    new ClaudeLog('other', '/work/other').user('x').assistant().write(root);
    const subDir = join(root, 'projects', encodeProjectDir('/work/demo'), 'main', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'agent-1.jsonl'), new ClaudeLog('main').assistant().toString());

    const all = await discoverClaudeSessions(root);
    expect(all).toHaveLength(3);
    const demo = await discoverClaudeSessions(root, { cwd: '/work/demo' });
    expect(demo.map((f) => f.parentId ?? 'main').sort()).toEqual(['main', 'main']);
    expect(demo.some((f) => f.file === file)).toBe(true);
    expect(await discoverClaudeSessions(root, { sinceMs: Date.now() + 60_000 })).toEqual([]);
    expect(await discoverClaudeSessions(join(root, 'missing'))).toEqual([]);

    const sub = await parseClaudeSession(demo.find((f) => f.parentId)!.file, 'main');
    expect(sub.parentId).toBe('main');
  });
});
