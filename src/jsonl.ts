import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

/** Streams a JSONL file line by line; malformed lines are skipped (logs may be mid-write). */
export async function* readJsonl(file: string): AsyncGenerator<Record<string, unknown>> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line || line[0] !== '{') continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) yield v as Record<string, unknown>;
    } catch {
      // partial or corrupt line
    }
  }
}
