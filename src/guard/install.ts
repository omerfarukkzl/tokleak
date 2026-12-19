import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupSet } from './store';
import { readJson, writeJson } from './store';
import { recordInstall } from '../gain';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** Claude Code hook events the guards use, with the tokleak sub-command and matcher for each. */
const HOOKS: { event: string; arg: string; matcher?: string }[] = [
  { event: 'SessionStart', arg: 'session-start', matcher: 'resume|compact' },
  { event: 'UserPromptSubmit', arg: 'user-prompt-submit' },
  { event: 'PreToolUse', arg: 'pre-tool-use', matcher: 'Read' },
  { event: 'PostToolUse', arg: 'post-tool-use', matcher: 'Bash|mcp__.*' },
  { event: 'PostToolUseFailure', arg: 'post-tool-use-failure', matcher: 'Bash' },
];

/** Number of hook events a complete install has. */
export const HOOK_COUNT = HOOKS.length;

/** True for hook commands tokleak wrote (any install method). */
export const isTokleakHookCommand = (cmd: unknown): boolean =>
  typeof cmd === 'string' && /tokleak/.test(cmd) && /\shook\s+(session-start|user-prompt-submit|pre-tool-use|post-tool-use|post-tool-use-failure)\b/.test(cmd);

export const isTokleakStatusline = (v: unknown): boolean =>
  isObj(v) && typeof v.command === 'string' && /tokleak/.test(v.command) && /\sstatusline\b/.test(v.command);

const quote = (s: string) => (/^[\w./@:-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);

/**
 * The command Claude Code runs to call tokleak. When running from the npx cache (which can be
 * cleaned) it uses a pinned `npx` call; otherwise the current node binary and script.
 */
export function defaultBaseCommand(version: string, script = process.argv[1], node = process.execPath): string {
  if (!script || /[\\/]_npx[\\/]/.test(script)) return `npx -y tokleak@${version}`;
  let path = script;
  try {
    path = realpathSync(script);
  } catch {
    // keep as given
  }
  return `${quote(node)} ${quote(path)}`;
}

export function settingsPath(scope: 'user' | 'project', claudeDir: string, cwd: string): string {
  return scope === 'user' ? join(claudeDir, 'settings.json') : join(cwd, '.claude', 'settings.json');
}

/** Removes tokleak's hook entries; drops matcher groups and events left empty. */
function stripHooks(settings: Obj): boolean {
  if (!isObj(settings.hooks)) return false;
  const hooks = settings.hooks;
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const g of groups) {
      if (!isObj(g) || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const inner = g.hooks.filter((h) => !(isObj(h) && isTokleakHookCommand(h.command)));
      if (inner.length !== g.hooks.length) changed = true;
      if (inner.length) kept.push({ ...g, hooks: inner });
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return changed;
}

export interface InstallOptions {
  base: string;
  /** Add the guard hooks (default true). */
  hooks?: boolean;
  statusline?: boolean;
  backups?: BackupSet;
}

export interface InstallResult {
  file: string;
  hooks: string[];
  statusline: 'added' | 'kept-existing' | 'skipped';
}

/** Adds the guard hooks (replacing older tokleak entries) and optionally the status line. */
export async function installGuards(file: string, opts: InstallOptions): Promise<InstallResult> {
  const settings = (await readJson(file)) ?? {};
  await opts.backups?.save(file);
  const addHooks = opts.hooks !== false;
  if (addHooks) stripHooks(settings);
  const hooks = isObj(settings.hooks) ? settings.hooks : {};
  if (addHooks) settings.hooks = hooks;
  for (const h of addHooks ? HOOKS : []) {
    const groups = Array.isArray(hooks[h.event]) ? (hooks[h.event] as unknown[]) : [];
    const entry = { type: 'command', command: `${opts.base} hook ${h.arg}`, timeout: 10 };
    groups.push(h.matcher ? { matcher: h.matcher, hooks: [entry] } : { hooks: [entry] });
    hooks[h.event] = groups;
  }
  let statusline: InstallResult['statusline'] = 'skipped';
  if (opts.statusline) {
    if (settings.statusLine === undefined || isTokleakStatusline(settings.statusLine)) {
      settings.statusLine = { type: 'command', command: `${opts.base} statusline` };
      statusline = 'added';
    } else statusline = 'kept-existing';
  }
  await writeJson(file, settings);
  if (addHooks) await recordInstall().catch(() => undefined);
  return { file, hooks: addHooks ? HOOKS.map((h) => h.event) : [], statusline };
}

/** Removes tokleak's hooks and status line. Returns false when there was nothing to remove. */
export async function uninstallGuards(file: string, backups?: BackupSet): Promise<boolean> {
  const settings = await readJson(file);
  if (!settings) return false;
  const copy = JSON.parse(JSON.stringify(settings)) as Obj;
  let changed = stripHooks(copy);
  if (isTokleakStatusline(copy.statusLine)) {
    delete copy.statusLine;
    changed = true;
  }
  if (!changed) return false;
  await backups?.save(file);
  await writeJson(file, copy);
  return true;
}

export interface GuardStatus {
  file: string;
  exists: boolean;
  hooks: string[];
  statusline: boolean;
  /** Other relevant settings, for doctor. */
  idleCompaction?: boolean;
  idleCompactMinTokens?: string;
}

export async function guardStatus(file: string): Promise<GuardStatus> {
  const settings = await readJson(file).catch(() => undefined);
  const status: GuardStatus = { file, exists: settings !== undefined, hooks: [], statusline: false };
  if (!settings) return status;
  if (isObj(settings.hooks)) {
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (!Array.isArray(groups)) continue;
      const found = groups.some((g) => isObj(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isObj(h) && isTokleakHookCommand(h.command)));
      if (found) status.hooks.push(event);
    }
  }
  status.statusline = isTokleakStatusline(settings.statusLine);
  if (typeof settings.idleCompaction === 'boolean') status.idleCompaction = settings.idleCompaction;
  const env = isObj(settings.env) ? settings.env : {};
  if (typeof env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS === 'string') status.idleCompactMinTokens = env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS;
  return status;
}

/** Sets `env.<key>` (and other top-level keys) in a settings file. */
export async function setSettings(file: string, patch: { env?: Record<string, string>; values?: Obj }, backups?: BackupSet): Promise<void> {
  const settings = (await readJson(file)) ?? {};
  await backups?.save(file);
  if (patch.env) settings.env = { ...(isObj(settings.env) ? settings.env : {}), ...patch.env };
  Object.assign(settings, patch.values ?? {});
  await writeJson(file, settings);
}
