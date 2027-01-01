import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { matcher } from '../../lib/glob.mjs';
import { CORE_GLOBS, PLUGINS_GLOBS } from './fixture-lists.mjs';
import {
  authorOf,
  headSeenAt,
  LABEL,
  labelAdded,
  labelPredatesPush,
  OWNER,
  PUSH_TITLE,
  RENOVATE,
  recordingOrExternal,
  riskyPaths,
} from './rules.mjs';

// The tests of the gate's inputs both repositories' copies had.
const REPO = 'transcoda/transcoda-plugins';
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PUSHED = '2026-11-28T10:00:00Z';
const BEFORE = '2026-11-28T09:59:59Z';
const AFTER = '2026-11-28T10:05:00Z';
const NOTES = 'release-notes/';
const core = matcher(CORE_GLOBS);
const plugins = matcher(PLUGINS_GLOBS);

describe("riskyPaths with the plugins repository's globs", () => {
  it('finds high-risk paths, renames by either name', () => {
    assert.deepEqual(
      riskyPaths(
        [
          { filename: 'plugins/sonarr/src/index.ts' },
          { filename: 'plugins/sonarr/package.json' },
          { filename: 'catalog/blocklist.json' },
          { filename: 'docs/x.md', previous_filename: 'scripts/sign.mjs' },
          { filename: 'plugins/sonarr/tsdown.config.ts' },
          { filename: '.coderabbit.yaml' },
          { filename: '.github/CODEOWNERS' },
        ],
        plugins,
      ),
      [
        'plugins/sonarr/package.json',
        'catalog/blocklist.json',
        'scripts/sign.mjs',
        'plugins/sonarr/tsdown.config.ts',
        '.coderabbit.yaml',
        '.github/CODEOWNERS',
      ],
    );
  });

  it('finds tool configs, agent and editor settings and git attributes', () => {
    const paths = [
      'vitest.config.ts',
      'packages/arr-common/vitest.config.ts',
      'plugins/sonarr/tsdown.config.mjs',
      'AGENTS.md',
      'plugins/sonarr/CLAUDE.md',
      '.claude/settings.json',
      '.vscode/tasks.json',
      '.cursor/rules/x.mdc',
      '.devcontainer/devcontainer.json',
      '.mcp.json',
      '.gitattributes',
      '.gitmodules',
    ];
    assert.deepEqual(
      riskyPaths(
        paths.map((filename) => ({ filename })),
        plugins,
      ),
      paths,
    );
  });

  it('leaves plugin code, docs, tests and fixtures alone', () => {
    assert.deepEqual(
      riskyPaths(
        [
          { filename: 'plugins/radarr/src/integration.ts' },
          { filename: 'test/fixtures/sonarr/series.json' },
          { filename: 'README.md' },
          { filename: 'plugins/sonarr/src/config.ts' },
          { filename: 'docs/agents.md' },
        ],
        plugins,
      ),
      [],
    );
  });
});

describe("riskyPaths with core's globs", () => {
  it('finds high-risk paths, renames by either name', () => {
    assert.deepEqual(
      riskyPaths(
        [
          { filename: 'apps/server/src/engine/x.ts' },
          { filename: 'apps/web/package.json' },
          { filename: 'e2e/Dockerfile' },
          { filename: 'docs/x.md', previous_filename: 'scripts/x.md' },
          { filename: 'apps/server/src/platform/official-plugins.ts' },
          { filename: '.coderabbit.yaml' },
          { filename: '.npmrc' },
        ],
        core,
      ),
      [
        'apps/web/package.json',
        'e2e/Dockerfile',
        'scripts/x.md',
        'apps/server/src/platform/official-plugins.ts',
        '.coderabbit.yaml',
        '.npmrc',
      ],
    );
  });

  it('finds tool configs, agent and editor settings, git attributes and the plugin trust chain', () => {
    const paths = [
      'vitest.config.ts',
      'apps/web/vite.config.ts',
      'packages/sdk/tsdown.config.ts',
      'playwright.config.mjs',
      'AGENTS.md',
      'apps/web/CLAUDE.md',
      '.claude/settings.json',
      '.vscode/tasks.json',
      '.cursor/rules/x.mdc',
      '.devcontainer/devcontainer.json',
      '.mcp.json',
      '.gitattributes',
      'apps/web/.gitattributes',
      '.gitmodules',
      'apps/server/src/platform/signing-keys.ts',
      'apps/server/src/platform/signing-keys.test.ts',
      'apps/server/src/plugins/trust/signature.ts',
      'apps/server/src/plugins/trust/official-keys.ts',
    ];
    assert.deepEqual(
      riskyPaths(
        paths.map((filename) => ({ filename })),
        core,
      ),
      paths,
    );
  });

  it('leaves app code, docs and tests alone', () => {
    assert.deepEqual(
      riskyPaths(
        [
          { filename: 'apps/web/src/App.tsx' },
          { filename: 'docs/dev/ci-release.md' },
          { filename: 'README.md' },
          { filename: 'apps/server/src/plugins/install.ts' },
          { filename: 'apps/server/src/config.ts' },
          { filename: 'docs/agents.md' },
          { filename: 'apps/web/src/claude.md.ts' },
        ],
        core,
      ),
      [],
    );
  });
});

