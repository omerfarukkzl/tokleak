import type { ToolCall } from '../model';
import { describeCall, dominantModel, fmtTokens, isCopied, SHELL_TOOLS, turnsCarried, type Detector, type Finding } from './types';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const CAT = /^\s*cat\s+(["']?)([^\s|;&<>"']+)\1\s*$/;

// Transcripts can use either separator for the same drive path, even on a Unix host.
const readPath = (path: string) => /^[A-Za-z]:[\\/]/.test(path) ? path.replace(/\\/g, '/') : path;

const pathOf = (c: ToolCall): string | undefined => {
  const v = c.input.file_path ?? c.input.notebook_path;
  return typeof v === 'string' ? readPath(v) : undefined;
};

/** Returns a key identifying exactly what was read, or undefined if the call is not a file read. */
function readKey(c: ToolCall): { path: string; key: string } | undefined {
  if (c.isError) return undefined;
  if (c.name === 'Read') {
    const path = pathOf(c);
    if (!path) return undefined;
    return { path, key: `${path}#${String(c.input.offset ?? '')}:${String(c.input.limit ?? '')}` };
  }
  if (SHELL_TOOLS.has(c.name) && typeof c.input.command === 'string') {
    const m = CAT.exec(c.input.command);
    if (m) {
      const path = readPath(m[2]!);
      return { path, key: `${path}#:` };
    }
  }
  return undefined;
}

/**
 * Redundant reads: the same file (and range) read again while the earlier copy is still in
 * context and the file was not edited in between.
 */
export const rereadDetector: Detector = ({ session, prices }) => {
  const model = dominantModel(session);
  const calls = [...session.toolCalls].sort((a, b) => a.requestIndex - b.requestIndex);
  const lastRead = new Map<string, ToolCall>();
  const findings: Finding[] = [];

  for (const c of calls) {
    if (EDIT_TOOLS.has(c.name)) {
      const p = pathOf(c);
      if (p) for (const k of [...lastRead.keys()]) if (k.startsWith(`${p}#`)) lastRead.delete(k);
      continue;
    }
    const r = readKey(c);
    if (!r) continue;
    const prev = lastRead.get(r.key);
    const compactedSince = prev && session.compactions.some((x) => x > prev.requestIndex && x <= c.requestIndex);
    if (prev && !compactedSince && c.resultTokens > 0 && !isCopied(session, c)) {
      const wasted = c.resultTokens * (1 + turnsCarried(session, c));
      const f: Finding = {
        detector: 'reread',
        sessionId: session.id,
        title: `${describeCall(c)} read again unchanged (${fmtTokens(c.resultTokens)} tok)`,
        wastedTokens: wasted,
        toolCallIds: [prev.id, c.id],
        fix: 'The file is still in context; refer back to it, or note the needed lines instead of re-reading.',
      };
      const usd = prices.carryCost(model, wasted);
      if (usd !== undefined) f.wastedUsd = usd;
      findings.push(f);
    }
    lastRead.set(r.key, c);
  }
  return findings;
};
