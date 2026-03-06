---
name: skill-researcher
description: Analyze and compare OpenClaw skills within a category. Use when the user wants a deep comparison of existing skills (feature matrix, pros/cons, architectural patterns) and a recommendation for a new best‑of‑breed skill design. Triggers on requests like “compare YouTube skills” or “research skills for video transcripts”.
compatibility:
  tools:
    - clawhub
    - find-skills
    - agent-browser (optional for web lookups)
---

# Skill Researcher

A tool for deep analysis and comparison of OpenClaw skills in a given category. It produces a structured report (Markdown + JSON) that highlights feature differences, architectural patterns, strengths/weaknesses, and gap analysis, and then recommends a new skill design that combines the best aspects.

## When to use

- “Compare all YouTube research skills”
- “What skills exist for video transcription and how do they differ?”
- “Analyze the search skills and propose a better one”
- “Deep dive into skills for X and tell me which is best”

## How it works (high‑level)

1. **Discovery**: Query ClawHub for skills in the target category (optionally filter by license, recent updates).
2. **Manifest parsing**: Extract commands, dependencies, inputs/outputs, config, permissions from each skill’s SKILL.md (and _meta.json if present).
3. **Optional source inspection**: If the user wants deeper analysis, temporarily install each skill to inspect its structure (modularity, tests, error handling).
4. **Comparison engine**: Build a feature matrix, assign simple quality scores, note pros/cons per skill.
5. **Pattern mining & gap analysis**: Identify common architectures and missing features.
6. **Recommendation**: Propose a new skill design with sample skeleton and effort estimate.
7. **Output**: Write `report.md` (and `report.json`) to the current working directory.

## Commands

The skill supports a single command:

```
skill-researcher compare <category> [--limit N] [--install] [--output-format json|markdown]
```

- `<category>`: The topical category to research (e.g., `youtube`, `search`, `video`, `transcript`).
- `--limit N`: Number of top skills to include (default: 10).
- `--install`: Perform source inspection by temporarily installing each skill (slower but deeper insights). Default: off.
- `--output-format`: `markdown` (default) or `json`.

Example:
```
skill-researcher compare youtube --limit 8 --install --output-format markdown
```

## Implementation notes

- Discovery uses `clawhub search <category> --json` if available; otherwise falls back to reading ClawHub’s web listing (using `agent-browser`).
- Manifest parsing reads `SKILL.md` YAML frontmatter and body to derive:
  - `name`, `description`, `version`
  - `commands` (CLI names and flags)
  - `dependencies` (binaries, API keys, services)
  - `inputs` / `outputs` (data formats, streaming)
  - `configSchema` (env vars, default models)
  - `permissions` (required tool profiles)
- Source inspection (when `--install` is used):
  - `clawhub install <skill>` into a temporary workspace.
  - Analyze directory layout (`src/`, `bin/`, `tests/`, `scripts/`, `templates/`).
  - Score code quality based on presence of tests and modular separation.
- The script is written in Node.js (no native deps) and respects `prompt-injection-guard` for any external-facing inputs.
- Outputs:
  - `report.md`: Human‑readable markdown with overview, comparison table, skill details, patterns, gap analysis, and recommended skill spec.
  - `report.json`: Machine‑readable mirror of the same data.

## Dependencies

- Node.js (>=18)
- Packages: `axios`, `js-yaml`, `front-matter` (or built‑in parsing), `glob` (optional). These should be declared in a `package.json` if the skill is packaged.
- `clawhub` CLI available in PATH for installation/discovery.
- Optional: `agent-browser` for web scraping if `clawhub search` is unavailable.

## Output structure (Markdown)

```markdown
# Skill Research Report: <category>

## Overview
- Skills analyzed: N
- Date: YYYY-MM-DD

## Comparison Table
| Skill | Commands | Dependencies | Output Formats | Quality Score |
|-------|----------|--------------|----------------|---------------|
| ...   | ...      | ...          | ...            | ...           |

## Skill Details
### <skill-a>
- Description: ...
- Commands: ...
- Dependencies: ...
- Strengths: ...
- Weaknesses: ...
- Quality score: X/10

... (repeat per skill)

## Architectural Patterns Observed
- ...
- ...

## Gap Analysis
Missing features that would improve the category:
1. ...
2. ...

## Recommended New Skill
- Name: ...
- Proposed commands: ...
- Architecture: ...
- Dependencies: ...
- Implementation effort: low/medium/high
- Sample skeleton: ...
```

## Packaging

This skill should be packaged with `skill-creator` when complete, using the standard layout:
```
skill-researcher/
├── SKILL.md
├── scripts/
│   └── index.js      # main entry
├── package.json      # deps
└── README.md (optional)
```

## Future improvements

- Cache ClawHub results to reduce API calls.
- Add `--format html` for a pretty standalone page.
- Integrate with `find-skills` to include local-only skills.
- Add automatic PR generation to suggest improvements to skill authors.
