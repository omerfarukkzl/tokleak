import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Report } from './analyze';
import { DEFAULT_DETECTOR_OPTIONS, fmtTokens, type Finding } from './detectors/types';
import { HOOK_COUNT, installGuards, setSettings, type GuardStatus } from './guard/install';
import type { BackupSet } from './guard/store';

export const RULES_BEGIN = '<!-- tokleak:begin -->';
export const RULES_END = '<!-- tokleak:end -->';

export interface Prescription {
  id: 'resume-guard' | 'idle-compact' | 'idle-compaction-on' | 'statusline' | 'rules' | 'model-switch' | 'codex-config';
  title: string;
  /** What in the user's own sessions led to this, with the cost. */
  evidence: string;
  /** The change, in one line. */
  change: string;
  /** Applies the change; absent for advice that tokleak cannot apply. */
  apply?: (backups: BackupSet) => Promise<void>;
}

export interface DoctorInput {
  report: Report;
  /** Status of the user's Claude Code settings file. */
  settings: GuardStatus;
  /** Command prefix for hooks and the status line (see defaultBaseCommand). */
  base: string;
  /** Instruction files to write rules into: CLAUDE.md, and AGENTS.md when Codex is used. */
  claudeRules: string;
  codexRules?: string;
  days: number;
}

const sum = (fs: Finding[]) => fs.reduce((a, f) => a + (f.wastedUsd ?? 0), 0);
const usd = (n: number) => `$${n < 10 ? n.toFixed(2) : Math.round(n).toLocaleString('en-US')}`;
const SHELL = /^(Bash|shell|exec|exec_command|local_shell):/;
/** Patterns cheaper than this are not worth a rule. */
const MIN_USD = 1;

interface Rule {
  label: string;
  text: string;
  findings: Finding[];
}

function rulesFor(report: Report): Rule[] {
  const f = report.findings;
  const rules: Rule[] = [
    {
      label: 'long shell output',
      text: 'Keep command output short: use quiet flags (`--silent`, `-q`, `--reporter=dot`) and pipe long output through `tail -n 50` or `grep` instead of printing all of it.',
      findings: f.filter((x) => (x.detector === 'carry' || x.detector === 'huge-output') && SHELL.test(x.pattern ?? '')),
    },
    {
      label: 'retry loops',
      text: 'If a command fails twice with the same error, do not run it again unchanged: read the error, change the approach, or ask.',
      findings: f.filter((x) => x.detector === 'retry-loop'),
    },
    {
      label: 're-reads',
      text: 'Do not re-read a file already read in this session unless it changed; for large files read a range (offset/limit) or grep first.',
      findings: f.filter((x) => x.detector === 'reread'),
    },
  ];
  return rules.filter((r) => sum(r.findings) >= MIN_USD);
}

/** Text of the tokleak block for CLAUDE.md / AGENTS.md. */
export function rulesBlock(rules: string[]): string {
  return [RULES_BEGIN, '## Token hygiene (added by `tokleak doctor`)', '', ...rules.map((r) => `- ${r}`), RULES_END].join('\n');
}

