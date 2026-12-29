#!/usr/bin/env bun
/**
 * Zero-dependency governance & skills guardrail for Sunlark.
 * Uses Bun's built-in Bun.YAML.parse() to validate:
 *  - .agents/skills/<skill>/SKILL.md frontmatter, naming, and <=180-line budget
 *  - .github/ISSUE_TEMPLATE/*.yml, .github/workflows/*.yml, .github/dependabot.yml, .coderabbit.yaml
 *  - AGENTS.md (<=150 lines) and CLAUDE.md (<=25 lines) line budgets
 *  - Stale tooling references (npm run/test/install, npx, vitest, Astro 5, locals.runtime)
 *    in documentation and skill markdown files unless framed as an explicit prohibition.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

export interface StaleToolingMatch {
  file: string;
  line: number;
  text: string;
  pattern: string;
}

export interface GovernanceCheckResult {
  ok: boolean;
  errors: string[];
  staleMatches: StaleToolingMatch[];
  checked: {
    skills: number;
    yamlFiles: number;
    markdownFiles: number;
  };
}

export interface GovernanceCheckOptions {
  allowDiscussions?: boolean;
}

const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const PROHIBITION_RE = /\b(?:never|do\s+not|don['’]t|avoid|removed|instead\s+of|replaces)\b/i;

const STALE_TOOLING_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'npm run/test/install', regex: /\bnpm\s+(?:run|test|install)\b/i },
  { label: 'npx', regex: /\bnpx\s+/i },
  { label: 'vitest', regex: /\bvitest\b/i },
  { label: 'Astro 5', regex: /\bAstro\s+5\b/i },
  { label: 'locals.runtime', regex: /\blocals\.runtime\b/ },
];

const VALID_ISSUE_FORM_TYPES = new Set([
  'markdown',
  'textarea',
  'input',
  'dropdown',
  'checkboxes',
]);

const MAX_SKILL_LINES = 180;
const MIN_SKILL_DESCRIPTION_CHARS = 20;
const MAX_AGENTS_MD_LINES = 150;
const MAX_CLAUDE_MD_LINES = 25;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Count logical lines in a text file without overcounting a single trailing newline. */
export function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function containsDiscussionsLink(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.toLowerCase().includes('/discussions');
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsDiscussionsLink(item));
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((entry) => containsDiscussionsLink(entry));
  }
  return false;
}

/** Validate a single SKILL.md document against frontmatter, naming, and line-budget rules. */
export function validateSkillMarkdown(
  content: string,
  folderName: string,
  filePath = `.agents/skills/${folderName}/SKILL.md`,
): string[] {
  const errors: string[] = [];
  const lineCount = countLines(content);
  if (lineCount > MAX_SKILL_LINES) {
    errors.push(`${filePath}: exceeds ${MAX_SKILL_LINES} lines (${lineCount} lines)`);
  }

  const match = content.match(FRONTMATTER_RE);
  if (!match) {
    errors.push(`${filePath}: missing or malformed YAML frontmatter delimited by ---`);
    return errors;
  }

  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(match[1]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`${filePath}: invalid YAML frontmatter (${message})`);
    return errors;
  }

  if (!isPlainObject(parsed)) {
    errors.push(`${filePath}: frontmatter must be a YAML mapping/object`);
    return errors;
  }

  if (typeof parsed.name !== 'string' || !KEBAB_CASE_RE.test(parsed.name)) {
    errors.push(`${filePath}: frontmatter 'name' must be kebab-case matching folder '${folderName}'`);
  } else if (parsed.name !== folderName) {
    errors.push(`${filePath}: frontmatter 'name' ('${parsed.name}') does not match folder '${folderName}'`);
  }

  if (typeof parsed.description !== 'string' || parsed.description.trim().length < MIN_SKILL_DESCRIPTION_CHARS) {
    errors.push(
      `${filePath}: frontmatter 'description' must be at least ${MIN_SKILL_DESCRIPTION_CHARS} non-whitespace characters`,
    );
  }

  return errors;
}

/** Find stale tooling references in markdown content unless the line states an explicit prohibition. */
export function findStaleToolingMatches(content: string, filePath = 'unknown.md'): StaleToolingMatch[] {
  const matches: StaleToolingMatch[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    if (PROHIBITION_RE.test(lineText)) continue;

    for (const pattern of STALE_TOOLING_PATTERNS) {
      if (pattern.regex.test(lineText)) {
        matches.push({
          file: filePath,
          line: i + 1,
          text: lineText.trim(),
          pattern: pattern.label,
        });
      }
    }
  }

  return matches;
}

