import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '..', '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'cdk.out', 'results']);

/** Hidden folders (.git, editor and tool settings) are not part of the sample, except .github. */
function skipDir(name: string): boolean {
  return SKIP_DIRS.has(name) || (name.startsWith('.') && name !== '.github');
}

function repoFiles(dir = ROOT): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return skipDir(e.name) ? [] : repoFiles(path.join(dir, e.name));
    return [path.join(dir, e.name)];
  });
}

const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const workflows: Record<string, string> = Object.fromEntries(
  fs
    .readdirSync(WORKFLOW_DIR)
    .filter((f) => f.endsWith('.yml'))
    .map((f) => [f, fs.readFileSync(path.join(WORKFLOW_DIR, f), 'utf8')]),
);
const allWorkflowText = Object.values(workflows).join('\n');

/** Splits every workflow into top-level job blocks (text between job keys). */
function jobBlocks(): Record<string, string> {
  const blocks: Record<string, string> = {};
  for (const workflow of Object.values(workflows)) {
    const jobsText = workflow.slice(workflow.indexOf('\njobs:'));
    const re = /^ {2}([a-z0-9-]+):\n([\s\S]*?)(?=^ {2}[a-z0-9-]+:\n|(?![\s\S]))/gm;
    for (const m of jobsText.matchAll(re)) blocks[m[1]] = m[2];
  }
  return blocks;
}

describe('repository conventions', () => {
  test('every external GitHub Action is pinned to a full commit SHA', () => {
    const uses = [...allWorkflowText.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses.filter((x) => !x.startsWith('./'))) {
      expect(u).toMatch(/^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/);
    }
  });

  test('token permissions are explicit; only AWS jobs get id-token: write, and nothing else is writable', () => {
    for (const [file, text] of Object.entries(workflows)) {
      expect({ file, hasEmptyDefault: /^permissions: \{\}$/m.test(text) }).toEqual({ file, hasEmptyDefault: true });
    }
    const jobs = jobBlocks();
    expect(Object.keys(jobs).sort()).toEqual(['deploy-tests', 'fast-tier', 'orphan-sweep']);
    for (const [name, body] of Object.entries(jobs)) {
      expect(body).toMatch(/^ {4}permissions:\n/m);
      const writes = [...body.matchAll(/^\s+([\w-]+):\s*write\s*$/gm)].map((m) => m[1]);
      const assumesRole = body.includes('aws-actions/configure-aws-credentials');
      expect({ name, writes }).toEqual({ name, writes: assumesRole ? ['id-token'] : [] });
    }
  });

  test('deploying jobs share one non-cancelling concurrency group and fork PRs are excluded', () => {
    const jobs = jobBlocks();
    const group = (b: string) => /concurrency:\n\s+group: (.+)\n\s+cancel-in-progress: false/.exec(b)?.[1];
    expect(group(jobs['deploy-tests'])).toBeDefined();
    expect(group(jobs['deploy-tests'])).toBe(group(jobs['orphan-sweep']));
    expect(jobs['deploy-tests']).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(jobs['deploy-tests']).toContain('needs: fast-tier');
  });

  test('deploying jobs read repository variables, skip until they are set, and hard-code no account', () => {
    for (const name of ['deploy-tests', 'orphan-sweep']) {
      const body = jobBlocks()[name];
      expect(body).toContain("vars.GUARDRAIL_CI_ROLE_ARN != ''");
      expect(body).toContain("vars.SANDBOX_ACCOUNT_ID != ''");
    }
    expect(allWorkflowText).not.toMatch(/arn:aws:iam::\d{12}/);
    expect(allWorkflowText).not.toMatch(/:\s*'\d{12}'/);
  });

  test('requested session duration fits the job timeout and the 4-hour cap', () => {
    for (const body of Object.values(jobBlocks())) {
      const duration = /role-duration-seconds: (\d+)/.exec(body);
      if (!duration) continue;
      const timeout = Number(/timeout-minutes: (\d+)/.exec(body)![1]);
      expect(Number(duration[1])).toBeLessThanOrEqual(timeout * 60);
      expect(Number(duration[1])).toBeLessThanOrEqual(14400);
    }
  });

  test('direct dependencies use exact versions and a lock file is committed', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const deps of [pkg.dependencies, pkg.devDependencies]) {
      for (const [name, version] of Object.entries<string>(deps)) {
        expect({ name, version }).toEqual({ name, version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
      }
    }
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
    for (const [key, entry] of Object.entries<{ version?: string; link?: boolean }>(lock.packages)) {
      if (key === '' || entry.link) continue;
      expect({ key, version: entry.version }).toEqual({ key, version: expect.stringMatching(/^\d+\.\d+\.\d+/) });
    }
  });

  test('no prohibited terms appear in code, configuration, or documentation', () => {
    // Terms are assembled at runtime so this file does not contain them literally.
    const terms = [
      ['mas', 'ter'],
      ['sla', 've'],
      ['white', 'list'],
      ['black', 'list'],
      ['white', 'day'],
      ['black', 'day'],
    ].map((p) => p.join(''));
    const hits: string[] = [];
    for (const file of repoFiles()) {
      const text = fs.readFileSync(file, 'utf8').toLowerCase();
      for (const t of terms) if (text.includes(t)) hits.push(`${path.relative(ROOT, file)}: ${t}`);
    }
    expect(hits).toEqual([]);
  });

  test('no long-lived AWS access keys are committed', () => {
    const hits = repoFiles().filter((f) => /\b(AKIA|ASIA)[0-9A-Z]{16}\b/.test(fs.readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });

  test('aws-samples files are present', () => {
    expect(fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8')).toContain('MIT No Attribution');
    for (const f of ['CONTRIBUTING.md', 'CODE_OF_CONDUCT.md', 'README.md', 'SECURITY.md', 'THREAT-MODEL.md']) {
      expect(fs.existsSync(path.join(ROOT, f))).toBe(true);
    }
    expect(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')).toMatch(/^## Security$/m);
  });
});
