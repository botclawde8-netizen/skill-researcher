# skill-researcher

Deep analysis and comparison of OpenClaw skills within a category. Produces a feature matrix, pros/cons per skill, architectural patterns, gap analysis, and a recommended new skill design.

## Usage

```
skill-researcher compare <category> [--limit N] [--install] [--output-format json|markdown]
```

Examples:

```
skill-researcher compare youtube --limit 5 --output-format markdown
skill-researcher compare search --limit 10 --install --output-format json
```

Outputs: `skill-research-report-<category>.md` (or `.json`) in the current working directory.

## Implementation

- Node.js script at `scripts/index.js`
- Dependencies: `axios`, `js-yaml`, `front-matter`
- Discovery: uses `clawhub search` if available; falls back to scanning locally installed skills.
- Manifest parsing: reads `SKILL.md` (YAML frontmatter) to extract commands, dependencies, inputs/outputs, etc.
- Optional source inspection (`--install`): temporarily installs each skill to inspect its structure and produce a code quality score.
- Report includes comparison table, detailed skill entries, observed patterns, gap analysis, and recommended new skill spec.

## Notes

- The skill itself is not yet registered with OpenClaw’s agent system; you can run it directly via `node scripts/index.js ...` until it’s packaged and installed as an agent skill.
- The `--install` flag requires `clawhub` to be in PATH and may take a few minutes per skill.