/** Validate a parsed GitHub Issue Form YAML structure (.github/ISSUE_TEMPLATE/*.yml). */
export function validateIssueFormYaml(
  parsed: unknown,
  filePath = 'issue-form.yml',
  options?: GovernanceCheckOptions,
): string[] {
  const errors: string[] = [];
  if (!isPlainObject(parsed)) {
    return [`${filePath}: must parse to a YAML object`];
  }

  if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) {
    errors.push(`${filePath}: missing non-empty 'name'`);
  }
  if (typeof parsed.description !== 'string' || parsed.description.trim().length === 0) {
    errors.push(`${filePath}: missing non-empty 'description'`);
  }
  if (!Array.isArray(parsed.body) || parsed.body.length === 0) {
    errors.push(`${filePath}: 'body' must be a non-empty array of form fields`);
  } else {
    parsed.body.forEach((field, index) => {
      const prefix = `${filePath} body[${index}]`;
      if (!isPlainObject(field)) {
        errors.push(`${prefix}: field must be an object`);
        return;
      }
      if (typeof field.type !== 'string' || !VALID_ISSUE_FORM_TYPES.has(field.type)) {
        errors.push(`${prefix}: invalid field type '${String(field.type)}'`);
        return;
      }
      if (!isPlainObject(field.attributes)) {
        errors.push(`${prefix}: missing 'attributes' object`);
        return;
      }
      if (field.type === 'markdown') {
        if (typeof field.attributes.value !== 'string' || field.attributes.value.trim().length === 0) {
          errors.push(`${prefix}: markdown field requires non-empty 'attributes.value'`);
        }
      } else {
        if (typeof field.attributes.label !== 'string' || field.attributes.label.trim().length === 0) {
          errors.push(`${prefix}: '${field.type}' field requires non-empty 'attributes.label'`);
        }
        if (field.type === 'dropdown' || field.type === 'checkboxes') {
          if (!Array.isArray(field.attributes.options) || field.attributes.options.length === 0) {
            errors.push(`${prefix}: '${field.type}' field requires non-empty 'attributes.options'`);
          }
        }
      }
    });
  }

  if (!options?.allowDiscussions && containsDiscussionsLink(parsed)) {
    errors.push(`${filePath}: '/discussions' link is disallowed when GitHub Discussions are disabled`);
  }

  return errors;
}

/** Validate parsed .github/ISSUE_TEMPLATE/config.yml. */
export function validateIssueConfigYaml(
  parsed: unknown,
  filePath = '.github/ISSUE_TEMPLATE/config.yml',
  options?: GovernanceCheckOptions,
): string[] {
  const errors: string[] = [];
  if (!isPlainObject(parsed)) {
    return [`${filePath}: must parse to a YAML object`];
  }

  if (typeof parsed.blank_issues_enabled !== 'boolean') {
    errors.push(`${filePath}: 'blank_issues_enabled' must be a boolean`);
  }

  if (parsed.contact_links !== undefined) {
    if (!Array.isArray(parsed.contact_links)) {
      errors.push(`${filePath}: 'contact_links' must be an array when present`);
    } else {
      parsed.contact_links.forEach((entry, index) => {
        const prefix = `${filePath} contact_links[${index}]`;
        if (!isPlainObject(entry)) {
          errors.push(`${prefix}: entry must be an object`);
          return;
        }
        for (const key of ['name', 'url', 'about'] as const) {
          if (typeof entry[key] !== 'string' || entry[key].trim().length === 0) {
            errors.push(`${prefix}: missing non-empty '${key}'`);
          }
        }
      });
    }
  }

  if (!options?.allowDiscussions && containsDiscussionsLink(parsed)) {
    errors.push(`${filePath}: '/discussions' link is disallowed when GitHub Discussions are disabled`);
  }

  return errors;
}

function collectFilesRecursive(dir: string, predicate: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectFilesRecursive(full, predicate));
    } else if (predicate(entry)) {
      results.push(full);
    }
  }
  return results.sort();
}

function listYamlInDir(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry.endsWith('.yml') || entry.endsWith('.yaml'))
    .map((entry) => join(dir, entry))
    .filter((full) => statSync(full).isFile())
    .sort();
}

function parseYamlFile(filePath: string, relPath: string, errors: string[]): unknown {
  const raw = readFileSync(filePath, 'utf8');
  try {
    return Bun.YAML.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`${relPath}: YAML parse error (${message})`);
    return undefined;
  }
}

