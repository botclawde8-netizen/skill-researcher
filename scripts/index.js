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

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';

async function summarizeCapabilities(info) {
  if (!OPENROUTER_API_KEY) return null;
  const prompt = `Skill name: ${info.name}
Description: ${info.description || 'N/A'}
Commands: ${info.commands && info.commands.length ? info.commands.join('\n') : 'None'}

Provide a concise 2-3 sentence summary focusing on: domain, primary inputs/outputs, and unique features. Avoid marketing fluff.`;
  try {
    const resp = await axios.post('https://openrouter.ai/api/v1/chat/completions', {
      model: process.env.SUMMARIZE_MODEL || 'openrouter/anthropic/claude-3-haiku',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 150,
      temperature: 0.5
    }, {
      headers: {
        'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
        'HTTP-Referer': 'https://openclaw.ai',
        'X-Title': 'Skill Researcher'
      }
    });
    const choice = resp.data.choices && resp.data.choices[0];
    return (choice && choice.message && choice.message.content) ? choice.message.content.trim() : null;
  } catch (e) {
    console.warn(`OpenRouter summarization failed for ${info.name}: ${e.message}`);
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length < 2 || args[0] !== 'compare') {
    console.error('Usage: node index.js compare <category> [--limit N] [--install] [--cleanup] [--output-format json|markdown]');
    process.exit(1);
  }

  const category = args[1];
  const options = {
    limit: 10,
    install: false,
    cleanup: false,
    outputFormat: 'markdown'
  };

  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === '--limit' && args[i+1]) {
      options.limit = parseInt(args[++i], 10);
    } else if (a === '--install') {
      options.install = true;
    } else if (a === '--cleanup') {
      options.cleanup = true;
    } else if (a === '--output-format' && args[i+1]) {
      options.outputFormat = args[++i];
    }
  }

  console.log(`Researching category: ${category} (limit=${options.limit}, install=${options.install}, cleanup=${options.cleanup})`);

  const installedNow = []; // track skills installed during this run for later cleanup

  // 1. Discover skills via ClawHub API (or CLI fallback)
  let skills = await discoverSkills(category, options.limit);
  if (skills.length === 0) {
    console.error('No skills found for category:', category);
    process.exit(1);
  }

  // 2. For each skill, fetch SKILL.md (locally if installed, else remote via GitHub) to check relevance
  console.log('Checking relevance before installation...');
  const relevant = [];
  for (const skill of skills) {
    let content = null;
    const localPath = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills', skill.name);
    const skPath = path.join(localPath, 'SKILL.md');

    if (fs.existsSync(skPath)) {
      content = fs.readFileSync(skPath, 'utf-8');
    } else if (skill.repoUrl) {
      content = await fetchSkillContentFromGitHub(skill);
    }

    if (!content) {
      console.warn(`Could not read SKILL.md for ${skill.name}; will install if needed for deeper analysis.`);
      // If we can't assess relevance, only include if we plan to install anyway
      if (options.install) {
        // Install now then read
        const clawhub = getClawhubCmd();
        try {
          execSync(`${clawhub} install ${skill.name}`, { stdio: 'inherit', timeout: 120000 });
          skill._installedThisRun = true; // mark for later cleanup
          const installedPath = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills', skill.name);
          const installedSk = path.join(installedPath, 'SKILL.md');
          if (fs.existsSync(installedSk)) {
            content = fs.readFileSync(installedSk, 'utf-8');
          }
        } catch (e) {
          console.warn(`Failed to install ${skill.name}: ${e.message}`);
        }
      } else {
        continue; // skip
      }
    }

    // Quick parse for description
    let attributes;
    try {
      const parsed = front(content);
      attributes = parsed.attributes || {};
    } catch (e) {
      console.warn(`Failed to parse SKILL.md for ${skill.name}: ${e.message}`);
      attributes = {};
    }
    const description = (attributes.description || '') + ' ' + (skill.summary || '') + ' ' + (skill.tags ? Object.keys(skill.tags).join(' ') : '');
    if (!isYouTubeRelevantText(description)) {
      console.log(`Skill ${skill.name} not YouTube-relevant; skipping.`);
      // Optionally uninstall if we installed it just to check (tracking for later cleanup also)
      if (options.install && options.cleanup) {
        try {
          execSync(`${getClawhubCmd()} uninstall ${skill.name} --yes`, { stdio: 'ignore' });
        } catch (e) {}
      }
      continue;
    }

    // Relevant: add to list with raw content for full parsing later
    skill._raw = content;
    relevant.push(skill);
    // If we installed this skill during this run, remember for cleanup
    if (skill._installedThisRun) {
      installedNow.push(skill.name);
    }
  }

  if (relevant.length === 0) {
    console.log('No YouTube-relevant skills found. Report will include gap analysis and recommendation only.');
  } else {
    console.log(`Found ${relevant.length} relevant skills. Parsing...`);
  }

  // 3. Parse manifests (use already-read content if available)
  const results = [];
  for (const skill of relevant) {
    const info = await parseSkillManifest(skill, skill._raw);
    delete skill._raw;
    if (!info) continue;
    // LLM capability summary (if OPENROUTER_API_KEY set)
    if (OPENROUTER_API_KEY) {
      try {
        info.capabilitySummary = await summarizeCapabilities(info);
      } catch (e) {
        console.warn(`Summarization failed for ${info.name}: ${e.message}`);
      }
    }
    if (options.install) {
      const srcInfo = inspectSource(skill);
      info.source = srcInfo;
    }
    results.push(info);
  }

  if (results.length === 0) {
    console.log('No YouTube-relevant skills found. Report will include gap analysis and recommendation only.');
    // Continue with empty results to generate a report
  }

  // 4. Enrich
  enrichWithScores(results);

  // 5. Generate report
  const report = generateReport(category, results);
  const outFile = `skill-research-report-${category}.${options.outputFormat === 'json' ? 'json' : 'md'}`;
  fs.writeFileSync(outFile, options.outputFormat === 'json' ? JSON.stringify(report, null, 2) : report.markdown);
  console.log(`Report written to ${outFile}`);

  // 6. Cleanup if requested: uninstall only those we installed during this run
  if (options.cleanup && options.install && installedNow.length > 0) {
    const clawhub = getClawhubCmd();
    for (const name of installedNow) {
      try {
        execSync(`${clawhub} uninstall ${name} --yes`, { stdio: 'inherit' });
        console.log(`Uninstalled ${name}`);
      } catch (e) {
        console.warn(`Failed to uninstall ${name}: ${e.message}`);
      }
    }
  }

  // Summary to stdout for JSON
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

