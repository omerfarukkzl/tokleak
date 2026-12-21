import type { SessionFile } from './adapters/claude';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readJson } from './guard/store';
import type { UsagePoint } from './usage';

/** What `usage` needs from one transcript file. */
export interface FileSummary {
  sessionId: string;
  startedAt?: string;
  project?: string;
  points: UsagePoint[];
}

interface CacheEntry extends FileSummary {
  mtimeMs: number;
  size?: number;
}

/** Bumped when FileSummary changes shape, so old entries are parsed again. */
const VERSION = 2;

/** Compact and atomic: the file is large and rewritten whenever a transcript changes. */
async function save(file: string, files: Record<string, CacheEntry>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tokleak-tmp`;
  await writeFile(tmp, JSON.stringify({ version: VERSION, files }));
  await rename(tmp, file);
}

/**
 * Summaries per file, parsing only files whose mtime changed since the last run. `usage` runs
 * every 30 s from the menu bar app; re-parsing a week of transcripts each time takes seconds.
 */
export async function cachedSummaries(
  files: SessionFile[],
  cacheFile: string,
  parse: (file: string, parentId?: string) => Promise<FileSummary>,
  opts: { flushMs?: number } = {},
): Promise<Map<string, FileSummary>> {
  // A cold run over a week of transcripts can outlast the app's timeout; saving every couple of
  // seconds means a run that gets killed still leaves its progress for the next one.
  const flushMs = opts.flushMs ?? 2000;
  const raw = (await readJson(cacheFile).catch(() => undefined)) ?? {};
  const old = (raw.version === VERSION && raw.files && typeof raw.files === 'object' ? raw.files : {}) as Record<string, CacheEntry>;
  const next: Record<string, CacheEntry> = {};
  const out = new Map<string, FileSummary>();
  let changed = Object.keys(old).length !== files.length;
  let unsaved = false;
  let savedAt = Date.now();
  for (const f of files) {
    let entry = old[f.file];
    const stale = !entry || entry.mtimeMs !== f.mtimeMs || entry.size !== f.size || !Array.isArray(entry.points);
    if (stale) {
      const parsed = await parse(f.file, f.parentId).catch(async (e: unknown) => {
        // Keep what this run already parsed (and old entries not yet reached) before giving up.
        if (unsaved) await save(cacheFile, { ...old, ...next }).catch(() => undefined);
        throw e;
      });
      entry = { mtimeMs: f.mtimeMs, ...(f.size === undefined ? {} : { size: f.size }), ...parsed };
      changed = true;
      unsaved = true;
    }
    next[f.file] = entry!;
    const { mtimeMs: _m, size: _s, ...summary } = entry!;
    out.set(f.file, summary);
    if (unsaved && Date.now() - savedAt >= flushMs) {
      await save(cacheFile, { ...old, ...next }).catch(() => undefined);
      savedAt = Date.now();
      unsaved = false;
    }
  }
  if (changed) await save(cacheFile, next).catch(() => undefined);
  return out;
}
