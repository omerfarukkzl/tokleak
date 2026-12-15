# Contributing

Thanks for helping! Issues and PRs can be in English or Turkish.

```bash
git clone https://github.com/omerfarukkzl/tokleak.git
cd tokleak
npm install
npm test
npm run build && node dist/cli.js --all
```

| Command | |
|---|---|
| `npm test` / `npm run coverage` | tests (CI requires ≥90% lines) |
| `npm run typecheck` | strict TypeScript |
| `npm run build` | bundles `dist/` |

## Project layout

- `src/adapters/`: one file per agent; each turns a transcript into a `Session` (`src/model.ts`).
- `src/detectors/`: each detector takes a `Session` and returns `Finding[]`.
- `src/analyze.ts`: runs detectors, dedupes copied history and merges findings.
- `test/helpers/claudeLog.ts`: builds synthetic transcripts for tests.

## Adding a detector

1. Add `src/detectors/<name>.ts` exporting a `Detector`.
2. Register it in `DETECTORS` (`src/analyze.ts`) and add its id to `DetectorId`.
3. Give every finding a concrete `fix`, and make sure its waste is not already counted by another detector.
4. Add tests with `ClaudeLog`; document it in the README table.

## Adding an agent

Write an adapter that produces `Session` objects and add a synthetic fixture for its format.

## Rules

- **Never commit real transcripts.** They contain code, paths and secrets. Use `ClaudeLog` or hand-written synthetic lines.
- No network access at runtime; no runtime dependencies without discussion.
- Add a line under **Unreleased** in `CHANGELOG.md`.