function isYouTubeRelevantText(text) {
  const lower = text.toLowerCase();
  // Must explicitly mention youtube or yt
  if (!/youtube\.com|youtu\.be|\byoutube\b|\byt\b/i.test(lower)) {
    return false;
  }
  // And should include at least one YouTube-specific capability or entity
  const capabilityTerms = ['transcript', 'caption', 'thumbnail', 'comments', 'channel', 'playlist', 'shorts', 'live', 'vlog', 'subtitle', 'metadata', 'analytics', 'upload', 'video id'];
  return capabilityTerms.some(term => lower.includes(term));
}

async function discoverSkills(category, limit) {
  // Primary: ClawHub API
  try {
    const apiUrl = `https://clawhub.com/api/v1/skills?search=${encodeURIComponent(category)}&limit=${limit}`;
    const res = await axios.get(apiUrl, { timeout: 8000 });
    const data = res.data;
    const items = data.items || data;
    if (Array.isArray(items) && items.length > 0) {
      return items.map(item => ({
        name: item.slug || item.displayName || item.name || 'Unnamed',
        source: 'clawhub-api',
        repoUrl: item.repository || item.url || `https://clawhub.com/skill/${item.slug}`,
        summary: item.summary || '',
        tags: item.tags || {},
        stats: item.stats || {}
      }));
    }
  } catch (e) {
    console.warn('ClawHub API fetch failed:', e.message);
  }

  // Fallback: try CLI (even if it prints non‑JSON, we’ll handle)
  const clawhub = getClawhubCmd();
  try {
    const cmd = `${clawhub} search ${category} --json --limit ${limit}`;
    const out = execSync(cmd, { encoding: 'utf-8' });
    const list = JSON.parse(out);
    if (Array.isArray(list) && list.length > 0) {
      return list.map(item => ({
        name: item.name || 'Unnamed',
        source: 'clawhub-cli',
        repoUrl: item.repo || item.repository || item.url
      }));
    }
  } catch (e) {
    console.warn('CLI search failed.');
  }

  // Last resort: scan local installed skills
  const skillsDir = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills');
  if (!fs.existsSync(skillsDir)) return [];
  const dirs = fs.readdirSync(skillsDir).filter(f => {
    try {
      const stat = fs.statSync(path.join(skillsDir, f));
      return stat.isDirectory();
    } catch { return false; }
  });
  const matches = dirs.filter(name => name.toLowerCase().includes(category.toLowerCase()));
  const limited = matches.slice(0, limit);
  return limited.map(name => ({
    name: name,
    source: 'local',
    repoUrl: null
  }));
}

