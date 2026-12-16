import { describe, expect, it } from 'vitest';
import type { Finding } from '../src/detectors/types';
import type { ToolCall } from '../src/model';
import { commandHead, fileGlob, groupFindings, patternOf } from '../src/patterns';

const call = (name: string, input: Record<string, unknown>): ToolCall => ({
  id: 't', name, input, requestIndex: 0, resultChars: 0, resultTokens: 0, isError: false,
});

const finding = (pattern: string, usd: number, extra: Partial<Finding> = {}): Finding => ({
  detector: 'carry', sessionId: 's1', title: pattern, wastedTokens: usd * 1000, wastedUsd: usd,
  toolCallIds: ['t'], fix: `fix ${pattern}`, pattern, ...extra,
});

describe('commandHead', () => {
  it.each([
    ['npm test', 'npm test'],
    ['cd app && FOO=1 npm run test -- -u', 'npm run test'],
    ['git diff --stat | head', 'git diff'],
    ['python3 -m pytest -q', 'python -m pytest'],
    ['/usr/bin/grep -rn foo src', 'grep'],
    ['S=/tmp/x; cat "$S/report_2024.md"', 'print report_*.md'],
    ['sed -n 1,80p src/app.ts', 'print app.ts'],
    ['npm --version', 'npm'],
    ['export X=1\nls -la', 'ls'],
    ['cat', 'cat'],
  ])('%s → %s', (cmd, head) => expect(commandHead(cmd)).toBe(head));
});

describe('fileGlob and patternOf', () => {
  it('groups Windows reads by filename', () => {
    const path = 'C:\\Users\\me\\repo\\src\\app42.ts';
    expect(fileGlob(path)).toBe('app*.ts');
    expect(patternOf(call('Read', { file_path: path }))).toBe('Read: app*.ts');
  });
  it('replaces numbers and hashes', () => {
    expect(fileGlob('/a/b/run-2024-05-01.log')).toBe('run-*.log');
    expect(fileGlob('chunk.3f9a8b7c6d.js')).toBe('chunk.*.js');
  });
  it('builds keys per tool kind', () => {
    expect(patternOf(call('Bash', { command: 'npm test' }))).toBe('Bash: npm test');
    expect(patternOf(call('Read', { file_path: '/x/src/app.ts' }))).toBe('Read: app.ts');
    expect(patternOf(call('mcp__db__query', { path: '/x' }))).toBe('mcp__db__query');
    expect(patternOf(call('WebFetch', { url: 'https://x' }))).toBe('WebFetch');
  });
});

describe('groupFindings', () => {
  it('sums findings per pattern and keeps the costliest fix', () => {
    const groups = groupFindings([
      finding('Bash: npm test', 1, { sessionId: 'a' }),
      finding('Bash: npm test', 3, { sessionId: 'b', detector: 'huge-output', fix: 'big fix' }),
      finding('Bash: ls', 0.5),
    ]);
    expect(groups.map((g) => g.pattern)).toEqual(['Bash: npm test', 'Bash: ls']);
    expect(groups[0]).toMatchObject({ findings: 2, sessions: 2, wastedUsd: 4, fix: 'big fix', detectors: ['carry', 'huge-output'] });
  });

  it('merges file names that share a suffix and rolls up one-off files', () => {
    const groups = groupFindings([
      finding('Read: alpha_dump.md', 2),
      finding('Read: beta_dump.md', 2),
      finding('Read: utils.ts', 1),
      finding('Read: api.ts', 1),
      finding('Read: app.ts', 1.5),
      finding('Read: app.ts', 1.5),
    ]);
    expect(groups.map((g) => [g.pattern, g.findings])).toEqual([
      ['Read: *_dump.md', 2],
      ['Read: app.ts', 2],
      ['Read: *.ts', 2],
    ]);
  });

  it('drops USD when any finding has no price', () => {
    const { wastedUsd: _, ...unpriced } = finding('X', 1);
    const [g] = groupFindings([finding('X', 1), unpriced]);
    expect(g!.wastedUsd).toBeUndefined();
  });
});