/** Run all repository governance, skill, YAML, doc-budget, and stale-tooling checks. */
export function runGovernanceChecks(
  rootDir = join(import.meta.dir, '..'),
  options?: GovernanceCheckOptions,
): GovernanceCheckResult {
  const errors: string[] = [];
  const staleMatches: StaleToolingMatch[] = [];
  let skillsChecked = 0;
  let yamlFilesChecked = 0;
  let markdownFilesChecked = 0;

  const rel = (absPath: string) => relative(rootDir, absPath).replaceAll('\\', '/');

  // 1. Validate .agents/skills/<skill>/SKILL.md
  const skillsDir = join(rootDir, '.agents', 'skills');
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir).sort()) {
      const folderPath = join(skillsDir, entry);
      if (!statSync(folderPath).isDirectory()) continue;
      const skillFile = join(folderPath, 'SKILL.md');
      if (!existsSync(skillFile)) {
        errors.push(`${rel(folderPath)}: missing SKILL.md`);
        continue;
      }
      skillsChecked++;
      const content = readFileSync(skillFile, 'utf8');
      errors.push(...validateSkillMarkdown(content, entry, rel(skillFile)));
    }
  }

  // 2. Validate YAML files
  for (const templatePath of listYamlInDir(join(rootDir, '.github', 'ISSUE_TEMPLATE'))) {
    yamlFilesChecked++;
    const relPath = rel(templatePath);
    const parsed = parseYamlFile(templatePath, relPath, errors);
    if (parsed === undefined) continue;
    const base = basename(templatePath);
    if (base === 'config.yml' || base === 'config.yaml') {
      errors.push(...validateIssueConfigYaml(parsed, relPath, options));
    } else {
      errors.push(...validateIssueFormYaml(parsed, relPath, options));
    }
  }

  for (const workflowPath of listYamlInDir(join(rootDir, '.github', 'workflows'))) {
    yamlFilesChecked++;
    const relPath = rel(workflowPath);
    const parsed = parseYamlFile(workflowPath, relPath, errors);
    if (parsed !== undefined && !isPlainObject(parsed)) {
      errors.push(`${relPath}: workflow must parse to a YAML object`);
    }
  }

  for (const singleYaml of ['.github/dependabot.yml', '.coderabbit.yaml']) {
    const absPath = join(rootDir, singleYaml);
    if (!existsSync(absPath)) continue;
    yamlFilesChecked++;
    const parsed = parseYamlFile(absPath, singleYaml, errors);
    if (parsed !== undefined && !isPlainObject(parsed)) {
      errors.push(`${singleYaml}: must parse to a YAML object`);
    }
  }

  // 3. Validate AGENTS.md and CLAUDE.md line budgets
  const lineBudgets: ReadonlyArray<{ path: string; max: number }> = [
    { path: 'AGENTS.md', max: MAX_AGENTS_MD_LINES },
    { path: 'CLAUDE.md', max: MAX_CLAUDE_MD_LINES },
  ];
  for (const budget of lineBudgets) {
    const absPath = join(rootDir, budget.path);
    if (!existsSync(absPath)) continue;
    const lines = countLines(readFileSync(absPath, 'utf8'));
    if (lines > budget.max) {
      errors.push(`${budget.path}: exceeds ${budget.max} lines (${lines} lines)`);
    }
  }

  // 4. Stale tooling check across docs, root markdowns, .agents/skills, and .claude
  const mdFiles = new Set<string>();
  for (const rootMd of ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'README.md', 'SECURITY.md']) {
    const absPath = join(rootDir, rootMd);
    if (existsSync(absPath)) mdFiles.add(absPath);
  }
  for (const dir of [
    join(rootDir, 'docs'),
    join(rootDir, '.agents', 'skills'),
    join(rootDir, '.claude'),
  ]) {
    for (const mdPath of collectFilesRecursive(dir, (name) => name.endsWith('.md'))) {
      mdFiles.add(mdPath);
    }
  }

  for (const mdPath of [...mdFiles].sort()) {
    markdownFilesChecked++;
    const relPath = rel(mdPath);
    const content = readFileSync(mdPath, 'utf8');
    const matches = findStaleToolingMatches(content, relPath);
    for (const match of matches) {
      staleMatches.push(match);
      errors.push(`${match.file}:${match.line}: stale tooling reference (${match.pattern}) -> "${match.text}"`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    staleMatches,
    checked: {
      skills: skillsChecked,
      yamlFiles: yamlFilesChecked,
      markdownFiles: markdownFilesChecked,
    },
  };
}

if (import.meta.main) {
  const result = runGovernanceChecks();
  if (!result.ok) {
    console.error('❌ Governance & skills check failed:');
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `✓ Governance checks passed (${result.checked.skills} skills, ${result.checked.yamlFiles} YAML files, ${result.checked.markdownFiles} markdown files checked).`,
  );
}