async function fetchSkillContentFromGitHub(skill) {
  if (!skill.repoUrl) return null;
  let apiUrl = null;
  if (skill.repoUrl.includes('github.com')) {
    const m = skill.repoUrl.match(/github\.com[:\/]([^\/]+)\/([^\.\/]+)/);
    if (m) apiUrl = `https://api.github.com/repos/${m[1]}/${m[2]}/contents/SKILL.md`;
  } else if (/^[^\/]+\/[^\/]+$/.test(skill.repoUrl)) {
    const [owner, repo] = skill.repoUrl.split('/');
    apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/SKILL.md`;
  }
  if (!apiUrl) return null;
  try {
    const res = await axios.get(apiUrl, { timeout: 8000 });
    if (res.data && res.data.content) {
      return Buffer.from(res.data.content, 'base64').toString('utf-8');
    }
  } catch (e) {
    console.warn(`GitHub fetch failed for ${skill.name}: ${e.message}`);
  }
  return null;
}

async function parseSkillManifest(skill, rawContent) {
  // If rawContent provided, use it; else read from local FS
  let content = rawContent;
  if (!content) {
    const localPath = path.join(process.env.HOME, '.openclaw', 'workspace', 'skills', skill.name);
    const skPath = path.join(localPath, 'SKILL.md');
    if (fs.existsSync(skPath)) {
      content = fs.readFileSync(skPath, 'utf-8');
    }
  }
  if (!content) {
    // Try remote fetch if allowed (may be slow)
    if (skill.repoUrl) {
      content = await fetchSkillContentFromGitHub(skill);
    }
  }
  if (!content) return null;

  const info = parseFrontmatter(content, skill);
  // Preserve repoUrl for later
  info.repoUrl = skill.repoUrl || null;
  return info;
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
  // Extract commands from body bash blocks if frontmatter missing or sparse
  if (!Array.isArray(data.commands) || data.commands.length === 0) {
    const codeBlocks = body.match(/```(?:bash|sh)\n([\s\S]*?)```/g) || [];
    data.commands = codeBlocks.map(block => block.replace(/```(?:bash|sh)\n|```/g, '').trim()).slice(0, 5);
  }
  // Deduplicate and trim command lines (take first line of each multi-line)
  data.commands = [...new Set(data.commands.map(c => c.split('\n')[0].trim()))].filter(Boolean);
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

  // Markdown with proper hierarchy
  let md = `# Skill Research Report: ${category}\n\n`;
  md += `*Generated on ${now}*\n\n`;
  md += `## Overview\n\n`;
  md += `- **Skills analyzed**: ${results.length}\n`;
  md += `- **Source**: ClawHub + local installed skills\n\n`;

  if (results.length > 0) {
    md += `## Comparison Table\n\n`;
    md += `| Skill | Version | Key Commands | Dependencies | Quality |\n`;
    md += `|-------|---------|--------------|--------------|---------|\n`;
    for (const r of results) {
      const cmds = Array.isArray(r.commands) && r.commands.length
        ? r.commands.slice(0, 2).map(c => `\`${c.split('\n')[0].trim()}\``).join('<br>')
        : '-';
      const deps = Array.isArray(r.dependencies) && r.dependencies.length
        ? r.dependencies.slice(0, 2).join(', ')
        : '-';
      const score = r.maturityScore !== undefined ? r.maturityScore : '?';
      md += `| ${r.name} | ${r.version} | ${cmds} | ${deps} | ${score} |\n`;
    }
    md += `\n`;

    md += `## Detailed Analysis\n\n`;
    for (const r of results) {
      md += `### ${r.name}\n\n`;
      md += `**Description**: ${r.description || 'N/A'}\n\n`;
      if (Array.isArray(r.commands) && r.commands.length) {
        md += `**Commands**:\n`;
        r.commands.forEach(c => {
          const firstLine = c.split('\n')[0].trim();
          md += `- \`${firstLine}\`\n`;
        });
        md += '\n';
      }
      if (Array.isArray(r.dependencies) && r.dependencies.length) {
        md += `**Dependencies**: ${r.dependencies.join(', ')}\n\n`;
      }
      md += `**Strengths**: ${(r.pros || []).join('; ') || 'None noted'}\n\n`;
      md += `**Weaknesses**: ${(r.cons || []).join('; ') || 'None noted'}\n\n`;
      if (r.source) {
        const layout = Array.isArray(r.source.layout) ? r.source.layout.join(', ') : 'none';
        md += `**Code Quality**: score \`${r.source.score || 0}\`, layout = [${layout}], tests = ${!!r.source.hasTests}\n\n`;
      }
    }
  } else {
    md += `## No Skills Found\n\n`;
    md += `No skills in the ClawHub or local workspace matched the YouTube-specific relevance criteria.\n\n`;
  }

  md += `## Detailed Analysis\n\n`;
  for (const r of results) {
    md += `### ${r.name}\n\n`;
    md += `**Description**: ${r.description || 'N/A'}\n\n`;
    if (r.capabilitySummary) {
      md += `**AI Summary**: ${r.capabilitySummary}\n\n`;
    }
    if (Array.isArray(r.commands) && r.commands.length) {
      md += `**Commands**:\n`;
      r.commands.forEach(c => {
        const firstLine = c.split('\n')[0].trim();
        md += `- \`${firstLine}\`\n`;
      });
      md += '\n';
    }
    if (Array.isArray(r.dependencies) && r.dependencies.length) {
      md += `**Dependencies**: ${r.dependencies.join(', ')}\n\n`;
    }
    md += `**Strengths**: ${(r.pros || []).join('; ') || 'None noted'}\n\n`;
    md += `**Weaknesses**: ${(r.cons || []).join('; ') || 'None noted'}\n\n`;
    if (r.source) {
      const layout = Array.isArray(r.source.layout) ? r.source.layout.join(', ') : 'none';
      md += `**Code Quality**: score \`${r.source.score || 0}\`, layout = [${layout}], tests = ${!!r.source.hasTests}\n\n`;
    }
  }

  md += `## Patterns & Gaps\n\n`;
  md += `### Architectural Patterns\n\n`;
  md += `- Many skills follow a fetcher → processor → reporter pattern.\n`;
  md += `- Skills with a \`scripts/\` directory and separate templates tend to be more maintainable.\n`;
  md += `- Explicit \`dependencies\` in SKILL.md improves usability.\n\n`;

  md += `### Missing Features for ${category}\n\n`;
  md += `1. Unified configuration (env vars, model selection)\n`;
  md += `2. Robust error handling (retries, fallbacks)\n`;
  md += `3. Streaming outputs for large data\n`;
  md += `4. Built‑in benchmarking/evaluation harness\n`;
  md += `5. Multimodal capabilities (thumbnails, OCR)\n\n`;

  md += `## Recommended Skill Design\n\n`;
  md += `**Name**: \`${category}-researcher\`\n\n`;
  md += `**Commands**:\n`;
  md += `- \`${category}-researcher compare [--limit N] [--deep]\`\n\n`;
  md += `**Architecture**:\n`;
  md += `- Discovery (ClawHub API + local scan)\n`;
  md += `- Manifest parser (SKILL.md → structured JSON)\n`;
  md += `- Capability analyzer (keyword + LLM summary)\n`;
  md += `- Comparison engine (feature matrix)\n`;
  md += `- Report generator (Markdown + JSON)\n\n`;
  md += `**Dependencies**: Node.js ≥18, axios, js-yaml, front-matter.\n\n`;
  md += `**Effort**: Low (this script is a viable starting point).\n\n`;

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
