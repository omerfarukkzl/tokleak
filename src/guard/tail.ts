import { open } from 'node:fs/promises';

/** The state of a Claude Code session as of its last API response. */
export interface SessionTail {
  /** ISO timestamp of the last main-thread response. */
  lastResponseAt: string;
  model: string;
  /** Tokens the next request will send: the last request's input plus its output. */
  contextTokens: number;
  /** Cache lifetime the session writes with. */
  ttl: '5m' | '1h';
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Reads only the end of the file: transcripts can be tens of MB and hooks must be fast. */
async function readEnd(file: string, bytes: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // Drop the first (possibly partial) line unless we read from the start.
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } finally {
    await fh.close();
  }
}

/**
 * Finds the last main-thread response in a Claude Code transcript. Returns undefined when there
 * is none, or when the session was compacted or cleared after it (the next request is small).
 */
export async function readSessionTail(file: string, bytes = 4 * 1024 * 1024): Promise<SessionTail | undefined> {
  const lines = (await readEnd(file, bytes)).split('\n');
  let ttl: '5m' | '1h' | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line || line[0] !== '{') continue;
    let d: Obj;
    try {
      d = JSON.parse(line) as Obj;
    } catch {
      continue;
    }
    if (d.isCompactSummary === true || (d.type === 'system' && d.subtype === 'compact_boundary')) return undefined;
    if (d.type !== 'assistant' || d.isSidechain === true || typeof d.timestamp !== 'string') continue;
    const msg = obj(d.message);
    const u = obj(msg?.usage);
    if (!msg || !u || msg.model === '<synthetic>') continue;
    const cc = obj(u.cache_creation);
    if (num(cc?.ephemeral_1h_input_tokens) > 0) ttl = '1h';
    else if (!ttl && num(cc?.ephemeral_5m_input_tokens) > 0) ttl = '5m';
    if (!ttl) ttl = findTtl(lines, i) ?? '1h';
    return {
      lastResponseAt: d.timestamp,
      model: typeof msg.model === 'string' ? msg.model : 'unknown',
      contextTokens:
        num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens) + num(u.output_tokens),
      ttl,
    };
  }
  return undefined;
}

/** Looks further back for any cache write that shows the lifetime. Defaults to 1h (Claude Code's). */
function findTtl(lines: string[], from: number): '5m' | '1h' | undefined {
  for (let i = from - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('ephemeral_')) continue;
    if (/"ephemeral_1h_input_tokens":\s*[1-9]/.test(line)) return '1h';
    if (/"ephemeral_5m_input_tokens":\s*[1-9]/.test(line)) return '5m';
  }
  return undefined;
}
