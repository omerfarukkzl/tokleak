import type { Session, ToolCall } from '../model';
import type { PriceBook } from '../pricing';

/** Tools that run a shell command in `input.command` (Claude Code, Codex). */
export const SHELL_TOOLS = new Set(['Bash', 'shell', 'exec', 'exec_command', 'local_shell']);

export type DetectorId = 'carry' | 'reread' | 'huge-output' | 'cache-miss' | 'retry-loop';

export interface Finding {
  detector: DetectorId;
  sessionId: string;
  /** One line, human readable. */
  title: string;
  /** Tokens that could have been avoided. */
  wastedTokens: number;
  /** Estimated USD for wastedTokens; undefined when the model has no known price. */
  wastedUsd?: number;
  /** Tool call(s) the finding points at. */
  toolCallIds: string[];
  /** Concrete change that would avoid it. */
  fix: string;
  /** For `carry`: how many later requests re-sent the result. */
  turns?: number;
  /** For findings about a request rather than a tool call (`cache-miss`). */
  requestId?: string;
  /** Kind of call, for grouping (`Bash: npm test`, `Read: *_dump.md`); set by `analyze`. */
  pattern?: string;
}

export interface DetectorOptions {
  /** Tool results at or above this many tokens are considered for `carry`. */
  carryMinTokens: number;
  /** What a trimmed output (head/tail/grep) would plausibly keep. */
  carryKeepTokens: number;
  /** Minimum avoidable carry before a `carry` finding is reported. */
  carryReportTokens: number;
  /** Tool results at or above this many tokens are `huge-output`. */
  hugeOutputTokens: number;
  /** Cached context lost in one request before a `cache-miss` is reported. */
  cacheMissMinTokens: number;
  /** What a /compact summary would plausibly keep when resuming after a break. */
  compactKeepTokens: number;
  /** Consecutive unchanged failures before a `retry-loop` is reported. */
  retryMinFailures: number;
}

export const DEFAULT_DETECTOR_OPTIONS: DetectorOptions = {
  carryMinTokens: 2_000,
  carryKeepTokens: 1_000,
  carryReportTokens: 50_000,
  hugeOutputTokens: 10_000,
  cacheMissMinTokens: 20_000,
  compactKeepTokens: 10_000,
  retryMinFailures: 3,
};

export interface DetectorContext {
  session: Session;
  prices: PriceBook;
  options: DetectorOptions;
  redact?: boolean;
}

export type Detector = (ctx: DetectorContext) => Finding[];

/** The model used most often in the session; used to price context re-sends. */
export function dominantModel(s: Session): string {
  const counts = new Map<string, number>();
  for (const r of s.requests) counts.set(r.model, (counts.get(r.model) ?? 0) + 1);
  let best = 'unknown';
  let n = -1;
  for (const [m, c] of counts) if (c > n) [best, n] = [m, c];
  return best;
}

/**
 * How many later requests re-send a tool result. It first enters request `requestIndex + 1`
 * and stays until the next compaction or the end of the session.
 */
export function turnsCarried(s: Session, call: ToolCall): number {
  const first = call.requestIndex + 1;
  const end = s.compactions.find((c) => c > call.requestIndex) ?? s.requests.length;
  let n = 0;
  for (let i = first + 1; i < end; i++) if (!s.requests[i]?.duplicate) n++;
  return n;
}

/** True when the call was copied from an earlier transcript (resumed or forked session). */
export const isCopied = (s: Session, call: ToolCall): boolean => s.requests[call.requestIndex]?.duplicate === true;

/** Shortens long paths to their last segments: `…/src/lib/app.ts`. */
export function shortenPath(p: string, max: number): string {
  if (p.length <= max || !/^[~/]|^[A-Za-z]:[\\/]/.test(p)) return p;
  const parts = p.split(/[\\/]/);
  let out = parts.pop() ?? p;
  while (parts.length && out.length + parts[parts.length - 1]!.length + 3 <= max) out = `${parts.pop()}/${out}`;
  return `…/${out}`;
}

/** Replaces a file path with its last segment (`…/app.ts`). */
export function redactPath(p: string): string {
  const cleaned = p.replace(/\s+/g, ' ').trim();
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 1) return cleaned;
  return `…/${parts.pop()!}`;
}

const REDACT_TWO_WORD = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'git', 'cargo', 'go', 'make', 'docker', 'kubectl', 'gh', 'uv', 'poetry', 'pip', 'dotnet', 'mvn', 'gradle', 'deno',
]);

/** Reduces a shell command to its executable/subcommand with arguments replaced by `…`. */
export function redactCommand(command: string): string {
  const trimmed = command.replace(/\s+/g, ' ').trim();
  const segs = trimmed.split(/&&|\|\||;|\n/).map((s) => s.trim()).filter((s) => s && !/^(cd|export|source|set|sleep)\b/.test(s));
  const strip = (seg: string) => seg.split('|')[0]!.trim().split(/\s+/).filter((w) => w && !/^\w+=/.test(w));
  const words = segs.map(strip).find((w) => w.length > 0) ?? strip(trimmed);
  const [first = '', second, third] = words;
  const bin = first.split(/[\\/]/).pop() ?? first;
  let head = bin;
  if (/^python\d?(\.\d+)?$/.test(bin) && second === '-m' && third) head = `python -m ${third}`;
  else if (REDACT_TWO_WORD.has(bin) && second && !second.startsWith('-')) {
    head = second === 'run' && third && !third.startsWith('-') ? `${bin} run ${third}` : `${bin} ${second}`;
  }
  if (!head) return '…';
  return trimmed === head ? head : `${head} …`;
}

/** Short label for a tool call: `Bash: npm test`, `Read: src/app.ts`. */
export function describeCall(call: ToolCall, max = 60, redact = false): string {
  const i = call.input;
  const pick = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : undefined);
  if (redact) {
    const command = pick('command') ?? pick('cmd');
    const file = pick('file_path') ?? pick('notebook_path') ?? pick('path');
    const secret = pick('pattern') ?? pick('url') ?? pick('query');
    const label = command ? redactCommand(command) : file ? redactPath(file) : secret ? '…' : undefined;
    if (!label) return call.name;
    return `${call.name}: ${label.length > max ? `${label.slice(0, max - 1)}…` : label}`;
  }
  const arg =
    pick('command') ?? pick('file_path') ?? pick('notebook_path') ?? pick('pattern') ?? pick('url') ?? pick('query') ?? pick('path');
  const oneLine = arg ? shortenPath(arg.replace(/\s+/g, ' ').trim(), max) : undefined;
  if (!oneLine) return call.name;
  return `${call.name}: ${oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine}`;
}

export const fmtTokens = (n: number): string =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
