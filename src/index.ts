export { analyze, DETECTORS, type Report, type SessionSummary, type AnalyzeOptions } from './analyze';
export { parseClaudeSession, discoverClaudeSessions, claudeHome, encodeProjectDir } from './adapters/claude';
export { parseCodexSession, discoverCodexSessions, codexHome } from './adapters/codex';
export { PriceBook, DEFAULT_PRICES, type Price } from './pricing';
export { renderTerminal } from './report/terminal';
export type { Finding, DetectorId, DetectorOptions } from './detectors/types';
export type { Session, ToolCall, ModelRequest, Usage, AgentKind } from './model';
export { groupFindings, patternOf, commandHead, fileGlob, type Pattern } from './patterns';
export { guardGains, compareWindows, renderGain, type GainReport, type GuardGain, type Comparison } from './gain';
