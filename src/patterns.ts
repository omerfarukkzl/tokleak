import type { DetectorId, Finding } from './detectors/types';
import type { ToolCall } from './model';

/** Commands whose second word says what they do (`npm test`, `git diff`, `cargo build`). */
const TWO_WORD = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'git', 'cargo', 'go', 'make', 'docker', 'kubectl', 'gh', 'uv', 'poetry', 'pip', 'dotnet', 'mvn', 'gradle', 'deno',
]);
/** Commands that print a file: grouped by the file instead of the command. */
const FILE_PRINTERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'sed']);

/** File name with volatile parts (numbers, hashes, dates) replaced by `*`. */
export function fileGlob(path: string): string {
  const base = path.replace(/["'`]/g, '').split(/[\\/]/).filter(Boolean).pop() ?? path;
  return base.replace(/[0-9a-f]{8,}/gi, '*').replace(/\d+/g, '*').replace(/\*(?:[._-]?\*)+/g, '*');
}

/** First meaningful words of a shell command: `cd x && FOO=1 npm run test -- -u` → `npm run test`. */
export function commandHead(command: string): string {
  const last = command.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter((s) => s && !/^(cd|export|source|set|sleep)\b/.test(s));
  const strip = (seg: string) => seg.split('|')[0]!.trim().split(/\s+/).filter((w) => w && !/^\w+=/.test(w));
  // Skip segments that only set variables (`S=/tmp/x; cat "$S/a"`).
  const words = last.map(strip).find((w) => w.length > 0) ?? strip(command);
  const [first = '', second, third] = words;
  const bin = first.split('/').pop() ?? first;
  if (FILE_PRINTERS.has(bin)) {
    const file = words.slice(1).reverse().find((w) => !w.startsWith('-') && /[./]/.test(w));
    // cat/head/sed of a file are the same habit: printing a file through the shell.
    return file ? `print ${fileGlob(file)}` : bin;
  }
  if (/^python\d?(\.\d+)?$/.test(bin) && second === '-m' && third) return `python -m ${third}`;
  if (TWO_WORD.has(bin) && second && !second.startsWith('-')) {
    if (second === 'run' && third && !third.startsWith('-')) return `${bin} run ${third}`;
    return `${bin} ${second}`;
  }
  return bin;
}

/** Stable key for "the same kind of call": `Bash: npm test`, `Read: *_dump.md`, `mcp__db__query`. */
export function patternOf(call: ToolCall): string {
  const i = call.input;
  const str = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined);
  const command = str('command') ?? str('cmd');
  if (command) return `${call.name}: ${commandHead(command)}`;
  const file = str('file_path') ?? str('notebook_path') ?? str('path');
  if (file && !call.name.startsWith('mcp__')) return `${call.name}: ${fileGlob(file)}`;
  return call.name;
}

export interface Pattern {
  pattern: string;
  detectors: DetectorId[];
  findings: number;
  sessions: number;
  wastedTokens: number;
  wastedUsd?: number;
  /** Fix of the most expensive finding in the pattern. */
  fix: string;
}

/**
 * File patterns that differ only in their first part (`a_dump.md`, `b_dump.md`) are merged into
 * `*_dump.md` when at least two distinct files share the suffix.
 */
function mergeSuffixes(keys: string[]): Map<string, string> {
  const bySuffix = new Map<string, Set<string>>();
  const suffixOf = (k: string) => {
    const m = /^([^:]+): ([^\s/]+?)([_.-][^_.\s-][^\s]*\.\w+)$/.exec(k);
    return m && m[2] !== '*' ? `${m[1]}: *${m[3]}` : undefined;
  };
  for (const k of keys) {
    const s = suffixOf(k);
    if (s) bySuffix.set(s, (bySuffix.get(s) ?? new Set()).add(k));
  }
  const out = new Map<string, string>();
  for (const [suffix, members] of bySuffix) if (members.size >= 2) for (const m of members) out.set(m, suffix);
  return out;
}

/** One-off file patterns (`Read: utils.ts` seen once) roll up by extension: `Read: *.ts`. */
function rollUpOneOffs(counts: Map<string, number>, rename: Map<string, string>): void {
  for (const [key, n] of counts) {
    if (n > 1 || rename.has(key)) continue;
    const m = /^([^:]+): (?:(print) )?[^\s/]*?(\.\w+)$/.exec(key);
    if (m) rename.set(key, `${m[1]}: ${m[2] ? `${m[2]} ` : ''}*${m[3]}`);
  }
}

export function groupFindings(findings: Finding[]): Pattern[] {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.pattern ?? f.title, (counts.get(f.pattern ?? f.title) ?? 0) + 1);
  const rename = mergeSuffixes([...counts.keys()]);
  rollUpOneOffs(counts, rename);
  const groups = new Map<string, { p: Pattern; sessions: Set<string>; best: number; usdKnown: boolean }>();
  for (const f of findings) {
    const raw = f.pattern ?? f.title;
    const key = rename.get(raw) ?? raw;
    let g = groups.get(key);
    if (!g) {
      g = { p: { pattern: key, detectors: [], findings: 0, sessions: 0, wastedTokens: 0, fix: f.fix }, sessions: new Set(), best: -1, usdKnown: true };
      groups.set(key, g);
    }
    const cost = f.wastedUsd ?? f.wastedTokens;
    if (cost > g.best) [g.best, g.p.fix] = [cost, f.fix];
    if (!g.p.detectors.includes(f.detector)) g.p.detectors.push(f.detector);
    g.p.findings++;
    g.sessions.add(f.sessionId);
    g.p.wastedTokens += f.wastedTokens;
    if (f.wastedUsd === undefined) g.usdKnown = false;
    else g.p.wastedUsd = (g.p.wastedUsd ?? 0) + f.wastedUsd;
  }
  const out = [...groups.values()].map(({ p, sessions, usdKnown }) => {
    p.sessions = sessions.size;
    p.detectors.sort();
    if (!usdKnown) delete p.wastedUsd;
    return p;
  });
  return out.sort((a, b) => (b.wastedUsd ?? 0) - (a.wastedUsd ?? 0) || b.wastedTokens - a.wastedTokens);
}
