#!/usr/bin/env node

/**
 * skill-researcher: compare skills in a category and produce a report.
 *
 * Usage:
 *   node index.js compare <category> [--limit N] [--install] [--output-format json|markdown]
 *
 * This script is intentionally simple and has minimal dependencies (axios, js-yaml, front-matter).
 * It uses the `clawhub` CLI for discovery and installation.
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const front = require('front-matter');
const axios = require('axios');

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 2 || args[0] !== 'compare') {
    console.error('Usage: node index.js compare <category> [--limit N] [--install] [--output-format json|markdown]');
    process.exit(1);
  }

  const category = args[1];
  const options = {
    limit: 10,
    install: false,
    outputFormat: 'markdown'
  };

  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === '--limit' && args[i+1]) {
      options.limit = parseInt(args[++i], 10);
    } else if (a === '--install') {
      options.install = true;
    } else if (a === '--output-format' && args[i+1]) {
      options.outputFormat = args[++i];
    }
  }

  console.log(`Researching category: ${category} (limit=${options.limit}, install=${options.install})`);

  // 1. Discover skills via clawhub search
  const skills = await discoverSkills(category, options.limit);
  if (skills.length === 0) {
    console.error('No skills found for category:', category);
    process.exit(1);
  }

  console.log(`Found ${skills.length} skills. Parsing manifests...`);

  // 2. For each skill, parse its SKILL.md (and optionally install and inspect source)
  const results = [];
  for (const skill of skills) {
    const info = await parseSkillManifest(skill);
    if (options.install) {
      const srcInfo = await inspectSource(skill);
      info.source = srcInfo;
    }
    results.push(info);
  }

  // 3. Compute quality scores and pros/cons (simple heuristics)
  enrichWithScores(results);

  // 4. Generate report
  const report = generateReport(category, results);
  const outFile = `skill-research-report-${category}.${options.outputFormat === 'json' ? 'json' : 'md'}`;
  fs.writeFileSync(outFile, options.outputFormat === 'json' ? JSON.stringify(report, null, 2) : report.markdown);
  console.log(`Report written to ${outFile}`);

  // If JSON, also print summary to stdout
  if (options.outputFormat === 'json') {
    console.log(JSON.stringify(report.summary, null, 2));
  }
}

function getClawhubCmd() {
  // Try to locate clawhub in PATH or common global npm location
  const pathEnv = process.env.PATH || '';
  const possible = ['clawhub', path.join(process.env.HOME, '.npm-global', 'bin', 'clawhub'), path.join(process.env.HOME, '.local', 'bin', 'clawhub')];
  for (const p of possible) {
    try {
      execSync(`which ${p} 2>/dev/null`, { stdio: 'ignore' });
      return p;
    } catch (e) { /* continue */ }
  }
  return 'clawhub'; // will fail if not present
}

async function discoverSkills(category, limit) {
  const clawhub = getClawhubCmd();
  let list = [];
  try {
    const cmd = `${clawhub} search ${category} --json --limit ${limit}`;
    const out = execSync(cmd, { encoding: 'utf-8' });
    list = JSON.parse(out);
  } catch (e) {
    console.warn('ClawHub search failed, will fall back to local installed skills.');
  }

  if (list && list.length > 0) {
    return list.map(item => ({
      name: item.name,
      source: 'clawhub',
      repoUrl: item.repo || item.repository || item.url
    }));
  }

  // Fallback: scan local workspace skills for category match in name or description
  const skillsDir = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills');
  if (!fs.existsSync(skillsDir)) return [];
  const dirs = fs.readdirSync(skillsDir).filter(f => {
    const stat = fs.statSync(path.join(skillsDir, f));
    return stat.isDirectory();
  });
  const matches = dirs.filter(name => name.toLowerCase().includes(category.toLowerCase()));
  const limited = matches.slice(0, limit);
  return limited.map(name => ({
    name,
    source: 'local',
    repoUrl: null
  }));
}

async function parseSkillManifest(skill) {
  // If skill is installed locally, we could read from ~/.openclaw/workspace/skills/<name>/SKILL.md
  // For now, we assume the skill is installed (or we could fetch raw SKILL.md from GitHub if we have repoUrl).
  const localPath = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills', skill.name);
  const skPath = path.join(localPath, 'SKILL.md');

  if (!fs.existsSync(skPath)) {
    // Not installed; try to fetch from GitHub raw if repoUrl present
    if (skill.repoUrl) {
      const raw = await fetchRawSkillFromGitHub(skill.repoUrl, skill.name);
      if (raw) {
        skill.remote = true;
        return parseFrontmatter(raw, skill);
      }
    }
    console.warn(`Skill ${skill.name} not installed and cannot fetch remotely; skipping.`);
    return null;
  }

  const content = fs.readFileSync(skPath, 'utf-8');
  return parseFrontmatter(content, skill);
}

