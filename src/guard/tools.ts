import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fmtTokens } from '../detectors/types';
import { estimateTokens } from '../model';
import { pathKey } from '../paths';
import type { HookResult } from './hook';
import {
  appendEvent,
  clearKeys,
  dropKey,
  getKey,
  keyDir,
  loadConfig,
  putKey,
  type TrimGuardConfig,
} from './store';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const ERROR_LINE = /error|fail|exception|panic|traceback|fatal|denied|not found/i;
/** Lines longer than this are cut, so one minified line cannot defeat the trim. */
const MAX_LINE = 400;
/** Line-based trimming keeps at most this many characters overall. */
const MAX_KEPT_CHARS = 12_000;

export interface TrimResult {
  text: string;
  totalLines: number;
  keptLines: number;
  errorLines: number;
}

const cutLine = (l: string) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)} … [${l.length - MAX_LINE} more chars]` : l);

/**
 * Keeps the first and last lines plus lines from the middle that look like errors. Never drops an
 * error line in favour of a plain one. Returns undefined when trimming would not save much.
 */
export function trimText(text: string, cfg: Pick<TrimGuardConfig, 'headLines' | 'tailLines' | 'maxErrorLines'>): TrimResult | undefined {
  const lines = text.split('\n');
  const n = lines.length;
  const out: string[] = [];
  let kept = 0;
  let errors = 0;
  if (n > cfg.headLines + cfg.tailLines) {
    const headEnd = cfg.headLines;
    const tailStart = n - cfg.tailLines;
    out.push(...lines.slice(0, headEnd).map(cutLine));
    kept += headEnd;
    let gap = 0;
    for (let i = headEnd; i < tailStart; i++) {
      const l = lines[i]!;
      if (errors < cfg.maxErrorLines && ERROR_LINE.test(l)) {
        if (gap) out.push(`… [${gap} lines omitted]`);
        gap = 0;
        out.push(cutLine(l));
        errors++;
        kept++;
      } else gap++;
    }
    if (gap) out.push(`… [${gap} lines omitted]`);
    out.push(...lines.slice(tailStart).map(cutLine));
    kept += cfg.tailLines;
  } else {
    out.push(text); // few lines: keep them whole, the character fallback below cuts the middle
    kept = n;
  }
  let result = out.join('\n');
  if (result.length > MAX_KEPT_CHARS) {
    // Few, very long lines (minified JSON, a single log line): fall back to characters.
    const half = MAX_KEPT_CHARS / 2;
    result = `${result.slice(0, half)}\n… [${result.length - MAX_KEPT_CHARS} chars omitted]\n${result.slice(-half)}`;
  }
  if (result.length > text.length * 0.6) return undefined;
  return { text: result, totalLines: n, keptLines: kept, errorLines: errors };
}

export interface ToolHookContext {
  home: string;
  now: number;
}

/** Old saved outputs are removed after this long. */
const OUT_TTL_MS = 7 * 86400_000;

async function saveFullOutput(home: string, id: string, text: string, now: number): Promise<string> {
  const dir = join(home, 'out');
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.txt`);
  await writeFile(file, text);
  if (now % 20 === 0) await pruneOutputs(dir, now); // now and then, so hooks stay fast
  return file;
}

export async function pruneOutputs(dir: string, now: number): Promise<number> {
  let removed = 0;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const file = join(dir, name);
    const s = await stat(file).catch(() => undefined);
    if (s && now - s.mtimeMs > OUT_TTL_MS) {
      await rm(file, { force: true });
      removed++;
    }
  }
  return removed;
}

const note = (what: string, file: string, r: TrimResult, before: number, after: number) =>
  `[tokleak trimmed this ${what}: kept the first and last lines${r.errorLines ? ` and ${r.errorLines} error lines` : ''} of ${r.totalLines} lines ` +
  `(~${fmtTokens(before)} → ~${fmtTokens(after)} tokens). Full output: ${file} — grep or Read that file if you need more.]`;

