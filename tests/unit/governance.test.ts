import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  countLines,
  findStaleToolingMatches,
  runGovernanceChecks,
  validateIssueConfigYaml,
  validateIssueFormYaml,
  validateSkillMarkdown,
} from '../../scripts/check-skills';
import { readFileSync } from 'node:fs';

const REPO_ROOT = join(import.meta.dir, '../..');
const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sunlark-gov-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Governance Check Helpers', () => {
  it('validates SKILL.md frontmatter, kebab-case name matching folder, description length, and <=180 lines', () => {
    const valid = [
      '---',
      'name: add-state-pack',
      'description: Step-by-step guide for adding a state childcare licensing compliance pack safely.',
      '---',
      '',
      '# Add State Pack',
      'Use `bun run test:unit` after editing.',
    ].join('\n');

    expect(validateSkillMarkdown(valid, 'add-state-pack')).toEqual([]);

    // Name mismatch
    expect(validateSkillMarkdown(valid, 'other-folder')).toEqual([
      expect.stringContaining("does not match folder 'other-folder'"),
    ]);

    // Non-kebab-case name
    const badCase = valid.replace('name: add-state-pack', 'name: Add_State_Pack');
    expect(validateSkillMarkdown(badCase, 'Add_State_Pack')).toEqual([
      expect.stringContaining('must be kebab-case'),
    ]);

    // Short description
    const shortDesc = valid.replace(
      'Step-by-step guide for adding a state childcare licensing compliance pack safely.',
      'Too short',
    );
    expect(validateSkillMarkdown(shortDesc, 'add-state-pack')).toEqual([
      expect.stringContaining('at least 20 non-whitespace characters'),
    ]);

    // > 180 lines
    const overLimit = `${valid}\n${Array.from({ length: 180 }, (_, i) => `Line ${i}`).join('\n')}`;
    expect(validateSkillMarkdown(overLimit, 'add-state-pack')).toEqual([
      expect.stringContaining('exceeds 180 lines'),
    ]);

    // Missing frontmatter
    expect(validateSkillMarkdown('# Just markdown', 'add-state-pack')).toEqual([
      expect.stringContaining('missing or malformed YAML frontmatter'),
    ]);
  });

  it('flags stale tooling references unless framed as an explicit prohibition', () => {
    const badDoc = [
      'Run `npm run typecheck` before committing.',
      'Or run `npm test`.',
      'Or run `npm install`.',
      'Start server with `npx wrangler dev`.',
      'Unit tests use vitest.',
      'Built on Astro 5.',
      'Read `locals.runtime.env.DB`.',
    ].join('\n');

    const matches = findStaleToolingMatches(badDoc, 'docs/bad.md');
    expect(matches.map((m) => m.pattern)).toEqual([
      'npm run/test/install',
      'npm run/test/install',
      'npm run/test/install',
      'npx',
      'vitest',
      'Astro 5',
      'locals.runtime',
    ]);

    const goodProhibitions = [
      'Never access `locals.runtime.env` in routes.',
      'Do not run `npm run test` or `npm install`.',
      "Don't use `npx wrangler` — use `bunx --bun wrangler`.",
      'Avoid vitest in this codebase.',
      'Astro 7 removed `locals.runtime`.',
      'Use `bun test` instead of `vitest`.',
      'Bun replaces `npm install` and `Astro 5` patterns.',
    ].join('\n');

    expect(findStaleToolingMatches(goodProhibitions, 'docs/good.md')).toEqual([]);
  });

  it('validates issue config and form YAML schemas and catches /discussions 404 traps', () => {
    const badConfig = {
      blank_issues_enabled: true,
      contact_links: [
        {
          name: 'Community Q&A',
          url: 'https://github.com/getsunlark/sunlark/discussions',
          about: 'Ask questions',
        },
      ],
    };

    expect(validateIssueConfigYaml(badConfig)).toEqual([
      expect.stringContaining('/discussions'),
    ]);
    expect(validateIssueConfigYaml(badConfig, 'config.yml', { allowDiscussions: true })).toEqual([]);

    expect(validateIssueConfigYaml({ blank_issues_enabled: 'yes' })).toEqual([
      expect.stringContaining("'blank_issues_enabled' must be a boolean"),
    ]);

    const badForm = {
      name: 'Bug',
      description: '',
      body: [
        { type: 'invalid-type', attributes: { label: 'Oops' } },
        { type: 'dropdown', attributes: { label: 'Mode', options: [] } },
      ],
    };

    const formErrors = validateIssueFormYaml(badForm, 'bug.yml');
    expect(formErrors.length).toBeGreaterThanOrEqual(3);
  });

  it('runs isolated fixture governance checks cleanly for passing and failing trees', () => {
    const tempDir = createTempRepo();
    mkdirSync(join(tempDir, '.agents/skills/my-skill'), { recursive: true });
    mkdirSync(join(tempDir, '.github/ISSUE_TEMPLATE'), { recursive: true });
    mkdirSync(join(tempDir, '.github/workflows'), { recursive: true });
    mkdirSync(join(tempDir, 'docs'), { recursive: true });

    writeFileSync(
      join(tempDir, '.agents/skills/my-skill/SKILL.md'),
      [
        '---',
        'name: my-skill',
        'description: Concise skill description exceeding twenty characters cleanly.',
        '---',
        'Use `bun run check`.',
      ].join('\n'),
    );
    writeFileSync(
      join(tempDir, '.github/ISSUE_TEMPLATE/config.yml'),
      'blank_issues_enabled: true\n',
    );
    writeFileSync(
      join(tempDir, '.github/ISSUE_TEMPLATE/01-bug.yml'),
      [
        'name: Bug',
        'description: Report a bug',
        'body:',
        '  - type: textarea',
        '    attributes:',
        '      label: Steps',
      ].join('\n'),
    );
    writeFileSync(
      join(tempDir, '.github/workflows/ci.yml'),
      'name: CI\non: push\npermissions: {}\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
    );
    writeFileSync(join(tempDir, 'AGENTS.md'), '# Agents\nUse `bun run check`.\n');
    writeFileSync(join(tempDir, 'CLAUDE.md'), '# Claude\nSee AGENTS.md.\n');
    writeFileSync(join(tempDir, 'docs/guide.md'), '# Guide\nNever use `locals.runtime.env`.\n');

    const okResult = runGovernanceChecks(tempDir);
    expect(okResult.ok).toBe(true);
    expect(okResult.errors).toEqual([]);
    expect(okResult.checked).toEqual({ skills: 1, yamlFiles: 3, markdownFiles: 4 });

    // Break line budget and introduce stale tooling
    writeFileSync(
      join(tempDir, 'CLAUDE.md'),
      Array.from({ length: 30 }, (_, i) => `Line ${i}`).join('\n'),
    );
    writeFileSync(join(tempDir, 'docs/guide.md'), 'Run `npm run build`.\n');

    const failResult = runGovernanceChecks(tempDir);
    expect(failResult.ok).toBe(false);
    expect(failResult.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('CLAUDE.md: exceeds 25 lines'),
        expect.stringContaining('docs/guide.md:1: stale tooling reference'),
      ]),
    );
  });
});

