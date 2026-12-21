import type { SessionFile } from './adapters/claude';
import { readJson, writeJson } from './guard/store';
import type { UsagePoint } from './usage';

/** What `usage` needs from one transcript file. */
export interface FileSummary {
  sessionId: string;
  project?: string;
  points: UsagePoint[];
}

interface CacheEntry extends FileSummary {
  mtimeMs: number;
}

/**
 * Summaries per file, parsing only files whose mtime changed since the last run. `usage` runs
 * every 30 s from the menu bar app; re-parsing a week of transcripts each time takes seconds.
 */
export async function cachedSummaries(
  files: SessionFile[],
  cacheFile: string,
  parse: (file: string, parentId?: string) => Promise<FileSummary>,
): Promise<Map<string, FileSummary>> {
  const raw = (await readJson(cacheFile).catch(() => undefined)) ?? {};
  const old = (raw.files && typeof raw.files === 'object' ? raw.files : {}) as Record<string, CacheEntry>;
  const next: Record<string, CacheEntry> = {};
  const out = new Map<string, FileSummary>();
  let changed = Object.keys(old).length !== files.length;
  for (const f of files) {
    let entry = old[f.file];
    if (!entry || entry.mtimeMs !== f.mtimeMs || !Array.isArray(entry.points)) {
      entry = { mtimeMs: f.mtimeMs, ...(await parse(f.file, f.parentId)) };
      changed = true;
    }
    next[f.file] = entry;
    const { mtimeMs: _, ...summary } = entry;
    out.set(f.file, summary);
  }
  if (changed) await writeJson(cacheFile, { version: 1, files: next }).catch(() => undefined);
  return out;
}