/** Puts the block between the tokleak markers, replacing an earlier one, or appends it. */
export function upsertBlock(text: string, block: string): string {
  const start = text.indexOf(RULES_BEGIN);
  const end = text.indexOf(RULES_END);
  if (start !== -1 && end > start) return text.slice(0, start) + block + text.slice(end + RULES_END.length);
  const sep = text.length === 0 ? '' : text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${sep}${block}\n`;
}

async function writeRules(file: string, rules: string[], backups: BackupSet): Promise<void> {
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch {
    // new file
  }
  await backups.save(file);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, upsertBlock(text, rulesBlock(rules)));
}

/** Maps what the report found to concrete changes, most expensive first. */
export function prescribe(input: DoctorInput): Prescription[] {
  const { report, settings, base } = input;
  const out: { p: Prescription; usd: number }[] = [];
  const breaks = report.findings.filter((f) => f.pattern === 'Cache: resumed after a break');
  const breakUsd = sum(breaks);
  const settingsFile = settings.file;

  // Waste the tool guards (G3 trim, G4 re-read, G5 retry) act on, in Claude Code sessions.
  const claudeIds = new Set(report.sessions.filter((s) => s.agent === 'claude-code').map((s) => s.id));
  const toolFindings = report.findings.filter(
    (f) => claudeIds.has(f.sessionId) && (f.detector === 'huge-output' || f.detector === 'reread' || f.detector === 'retry-loop'),
  );
  const toolUsd = sum(toolFindings);
  if ((breaks.length || toolUsd >= MIN_USD) && settings.hooks.length < HOOK_COUNT) {
    const parts: string[] = [];
    if (breaks.length) parts.push(`${breaks.length} prompts after a break re-wrote the whole context (${usd(breakUsd)})`);
    if (toolUsd >= MIN_USD) parts.push(`long outputs, re-reads and retry loops cost ${usd(toolUsd)}`);
    out.push({
      usd: breakUsd + toolUsd * 0.5,
      p: {
        id: 'resume-guard',
        title: settings.hooks.length ? "Update tokleak's guards" : "Install tokleak's guards",
        evidence: `In ${input.days} days: ${parts.join('; ')}.`,
        change:
          `Add tokleak's hooks to ${settingsFile}: hold the first prompt after the cache expired (with its cost), ` +
          'trim long tool outputs (full text kept in a file), stop unchanged re-reads and flag repeated failures.',
        apply: async (b) => {
          await installGuards(settingsFile, { base, backups: b });
        },
      },
    });
  }

  if (breaks.length && settings.idleCompaction === false) {
    out.push({
      usd: breakUsd * 0.5,
      p: {
        id: 'idle-compaction-on',
        title: 'Turn idle compaction back on',
        evidence: '`idleCompaction` is off, so long idle sessions are never compacted before the cache expires.',
        change: `Set "idleCompaction": true in ${settingsFile}.`,
        apply: (b) => setSettings(settingsFile, { values: { idleCompaction: true } }, b),
      },
    });
  }

  // Claude Code only compacts idle sessions of 200k+ tokens by default; smaller ones rebuild in full.
  const keep = DEFAULT_DETECTOR_OPTIONS.compactKeepTokens;
  const small = breaks.filter((f) => f.wastedTokens + keep < 200_000);
  if (small.length && settings.idleCompaction !== false && settings.idleCompactMinTokens === undefined) {
    out.push({
      usd: sum(small) * 0.5,
      p: {
        id: 'idle-compact',
        title: 'Let idle compaction cover smaller sessions',
        evidence: `${small.length} of those rebuilds had under 200k tokens of context (${usd(sum(small))}); Claude Code only compacts idle sessions from 200k up.`,
        change: `Set env CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS=100000 in ${settingsFile} (100k is the lowest allowed).`,
        apply: (b) => setSettings(settingsFile, { env: { CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '100000' } }, b),
      },
    });
  }

  const cacheUsd = sum(report.findings.filter((f) => f.detector === 'cache-miss'));
  if (!settings.statusline && cacheUsd >= MIN_USD) {
    out.push({
      usd: cacheUsd * 0.1,
      p: {
        id: 'statusline',
        title: 'Show context size and cache time left in the status line',
        evidence: `Cache rebuilds cost ${usd(cacheUsd)}; seeing "cache 4m" before stepping away is the cheapest fix.`,
        change: `Set statusLine to \`${base} statusline\` in ${settingsFile} (an existing status line is kept).`,
        apply: async (b) => {
          await installGuards(settingsFile, { base, hooks: false, statusline: true, backups: b });
        },
      },
    });
  }

  const rules = rulesFor(report);
  if (rules.length) {
    const files = [input.claudeRules, ...(input.codexRules ? [input.codexRules] : [])];
    const rulesUsd = rules.reduce((a, r) => a + sum(r.findings), 0);
    out.push({
      usd: rulesUsd,
      p: {
        id: 'rules',
        title: `Add ${rules.length} agent rule${rules.length > 1 ? 's' : ''} for the waste patterns found`,
        evidence: rules.map((r) => `${r.label} ${usd(sum(r.findings))}`).join(', '),
        change: `Write a tokleak block into ${files.join(' and ')} (between ${RULES_BEGIN} markers, so it can be updated or removed).`,
        apply: async (b) => {
          for (const file of files) await writeRules(file, rules.map((r) => r.text), b);
        },
      },
    });
  }

  const switches = report.findings.filter((f) => f.pattern === 'Cache: model switch');
  if (sum(switches) >= MIN_USD) {
    out.push({
      usd: sum(switches),
      p: {
        id: 'model-switch',
        title: 'Pick the model when a session starts',
        evidence: `${switches.length} model switches re-wrote the cache (${usd(sum(switches))}).`,
        change: 'Caches are per model. Choose the model at the start, or /compact before switching (habit, nothing to apply).',
      },
    });
  }

  const codexTokens = report.findings
    .filter((f) => (f.detector === 'carry' || f.detector === 'huge-output') && report.sessions.some((s) => s.id === f.sessionId && s.agent === 'codex'))
    .reduce((a, f) => a + f.wastedTokens, 0);
  if (codexTokens >= 200_000) {
    out.push({
      usd: 0,
      p: {
        id: 'codex-config',
        title: 'Cap tool output in Codex',
        evidence: `Large tool outputs in Codex sessions added ${fmtTokens(codexTokens)} avoidable tokens.`,
        change: 'In ~/.codex/config.toml set `tool_output_token_limit = 10000` (edit by hand; tokleak does not write TOML).',
      },
    });
  }

  return out.sort((a, b) => b.usd - a.usd).map((x) => x.p);
}

export function renderDoctor(items: Prescription[], input: Pick<DoctorInput, 'days' | 'report'>): string {
  const lines: string[] = [];
  const t = input.report.totals;
  lines.push(
    `tokleak doctor: ${t.sessions} sessions in the last ${input.days} days` +
      (t.wastedUsd !== undefined ? `, ${usd(t.wastedUsd)} avoidable` : '') +
      '\n',
  );
  if (!items.length) {
    lines.push('Nothing to prescribe: no waste pattern is big enough to change your setup for.\n');
    return lines.join('\n');
  }
  items.forEach((p, i) => {
    lines.push(`${i + 1}. ${p.title}${p.apply ? '' : '  (advice)'}`);
    lines.push(`   Why:    ${p.evidence}`);
    lines.push(`   Change: ${p.change}`);
    lines.push('');
  });
  const n = items.filter((p) => p.apply).length;
  if (n) lines.push(`Run \`tokleak doctor --apply\` to make the ${n} change${n > 1 ? 's' : ''} above. Files are backed up first; \`tokleak doctor --undo\` restores them.`);
  return `${lines.join('\n')}\n`;
}