describe('Live Repository CI, Templates & Governance', () => {
  it('validates live .github/ISSUE_TEMPLATE files and avoids /discussions links and mixedAgeRule jargon', () => {
    const configRaw = readFileSync(join(REPO_ROOT, '.github/ISSUE_TEMPLATE/config.yml'), 'utf8');
    const config = Bun.YAML.parse(configRaw) as Record<string, unknown>;
    expect(validateIssueConfigYaml(config, '.github/ISSUE_TEMPLATE/config.yml')).toEqual([]);
    expect(config.blank_issues_enabled).toBe(true);
    expect(JSON.stringify(config)).toContain('https://github.com/getsunlark/sunlark/security/advisories/new');

    for (const file of ['01-bug-report.yml', '02-state-pack-request.yml', '03-feature-or-docs.yml']) {
      const raw = readFileSync(join(REPO_ROOT, '.github/ISSUE_TEMPLATE', file), 'utf8');
      const parsed = Bun.YAML.parse(raw);
      expect(validateIssueFormYaml(parsed, file)).toEqual([]);
    }

    const statePackRaw = readFileSync(
      join(REPO_ROOT, '.github/ISSUE_TEMPLATE/02-state-pack-request.yml'),
      'utf8',
    );
    expect(statePackRaw).not.toContain('mixedAgeRule');
    const statePack = Bun.YAML.parse(statePackRaw) as {
      body: Array<{ id?: string; validations?: { required?: boolean } }>;
    };
    const govUrlField = statePack.body.find((item) => item.id === 'gov-url');
    expect(govUrlField).toBeDefined();
    expect(govUrlField?.validations?.required).toBe(false);
  });

  it('validates live .github/PULL_REQUEST_TEMPLATE.md <= 35 lines and required sections', () => {
    const prTemplate = readFileSync(join(REPO_ROOT, '.github/PULL_REQUEST_TEMPLATE.md'), 'utf8');
    expect(countLines(prTemplate)).toBeLessThanOrEqual(35);
    expect(prTemplate).toContain('bun run check');
    expect(prTemplate).toContain('wrangler deploy --dry-run');
    expect(prTemplate).toContain('sourceUrls');
    expect(prTemplate).toContain('experimental');
  });

  it('validates hardened workflow pins, permissions, timeouts, and workflow-lint.yml', () => {
    const ci = Bun.YAML.parse(readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
      jobs: { check: { steps: Array<{ uses?: string; with?: Record<string, unknown>; run?: string }> } };
    };
    const setupBun = ci.jobs.check.steps.find((s) => s.uses?.startsWith('oven-sh/setup-bun@'));
    expect(setupBun?.with?.['bun-version']).toBe('1.4.2');
    expect(setupBun?.uses).toMatch(/^oven-sh\/setup-bun@[0-9a-f]{40}$/);

    const apiAuthIdx = ci.jobs.check.steps.findIndex((s) => s.run === 'bun run check:api-auth');
    const govIdx = ci.jobs.check.steps.findIndex((s) => s.run === 'bun run check:governance');
    expect(apiAuthIdx).toBeGreaterThan(-1);
    expect(govIdx).toBe(apiAuthIdx + 1);

    const codeql = Bun.YAML.parse(
      readFileSync(join(REPO_ROOT, '.github/workflows/codeql.yml'), 'utf8'),
    ) as {
      jobs: { analyze: { 'timeout-minutes'?: number; steps: Array<{ uses?: string; with?: Record<string, unknown> }> } };
    };
    expect(codeql.jobs.analyze['timeout-minutes']).toBe(15);
    const codeqlCheckout = codeql.jobs.analyze.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(codeqlCheckout?.with?.['persist-credentials']).toBe(false);
    expect(codeqlCheckout?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);

    const scorecard = Bun.YAML.parse(
      readFileSync(join(REPO_ROOT, '.github/workflows/scorecard.yml'), 'utf8'),
    ) as {
      permissions: Record<string, unknown>;
      jobs: { analysis: { 'timeout-minutes'?: number } };
    };
    expect(scorecard.permissions).toEqual({});
    expect(scorecard.jobs.analysis['timeout-minutes']).toBe(15);

    const wfLint = Bun.YAML.parse(
      readFileSync(join(REPO_ROOT, '.github/workflows/workflow-lint.yml'), 'utf8'),
    ) as {
      permissions: Record<string, unknown>;
      concurrency: Record<string, unknown>;
      jobs: {
        actionlint: { 'timeout-minutes': number; permissions: Record<string, unknown>; steps: Array<{ uses?: string; with?: Record<string, unknown> }> };
        zizmor: { 'timeout-minutes': number; permissions: Record<string, unknown>; steps: Array<{ uses?: string; with?: Record<string, unknown> }> };
      };
    };
    expect(wfLint.permissions).toEqual({});
    expect(wfLint.concurrency).toBeDefined();
    expect(wfLint.jobs.actionlint['timeout-minutes']).toBe(5);
    expect(wfLint.jobs.actionlint.permissions).toEqual({ contents: 'read' });
    expect(wfLint.jobs.actionlint.steps.some((s) => s.uses === 'docker://rhysd/actionlint:1.7.12')).toBe(true);
    expect(wfLint.jobs.zizmor['timeout-minutes']).toBe(5);
    expect(wfLint.jobs.zizmor.permissions).toEqual({ contents: 'read' });
    const zizmorStep = wfLint.jobs.zizmor.steps.find((s) =>
      s.uses?.startsWith('zizmorcore/zizmor-action@'),
    );
    expect(zizmorStep?.with?.['advanced-security']).toBe(false);
    expect(zizmorStep?.uses).toMatch(/^zizmorcore\/zizmor-action@[0-9a-f]{40}$/);
  });

  it('passes full live repository governance checks', () => {
    const result = runGovernanceChecks(REPO_ROOT);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checked.skills).toBeGreaterThanOrEqual(3);
  });
});