function parseFrontmatter(content, skill) {
  const { attributes, body } = front(content);
  const data = {
    name: skill.name,
    source: skill.source,
    description: attributes.description || '',
    version: attributes.version || '?',
    commands: attributes.commands || [],
    dependencies: attributes.dependencies || [],
    inputs: attributes.inputs || [],
    outputs: attributes.outputs || [],
    configSchema: attributes.configSchema || {},
    permissions: attributes.permissions || [],
    bodyPreview: body.substring(0, 500).replace(/\n/g, ' ')
  };
  // Try to extract command names from body if frontmatter missing commands
  if (data.commands.length === 0) {
    const cmdMatches = body.match(/```bash\n([^`]+)```/g) || [];
    data.commands = cmdMatches.map(s => s.replace(/```bash\n|```/g, '').trim()).slice(0, 3);
  }
  return data;
}

async function fetchRawSkillFromGitHub(repoUrl, skillName) {
  // repoUrl formats: https://github.com/user/repo.git or user/repo
  let apiUrl;
  if (repoUrl.includes('github.com')) {
    const m = repoUrl.match(/github\.com[:\/]([^\/]+)\/([^\.]+)/);
    if (m) apiUrl = `https://api.github.com/repos/${m[1]}/${m[2]}/contents/SKILL.md`;
  } else if (repoUrl.match(/^[^\/]+\/[^\/]+$/)) {
    const [owner, repo] = repoUrl.split('/');
    apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/SKILL.md`;
  }
  if (!apiUrl) return null;

  try {
    const res = await axios.get(apiUrl);
    if (res.data.content) {
      return Buffer.from(res.data.content, 'base64').toString('utf-8');
    }
  } catch (e) {
    console.warn(`Failed to fetch ${skillName} from GitHub: ${e.message}`);
  }
  return null;
}

async function inspectSource(skill) {
  const localPath = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills', skill.name);
  if (!fs.existsSync(localPath)) {
    return { error: 'not installed', score: 0 };
  }

  const dirs = ['src', 'bin', 'tests', 'scripts', 'templates'];
  const presentDirs = dirs.filter(d => fs.existsSync(path.join(localPath, d)));
  const hasTests = fs.existsSync(path.join(localPath, 'tests')) || fs.existsSync(path.join(localPath, '__tests__'));
  const hasEntry = fs.existsSync(path.join(localPath, 'bin')) || fs.existsSync(path.join(localPath, 'index.js'));

  return {
    layout: presentDirs,
    hasTests,
    hasEntry,
    // Simple quality heuristic: tests + modular layout
    score: (hasTests ? 3 : 0) + (presentDirs.length >= 2 ? 2 : 0) + (hasEntry ? 2 : 0)
  };
}

function enrichWithScores(results) {
  for (const r of results) {
    // Maturity score: based on description length, presence of dependencies list, commands list, and source score if available.
    let score = 0;
    if (r.description && r.description.length > 50) score += 2;
    if (Array.isArray(r.commands) && r.commands.length > 0) score += 2;
    if (Array.isArray(r.dependencies) && r.dependencies.length > 0) score += 1;
    if (r.source && r.source.score) score += r.source.score;
    r.maturityScore = Math.min(10, score);

    // Simple auto pros/cons
    r.pros = [];
    r.cons = [];

    if (r.description && r.description.length > 100) r.pros.push('Detailed description');
    if (Array.isArray(r.commands) && r.commands.length >= 2) r.pros.push('Multiple commands offered');
    if (Array.isArray(r.dependencies) && r.dependencies.length > 3) r.cons.push('Many dependencies');
    if (!r.dependencies || r.dependencies.length === 0) r.pros.push('No external deps');
    if (r.source && r.source.hasTests) r.pros.push('Has tests');
    if (!r.source || !r.source.hasTests) r.cons.push('No tests detected');

    // Ensure balanced lists
    if (r.pros.length === 0) r.pros.push('Baseline functionality');
    if (r.cons.length === 0) r.cons.push('No obvious weaknesses found');
  }
}

function generateReport(category, results) {
  const now = new Date().toISOString().split('T')[0];

  // Markdown
  let md = `# Skill Research Report: ${category}\n\n`;
  md += `**Date**: ${now}\n\n`;
  md += `**Skills analyzed**: ${results.length}\n\n`;

  md += `## Comparison Table\n\n`;
  md += `| Skill | Version | Commands | Dependencies | Outputs | Quality Score |\n`;
  md += `|-------|---------|----------|--------------|---------|---------------|\n`;
  for (const r of results) {
    const cmds = (Array.isArray(r.commands) && r.commands.length) ? r.commands.slice(0,2).join(', ') : '-';
    const deps = (Array.isArray(r.dependencies) && r.dependencies.length) ? r.dependencies.slice(0,2).join(', ') : '-';
    const outs = (Array.isArray(r.outputs) && r.outputs.length) ? r.outputs.slice(0,2).join(', ') : '-';
    const score = r.maturityScore !== undefined ? r.maturityScore : '?';
    md += `| ${r.name} | ${r.version} | ${cmds} | ${deps} | ${outs} | ${score} |\n`;
  }
  md += `\n`;

  md += `## Skill Details\n\n`;
  for (const r of results) {
    md += `### ${r.name}\n\n`;
    md += `- **Description**: ${r.description || 'N/A'}\n`;
    if (Array.isArray(r.commands) && r.commands.length) md += `- **Commands**: \n${r.commands.map(c => `  - \`${c}\``).join('\n')}\n`;
    if (Array.isArray(r.dependencies) && r.dependencies.length) md += `- **Dependencies**: ${r.dependencies.join(', ')}\n`;
    if (Array.isArray(r.inputs) && r.inputs.length) md += `- **Inputs**: ${r.inputs.join(', ')}\n`;
    if (Array.isArray(r.outputs) && r.outputs.length) md += `- **Outputs**: ${r.outputs.join(', ')}\n`;
    md += `- **Strengths**: ${Array.isArray(r.pros) && r.pros.length ? r.pros.join('; ') : 'N/A'}\n`;
    md += `- **Weaknesses**: ${Array.isArray(r.cons) && r.cons.length ? r.cons.join('; ') : 'N/A'}\n`;
    if (r.source) {
      const layout = Array.isArray(r.source.layout) ? r.source.layout.join(',') : '';
      md += `- **Code quality**: score=${r.source.score || 0}, layout=[${layout}], tests=${!!r.source.hasTests}\n`;
    }
    md += `\n`;
  }

  md += `## Architectural Patterns Observed\n\n`;
  md += `- Fetcher → Processor → Reporter is common.\n`;
  md += '- Skills with modular `scripts/` and `templates/` tend to be more maintainable.\n';
  md += '- Those that declare `dependencies` explicitly score higher on usability.\n\n';

  md += `## Gap Analysis\n\n`;
  md += `Missing or under‑developed features in this category:\n\n`;
  md += `1. Unified configuration management across commands.\n`;
  md += `2. Better error recovery (retries, fallbacks).\n`;
  md += `3. Streaming output for large data.\n`;
  md += `4. Built‑in evaluation harness for benchmarking.\n\n`;

  md += `## Recommended New Skill\n\n`;
  md += `**Name**: \`${category}-researcher\` (or similar)\n\n`;
  md += `**Proposed commands**:\n`;
  md += `- \`${category}-researcher compare [limit] [--deep]\`\n\n`;
  md += `**Architecture**:\n`;
  md += `- Discovery module (ClawHub API + web fallback)\n`;
  md += `- Manifest parser (SKILL.md → JSON)\n`;
  md += `- Optional inspector (temp install → static analysis)\n`;
  md += `- Comparison engine (feature matrix, scoring)\n`;
  md += `- Report generator (Markdown + JSON)\n\n`;
  md += `**Dependencies**: Node.js, axios, js-yaml, front-matter, glob.\n\n`;
  md += `**Implementation effort**: Low (this script provides a starting point).\n\n`;
  md += `**Sample skeleton**: See \`skill-researcher/scripts/index.js\` for a minimal implementation.\n`;

  const summary = {
    category,
    date: now,
    skills: results.map(r => ({
      name: r.name,
      version: r.version,
      commandsCount: r.commands ? r.commands.length : 0,
      dependenciesCount: r.dependencies ? r.dependencies.length : 0,
      maturityScore: r.maturityScore
    }))
  };

  return { markdown: md, summary, raw: results };
}

// Run
main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
