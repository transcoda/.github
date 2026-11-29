// The shared gate must decide exactly as core's and the plugins repository's own copies did. The
// rules code is theirs, unchanged but for two parameters: the high-risk paths (their regular
// expressions, now globs) and the release-notes branch (plugins only). These tests hold both:
// - every path in a table of real and tricky names, and many random ones, is high-risk under the
//   globs exactly when it was under the old expressions;
// - authorOf without a prefix is core's, and with `release-notes/` the plugins repository's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matcher } from '../../lib/glob.mjs';
import { CORE_GLOBS, OLD_CORE, OLD_PLUGINS, PLUGINS_GLOBS } from './fixture-lists.mjs';
import { ACTIONS_BOT, authorOf, OWNER, RENOVATE, riskyPaths } from './rules.mjs';

const DIRS = [
  '',
  'apps/',
  'apps/web/',
  'apps/server/src/',
  'apps/server/src/platform/',
  'apps/server/src/plugins/',
  'apps/server/src/plugins/trust/',
  'apps/server/src/plugins/trust/x/',
  'apps/server/src/plugins/trusted/',
  'packages/sdk/',
  'plugins/sonarr/',
  'plugins/sonarr/src/',
  '.github/',
  '.github/workflows/',
  'x/.github/',
  'scripts/',
  'x/scripts/',
  'docker/',
  'docker/corepack/',
  'x/docker/',
  'e2e/',
  'e2e/screenshots/',
  'x/e2e/',
  'catalog/',
  'x/catalog/',
  '.claude/',
  'a/.vscode/',
  '.cursor/rules/',
  '.devcontainer/',
  '.claudex/',
  'claude/',
  'docs/',
  'docs/dev/',
  'test/fixtures/',
  'a b/',
  'é/',
  'line\nbreak/',
];

const NAMES = [
  'index.ts',
  'README.md',
  'package.json',
  'package.json.bak',
  'xpackage.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.npmrc',
  'x.npmrc',
  '.node-version',
  'renovate.json',
  'renovate.json5',
  '.coderabbit.yaml',
  '.coderabbit.yml',
  '.coderabbit.yaml.bak',
  '.coderabbit.ymll',
  'Dockerfile',
  'Dockerfile.e2e',
  'x.Dockerfile',
  'dockerfile',
  '.dockerignore',
  'x.dockerignore',
  'vite.config.ts',
  'vitest.config.mts',
  'playwright.config.mjs',
  'tsdown.config.ts',
  'a.config.b.c',
  '.config.ts',
  'x.config.',
  'x.config',
  'config.ts',
  'AGENTS.md',
  'CLAUDE.md',
  'agents.md',
  'claude.md.ts',
  'AGENTS.mdx',
  '.mcp.json',
  'x.mcp.json',
  '.gitattributes',
  '.gitmodules',
  '.gitignore',
  'signing-keys',
  'signing-keys.ts',
  'signing-keys.test.ts',
  'x-signing-keys.ts',
  'official-plugins.ts',
  'official-plugins.test.ts',
  'settings.json',
  'ci.yml',
  'x\n.yml',
  'blocklist.json',
  'é.ts',
  'a b.ts',
  'github',
  '.github',
  'scripts',
  'trust',
  'e2e',
];

const TABLE = DIRS.flatMap((dir) => NAMES.map((name) => `${dir}${name}`));

/** A seeded generator, so a failure names a path that comes back on the next run. */
function* randomPaths(count, seed) {
  const parts = [
    ...new Set([...DIRS.flatMap((d) => d.split('/')), ...NAMES, '.', '/', 'a', '..', '*', '{']),
  ];
  let s = seed;
  const next = () => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return s;
  };
  for (let i = 0; i < count; i++) {
    const n = 1 + (next() % 5);
    const path = [];
    for (let j = 0; j < n; j++) path.push(parts[next() % parts.length]);
    yield path.join(next() % 4 === 0 ? '' : '/');
  }
}

const cases = [
  ['core', OLD_CORE, CORE_GLOBS],
  ['plugins', OLD_PLUGINS, PLUGINS_GLOBS],
];

describe('the risky globs match what the old expressions matched', () => {
  for (const [repo, old, globs] of cases) {
    const isRisky = matcher(globs);
    const wasRisky = (path) => old.some((re) => re.test(path));

    it(`${repo}: every path of the table`, () => {
      const differ = TABLE.filter((p) => isRisky(p) !== wasRisky(p));
      assert.deepEqual(differ, []);
      // The table covers both answers, and every old expression matches some path in it.
      assert.ok(TABLE.some(isRisky) && !TABLE.every(isRisky));
      for (const re of old)
        assert.ok(
          TABLE.some((p) => re.test(p)),
          String(re),
        );
    });

    it(`${repo}: 50000 random paths`, () => {
      for (const p of randomPaths(50000, 288)) {
        assert.equal(isRisky(p), wasRisky(p), JSON.stringify(p));
      }
    });

    it(`${repo}: riskyPaths on a pull request's files, renames by either name`, () => {
      const files = TABLE.map((filename, i) =>
        i % 3 === 0 ? { filename: 'docs/x.md', previous_filename: filename } : { filename },
      );
      const before = [
        ...new Set(files.flatMap((f) => [f.filename, f.previous_filename ?? f.filename])),
      ].filter(wasRisky);
      assert.deepEqual(new Set(riskyPaths(files, isRisky)), new Set(before));
    });
  }
});

describe('authorOf matches each old copy', () => {
  const REPO = 'transcoda/x';
  const shapes = [];
  for (const login of [OWNER, RENOVATE, ACTIONS_BOT, 'renovate', 'github-actions', 'someone']) {
    for (const type of ['User', 'Bot', 'Organization']) {
      for (const head of [REPO, 'someone/x', null]) {
        for (const ref of [undefined, 'feature', 'release-notes/sonarr-v1.2.0', 'release-notes']) {
          shapes.push({
            user: { login, type },
            head: { ref, repo: head === null ? null : { full_name: head } },
          });
        }
      }
    }
  }
  shapes.push({ user: null, head: { repo: { full_name: REPO } } });

  // Core's authorOf, as it was: no release-notes authors.
  const oldCore = (pr) => {
    if (pr.user?.login === OWNER && pr.user.type === 'User') return 'owner';
    if (pr.head.repo?.full_name !== REPO) return 'external';
    if (pr.user?.login === RENOVATE && pr.user.type === 'Bot') return 'renovate';
    return 'external';
  };
  // The plugins repository's, as it was.
  const oldPlugins = (pr) => {
    const core = oldCore(pr);
    if (core !== 'external' || pr.head.repo?.full_name !== REPO) return core;
    return pr.user?.login === ACTIONS_BOT &&
      pr.user.type === 'Bot' &&
      typeof pr.head.ref === 'string' &&
      pr.head.ref.startsWith('release-notes/')
      ? 'release-notes'
      : 'external';
  };

  it('core: no prefix', () => {
    for (const pr of shapes) assert.equal(authorOf(pr, REPO), oldCore(pr), JSON.stringify(pr));
    for (const pr of shapes) assert.equal(authorOf(pr, REPO, ''), oldCore(pr));
  });

  it('plugins: release-notes/', () => {
    for (const pr of shapes) {
      assert.equal(authorOf(pr, REPO, 'release-notes/'), oldPlugins(pr), JSON.stringify(pr));
    }
    assert.ok(shapes.some((pr) => oldPlugins(pr) === 'release-notes'));
  });
});