describe('authorOf', () => {
  const pr = (login, headRepo, type = 'User') => ({
    number: 1,
    state: 'open',
    user: { login, type },
    head: { sha: HEAD, repo: headRepo === null ? null : { full_name: headRepo } },
    labels: [],
    changed_files: 1,
  });

  it('the owner from any head, a fork included; another author is external', () => {
    assert.equal(authorOf(pr(OWNER, REPO), REPO), 'owner');
    assert.equal(authorOf(pr(OWNER, `${OWNER}/transcoda-plugins`), REPO), 'owner');
    assert.equal(authorOf(pr(OWNER, null), REPO), 'owner');
    assert.equal(authorOf(pr('someone', REPO), REPO), 'external');
  });

  it('a look-alike of the owner stays external, from a fork or not', () => {
    for (const login of [OWNER.toUpperCase(), `${OWNER}-bot`, ` ${OWNER}`, `${OWNER}[bot]`]) {
      assert.equal(authorOf(pr(login, `${login}/transcoda-plugins`), REPO), 'external', login);
      assert.equal(authorOf(pr(login, REPO), REPO), 'external', login);
    }
    assert.equal(authorOf(pr(OWNER, 'someone/transcoda-plugins', 'Bot'), REPO), 'external');
    assert.equal(
      authorOf(pr(OWNER, 'someone/transcoda-plugins', 'Organization'), REPO),
      'external',
    );
  });

  it('release notes only as github-actions[bot] on a release-notes/ branch of this repository', () => {
    const notes = (login, headRepo, type, ref) => ({
      ...pr(login, headRepo, type),
      head: { sha: HEAD, ref, repo: headRepo === null ? null : { full_name: headRepo } },
    });
    const ACTIONS = 'github-actions[bot]';
    assert.equal(
      authorOf(notes(ACTIONS, REPO, 'Bot', 'release-notes/sonarr-v1.2.0'), REPO, NOTES),
      'release-notes',
    );
    assert.equal(authorOf(notes(ACTIONS, REPO, 'Bot', 'renovate/x'), REPO, NOTES), 'external');
    assert.equal(
      authorOf(notes(ACTIONS, 'someone/transcoda-plugins', 'Bot', 'release-notes/x'), REPO, NOTES),
      'external',
    );
    assert.equal(
      authorOf(notes(ACTIONS, REPO, 'User', 'release-notes/x'), REPO, NOTES),
      'external',
    );
    assert.equal(
      authorOf(notes('github-actions', REPO, 'User', 'release-notes/x'), REPO, NOTES),
      'external',
    );
  });

  it('recordings only as github-actions[bot] on a record/ branch of this repository', () => {
    const rec = (login, headRepo, type, ref) => ({
      ...pr(login, headRepo, type),
      head: { sha: HEAD, ref, repo: headRepo === null ? null : { full_name: headRepo } },
    });
    const ACTIONS = 'github-actions[bot]';
    const of = (p) => authorOf(p, REPO, NOTES, 'record/');
    assert.equal(of(rec(ACTIONS, REPO, 'Bot', 'record/2026-12-02-1')), 'recording');
    assert.equal(of(rec(ACTIONS, REPO, 'Bot', 'release-notes/x')), 'release-notes');
    assert.equal(authorOf(rec(ACTIONS, REPO, 'Bot', 'record/x'), REPO, NOTES), 'external');
    for (const p of [
      rec(ACTIONS, REPO, 'Bot', 'recording'),
      rec(ACTIONS, REPO, 'Bot', 'x/record/1'),
      rec(ACTIONS, REPO, 'Bot', undefined),
      rec(ACTIONS, 'someone/transcoda-plugins', 'Bot', 'record/x'),
      rec(ACTIONS, null, 'Bot', 'record/x'),
      rec(ACTIONS, REPO, 'User', 'record/x'),
      rec('github-actions', REPO, 'User', 'record/x'),
      rec('other[bot]', REPO, 'Bot', 'record/x'),
    ]) {
      assert.equal(of(p), 'external', JSON.stringify(p));
    }
  });

  it('a recording with any other path, a cut-short list or no files is external', () => {
    const isRecording = matcher('plugins/*/fixtures/**');
    const of = (files, truncated = false) => recordingOrExternal(files, truncated, isRecording);
    const ok = { filename: 'plugins/ntfy/fixtures/versions.json' };
    assert.equal(of([ok, { filename: 'plugins/emby/fixtures/4.9/a.json' }]), 'recording');
    assert.equal(of([{ ...ok, previous_filename: 'plugins/ntfy/fixtures/old.json' }]), 'recording');
    assert.equal(of([ok], true), 'external');
    assert.equal(of([]), 'external');
    for (const filename of [
      'plugins/ntfy/src/index.ts',
      'plugins/fixtures/x.json',
      'plugins/a/b/fixtures/x.json',
      'x/plugins/ntfy/fixtures/x.json',
    ]) {
      assert.equal(of([ok, { filename }]), 'external', filename);
      assert.equal(of([{ ...ok, previous_filename: filename }]), 'external', filename);
    }
  });

  it('Renovate only as the renovate[bot] app on a branch of this repository', () => {
    assert.equal(authorOf(pr(RENOVATE, REPO, 'Bot'), REPO), 'renovate');
    assert.equal(authorOf(pr(RENOVATE, 'someone/transcoda-plugins', 'Bot'), REPO), 'external');
    assert.equal(authorOf(pr(RENOVATE, REPO, 'User'), REPO), 'external');
    assert.equal(authorOf(pr('renovate', 'renovate/transcoda-plugins'), REPO), 'external');
    assert.equal(authorOf(pr('renovate', REPO), REPO), 'external');
  });
});