/** Text of an MCP tool result: a string or an array of content blocks. */
function mcpText(resp: unknown): string | undefined {
  if (typeof resp === 'string') return resp;
  if (!Array.isArray(resp)) return undefined;
  const parts: string[] = [];
  for (const b of resp) {
    if (!isObj(b)) return undefined;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type !== 'text') return undefined; // images and resources: leave the result alone
  }
  return parts.join('\n');
}

/** G3: long tool output is replaced by its head, tail and error lines; the full text is saved. */
async function trimOutput(sessionId: string, input: Obj, ctx: ToolHookContext): Promise<HookResult> {
  const cfg = (await loadConfig(ctx.home)).guards.trim;
  if (!cfg.enabled) return undefined;
  const tool = str(input.tool_name) ?? '';
  const resp = input.tool_response;
  const id = str(input.tool_use_id) ?? `${sessionId}-${ctx.now}`;

  if (tool === 'Bash') {
    if (!isObj(resp) || resp.isImage === true || resp.persistedOutputPath !== undefined) return undefined; // Claude Code already saved it
    const stdout = str(resp.stdout) ?? '';
    const stderr = str(resp.stderr) ?? '';
    const before = estimateTokens(stdout.length + stderr.length);
    if (before < cfg.minTokens) return undefined;
    const t = trimText(stdout, cfg);
    const e = trimText(stderr, cfg);
    if (!t && !e) return undefined;
    const file = await saveFullOutput(ctx.home, id, stderr ? `${stdout}\n--- stderr ---\n${stderr}` : stdout, ctx.now);
    const newOut = t?.text ?? stdout;
    const newErr = e?.text ?? stderr;
    const after = estimateTokens(newOut.length + newErr.length);
    const head = note('output', file, t ?? e!, before, after);
    await logTrim(sessionId, tool, before - after, file, ctx);
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...resp, stdout: `${head}\n${newOut}`, stderr: newErr } } };
  }

  if (tool.startsWith('mcp__')) {
    const text = mcpText(resp);
    if (text === undefined) return undefined;
    const before = estimateTokens(text.length);
    if (before < cfg.minTokens) return undefined;
    const t = trimText(text, cfg);
    if (!t) return undefined;
    const file = await saveFullOutput(ctx.home, id, text, ctx.now);
    const after = estimateTokens(t.text.length);
    const body = `${note('MCP result', file, t, before, after)}\n${t.text}`;
    await logTrim(sessionId, tool, before - after, file, ctx);
    const updated = typeof resp === 'string' ? body : [{ type: 'text', text: body }];
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: updated } };
  }
  return undefined;
}

async function logTrim(sessionId: string, tool: string, saved: number, file: string, ctx: ToolHookContext) {
  await appendEvent({ ts: new Date(ctx.now).toISOString(), guard: 'trim', action: 'trim', sessionId, tokens: saved, tool, detail: file }, ctx.home);
}

/** Subagents have their own context, so reads and failures are tracked per agent. */
const agentOf = (input: Obj) => str(input.agent_id) ?? 'main';

interface ReadRecord {
  mtimeMs: number;
  size: number;
  at: number;
  /** Set once a re-read was denied; the next identical read is allowed (the copy may be gone). */
  denied?: boolean;
}

function readKey(input: Obj): { path: string; key: string } | undefined {
  const ti = isObj(input.tool_input) ? input.tool_input : {};
  const path = str(ti.file_path);
  if (!path) return undefined;
  return { path, key: `${agentOf(input)}|${pathKey(path)}#${String(ti.offset ?? '')}:${String(ti.limit ?? '')}` };
}

