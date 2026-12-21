import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionFile } from '../src/adapters/claude';
import { cachedSummaries, type FileSummary } from '../src/usageCache';

const summary = (id: string, at: number): FileSummary => ({
  sessionId: id,
  project: 'demo',
  points: [{ at, model: 'claude-opus-5-5', usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0 } }],
});

describe('cachedSummaries', () => {
  it('parses each file once while its mtime stays the same', async () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), 'tokleak-uc-')), 'usage-cache.json');
    const files: SessionFile[] = [
      { file: '/p/a.jsonl', mtimeMs: 100 },
      { file: '/p/b.jsonl', mtimeMs: 200 },
    ];
    const parsed: string[] = [];
    const parse = async (f: string) => {
      parsed.push(f);
      return summary(f, 1);
    };
    const first = await cachedSummaries(files, cacheFile, parse);
    expect(first.get('/p/a.jsonl')?.sessionId).toBe('/p/a.jsonl');
    expect(parsed).toEqual(['/p/a.jsonl', '/p/b.jsonl']);

    parsed.length = 0;
    const second = await cachedSummaries([files[0]!, { file: '/p/b.jsonl', mtimeMs: 300 }], cacheFile, parse);
    expect(parsed).toEqual(['/p/b.jsonl']);
    expect(second.size).toBe(2);
    expect(second.get('/p/a.jsonl')?.points[0]?.at).toBe(1);
  });

  it('forgets files that are no longer listed', async () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), 'tokleak-uc-')), 'usage-cache.json');
    const parse = async (f: string) => summary(f, 1);
    await cachedSummaries([{ file: '/p/a.jsonl', mtimeMs: 1 }, { file: '/p/old.jsonl', mtimeMs: 1 }], cacheFile, parse);
    const parsed: string[] = [];
    const out = await cachedSummaries([{ file: '/p/a.jsonl', mtimeMs: 1 }], cacheFile, async (f) => {
      parsed.push(f);
      return summary(f, 1);
    });
    expect(parsed).toEqual([]);
    expect([...out.keys()]).toEqual(['/p/a.jsonl']);
  });

  it('starts over when the cache file is corrupt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tokleak-uc-'));
    const cacheFile = join(dir, 'usage-cache.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(cacheFile, '{not json');
    const out = await cachedSummaries([{ file: '/p/a.jsonl', mtimeMs: 1 }], cacheFile, async (f) => summary(f, 5));
    expect(out.get('/p/a.jsonl')?.points[0]?.at).toBe(5);
  });
});

describe('cachedSummaries progress and size', () => {
  it('keeps what it parsed when a run is cut short', async () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), 'tokleak-uc-')), 'usage-cache.json');
    const files: SessionFile[] = [1, 2, 3].map((n) => ({ file: `/p/${n}.jsonl`, mtimeMs: n }));
    await expect(
      cachedSummaries(files, cacheFile, async (f) => {
        if (f === '/p/3.jsonl') throw new Error('killed');
        return summary(f, 1);
      }, { flushMs: 0 }),
    ).rejects.toThrow('killed');
    const parsed: string[] = [];
    await cachedSummaries(files, cacheFile, async (f) => {
      parsed.push(f);
      return summary(f, 1);
    });
    expect(parsed).toEqual(['/p/3.jsonl']);
  });

  it('re-parses a file whose size changed at the same mtime', async () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), 'tokleak-uc-')), 'usage-cache.json');
    await cachedSummaries([{ file: '/p/a.jsonl', mtimeMs: 1, size: 10 }], cacheFile, async (f) => summary(f, 1));
    const parsed: string[] = [];
    await cachedSummaries([{ file: '/p/a.jsonl', mtimeMs: 1, size: 20 }], cacheFile, async (f) => {
      parsed.push(f);
      return summary(f, 1);
    });
    expect(parsed).toEqual(['/p/a.jsonl']);
  });

  it('writes the cache without indentation', async () => {
    const cacheFile = join(mkdtempSync(join(tmpdir(), 'tokleak-uc-')), 'usage-cache.json');
    await cachedSummaries([{ file: '/p/a.jsonl', mtimeMs: 1 }], cacheFile, async (f) => summary(f, 1));
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(cacheFile, 'utf8')).not.toContain('\n  ');
  });
});