describe('labelAdded', () => {
  const withLabel = {
    number: 1,
    state: 'open',
    user: { login: OWNER, type: 'User' },
    head: { sha: HEAD, repo: { full_name: REPO } },
    labels: [{ name: LABEL }],
    changed_files: 1,
  };
  const labeled = (at, login = OWNER, type = 'User') => ({
    event: 'labeled',
    created_at: at,
    actor: { login, type },
    label: { name: LABEL },
  });

  it('takes the last time the label was added, only while it is on', () => {
    assert.deepEqual(labelAdded(withLabel, [labeled(BEFORE), labeled(AFTER)]), {
      at: AFTER,
      by: OWNER,
      bot: false,
    });
    assert.equal(labelAdded({ ...withLabel, labels: [] }, [labeled(AFTER)]), null);
    assert.equal(labelAdded(withLabel, [labeled(AFTER, 'some-app[bot]', 'Bot')])?.bot, true);
  });
});

describe('labelPredatesPush', () => {
  it('removes only a label added no later than the push that started the run', () => {
    assert.equal(labelPredatesPush({ at: BEFORE }, PUSHED), true);
    assert.equal(labelPredatesPush({ at: PUSHED }, PUSHED), true);
    // A run that starts late must not remove a label added after a newer push.
    assert.equal(labelPredatesPush({ at: AFTER }, PUSHED), false);
    assert.equal(labelPredatesPush(null, PUSHED), false);
  });
});