const fmtAgo = (ms: number) => (ms >= 7200_000 ? `${Math.round(ms / 3600_000)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);

/** G4: deny reading an unchanged file (same range) that is still in this context. */
async function preRead(sessionId: string, input: Obj, ctx: ToolHookContext): Promise<HookResult> {
  const cfg = (await loadConfig(ctx.home)).guards.reread;
  if (!cfg.enabled) return undefined;
  const k = readKey(input);
  if (!k) return undefined;
  const s = await stat(k.path).catch(() => undefined);
  if (!s || !s.isFile()) return undefined;
  const dir = keyDir(ctx.home, sessionId, 'reads');
  const prev = await getKey<ReadRecord>(dir, k.key);
  const fresh: ReadRecord = { mtimeMs: s.mtimeMs, size: s.size, at: ctx.now };
  const unchanged = prev && prev.mtimeMs === s.mtimeMs && prev.size === s.size;
  if (!unchanged || prev.denied) {
    await putKey(dir, k.key, fresh);
    return undefined;
  }
  const ti = isObj(input.tool_input) ? input.tool_input : {};
  const limit = num(ti.limit);
  const tokens = estimateTokens(limit !== undefined ? Math.min(s.size, limit * 80) : s.size);
  if (tokens < cfg.minTokens) return undefined;
  await putKey(dir, k.key, { ...prev, denied: true });
  await appendEvent({ ts: new Date(ctx.now).toISOString(), guard: 'reread', action: 'deny', sessionId, tokens, tool: 'Read', detail: k.path }, ctx.home);
  const reason =
    `tokleak: ${k.path} has not changed since you read it ${fmtAgo(ctx.now - prev.at)} ago (same range, ~${fmtTokens(tokens)} tokens), ` +
    'so its content is already in this conversation. Use that copy. If it is no longer in your context, read it again: the next read is allowed.';
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

const commandKey = (input: Obj): string | undefined => {
  const ti = isObj(input.tool_input) ? input.tool_input : {};
  const cmd = str(ti.command);
  return cmd ? `${agentOf(input)}|${cmd.trim().replace(/\s+/g, ' ')}` : undefined;
};

/** G5: the same command failing again and again. */
async function onFailure(sessionId: string, input: Obj, ctx: ToolHookContext): Promise<HookResult> {
  if (input.tool_name !== 'Bash' || input.is_interrupt === true) return undefined;
  const cfg = (await loadConfig(ctx.home)).guards.retry;
  if (!cfg.enabled) return undefined;
  const key = commandKey(input);
  if (!key) return undefined;
  const dir = keyDir(ctx.home, sessionId, 'fails');
  const count = ((await getKey<{ count: number }>(dir, key))?.count ?? 0) + 1;
  await putKey(dir, key, { count });
  if (count % Math.max(2, cfg.failures) !== 0) return undefined;
  const cmd = key.slice(key.indexOf('|') + 1);
  await appendEvent(
    { ts: new Date(ctx.now).toISOString(), guard: 'retry', action: 'context', sessionId, tokens: estimateTokens((str(input.error) ?? '').length), tool: 'Bash', detail: cmd.slice(0, 200) },
    ctx.home,
  );
  const context =
    `tokleak: this exact command has failed ${count} times in this session. Do not run it again unchanged: ` +
    'read the error, change the approach (different command, flags or fix first), or ask the user.';
  return { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: context } };
}

export async function preToolUse(sessionId: string, input: Obj, ctx: ToolHookContext): Promise<HookResult> {
  return input.tool_name === 'Read' ? preRead(sessionId, input, ctx) : undefined;
}

export async function postToolUse(sessionId: string, input: Obj, ctx: ToolHookContext): Promise<HookResult> {
  if (input.tool_name === 'Bash') {
    const key = commandKey(input);
    if (key) await dropKey(keyDir(ctx.home, sessionId, 'fails'), key); // it worked: reset the count
  }
  return trimOutput(sessionId, input, ctx);
}

export async function postToolUseFailure(sessionId: string, input: Obj, ctx: ToolHookContext): Promise<HookResult> {
  return onFailure(sessionId, input, ctx);
}

/** After compaction earlier reads are no longer in context. */
export async function resetReads(sessionId: string, home: string): Promise<void> {
  await clearKeys(keyDir(home, sessionId, 'reads'));
}