describe('headSeenAt', () => {
  const pr = {
    number: 7,
    state: 'open',
    user: { login: OWNER, type: 'User' },
    head: { sha: HEAD, ref: 'feature', repo: { full_name: REPO } },
    labels: [],
    changed_files: 1,
  };
  const run = (title, at, sha = HEAD, over = {}) => ({
    display_title: title,
    created_at: at,
    head_sha: sha,
    event: 'pull_request_target',
    head_repository: { full_name: REPO },
    ...over,
  });

  it("takes the newest push run of this pull request, not the commit's first sighting", () => {
    assert.equal(
      headSeenAt(
        [
          run('PR gate #7 opened', BEFORE),
          run('PR gate #7 synchronize', PUSHED),
          run('PR gate #7 labeled', AFTER),
        ],
        pr,
      ),
      PUSHED,
    );
    assert.equal(headSeenAt([run('PR gate #7 reopened', PUSHED)], pr), PUSHED);
    assert.equal(headSeenAt([run('PR gate #7 base', PUSHED)], pr), PUSHED);
  });

  it('ignores runs of other pull requests, forks, events and look-alike titles', () => {
    for (const other of [
      run('PR gate #8 synchronize', AFTER),
      run('PR gate #70 synchronize', AFTER),
      run('PR gate #7 synchronize', AFTER, HEAD, { head_repository: { full_name: 'x/y' } }),
      run('PR gate #7 synchronize', AFTER, HEAD, { event: 'workflow_dispatch' }),
      run('PR gate #7 labeled', AFTER),
      run('PR gate #7 edited', AFTER),
      run('x PR gate #7 synchronize', AFTER),
    ]) {
      assert.equal(headSeenAt([run('PR gate #7 synchronize', PUSHED), other], pr), PUSHED);
    }
  });

  it('is unknown when the newest push run is for another commit, or there is none', () => {
    assert.equal(headSeenAt([run('PR gate #7 synchronize', PUSHED, OLD)], pr), null);
    assert.equal(headSeenAt([], pr), null);
  });

  it("matches the titles pr-gate.yml's run-name gives", () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/pr-gate.yml', import.meta.url),
      'utf8',
    );
    assert.ok(workflow.includes("format('PR gate #{0} {1}', github.event.pull_request.number,"));
    assert.ok(workflow.includes("github.event.changes.base && 'base' || github.event.action"));
    // The label removal never waits in a concurrency group; evaluations queue per pull request.
    const invalidate = workflow.slice(
      workflow.indexOf('  invalidate:'),
      workflow.indexOf('  evaluate:'),
    );
    assert.ok(!invalidate.includes('concurrency'));
    assert.ok(workflow.includes('group: pr-gate-${{ github.event.pull_request.number'));
    for (const action of ['opened', 'reopened', 'synchronize', 'base']) {
      assert.ok(PUSH_TITLE.test(`PR gate #12 ${action}`), action);
    }
    assert.equal(PUSH_TITLE.test('PR gate #12 labeled'), false);
  });
});

describe("this repository's own pr-gate.yml", () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/pr-gate.yml', import.meta.url),
    'utf8',
  );
  const block = /risky: \|\n((?: {12}.*\n?)+)/.exec(workflow)?.[1] ?? '';
  const own = matcher(block);

  it('counts every path but the README and the licence as high-risk', () => {
    for (const path of [
      'actions/pr-gate/pr-gate.mjs',
      'actions/pr-gate/action.yml',
      'lib/glob.mjs',
      'biome/base.json',
      'package.json',
      'pnpm-lock.yaml',
      '.github/workflows/ci.yml',
      'docs/x.md',
      'actions/README.md',
    ]) {
      assert.ok(own(path), path);
    }
    assert.ok(!own('README.md'));
    assert.ok(!own('LICENSE'));
  });

  it("runs main's copy of the action, never the pull request's", () => {
    assert.equal(workflow.match(/ref: main\n/g)?.length, 2);
    assert.equal(workflow.match(/uses: \.\/actions\/pr-gate\n/g)?.length, 2);
    assert.ok(!workflow.includes('github.event.pull_request.head'));
  });
});
