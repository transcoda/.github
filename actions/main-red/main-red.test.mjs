import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fakeGitHub } from '../../lib/fake-github.mjs';
import { idOf } from '../../lib/issues.mjs';
import { KIND, main, plan } from './main-red.mjs';

const run = (over = {}) => ({
  event: 'push',
  head_branch: 'main',
  conclusion: 'failure',
  name: 'CI',
  path: '.github/workflows/ci.yml',
  html_url: 'https://example.test/runs/1',
  head_sha: 'abcdef0123',
  workflow_id: 42,
  run_number: 7,
  ...over,
});

describe('plan', () => {
  it('opens an issue naming the workflow and the run on the first failure', () => {
    const [a] = plan(run(), 'main', []);
    assert.equal(a.kind, 'create');
    assert.equal(a.title, 'Red main: CI fails');
    assert.ok(a.body.includes('**CI** workflow (`.github/workflows/ci.yml`)'));
    assert.ok(a.body.includes('[run](https://example.test/runs/1), commit abcdef0'));
    assert.equal(idOf(a.body, KIND), '.github/workflows/ci.yml');
  });

  it('comments while it keeps failing, timed out or failing to start included', () => {
    const open = [{ number: 4, id: '.github/workflows/ci.yml' }];
    for (const conclusion of ['failure', 'timed_out', 'startup_failure']) {
      assert.deepEqual(plan(run({ conclusion }), 'main', open), [
        {
          kind: 'comment',
          number: 4,
          body: 'Still failing on `main`: [run](https://example.test/runs/1), commit abcdef0.',
        },
      ]);
    }
  });

  it('closes the issue when the workflow passes again, and only that workflow’s issue', () => {
    const open = [
      { number: 4, id: '.github/workflows/ci.yml' },
      { number: 5, id: '.github/workflows/docker.yml' },
    ];
    assert.deepEqual(
      plan(run({ conclusion: 'success' }), 'main', open).map((a) => [a.kind, a.number]),
      [['close', 4]],
    );
    assert.deepEqual(plan(run({ conclusion: 'success' }), 'main', []), []);
  });

  it('acts on a scheduled run on the default branch too, and says so', () => {
    const [a] = plan(run({ event: 'schedule', name: 'Verify image' }), 'main', []);
    assert.equal(a.kind, 'create');
    assert.equal(a.title, 'Red main: Verify image fails');
    assert.ok(a.body.includes('failed on a scheduled run on `main`'));
    assert.ok(plan(run(), 'main', [])[0].body.includes('failed on a push to `main`'));
    assert.deepEqual(plan(run({ event: 'schedule', head_branch: 'feature' }), 'main', []), []);
    assert.deepEqual(plan(run({ event: 'workflow_dispatch' }), 'main', []), []);
  });

  it('ignores cancelled runs, pull requests, other branches, and a ref after the path', () => {
    assert.deepEqual(plan(run({ conclusion: 'cancelled' }), 'main', []), []);
    assert.deepEqual(plan(run({ event: 'pull_request' }), 'main', []), []);
    assert.deepEqual(plan(run({ head_branch: 'feature' }), 'main', []), []);
    const [a] = plan(run({ path: '.github/workflows/ci.yml@refs/heads/main' }), 'main', []);
    assert.equal(a.id, '.github/workflows/ci.yml');
  });
});

describe('main', () => {
  const list = 'GET /repos/o/r/issues?state=open&labels=main-red&per_page=100&page=1';
  const runs =
    'GET /repos/o/r/actions/workflows/42/runs?branch=main&event=push&status=completed&per_page=1';
  const scheduled =
    'GET /repos/o/r/actions/workflows/42/runs?branch=main&event=schedule&status=completed&per_page=1';
  const env = (over) => ({
    GITHUB_TOKEN: 't',
    GITHUB_REPOSITORY: 'o/r',
    WORKFLOW_RUN: JSON.stringify(run(over)),
    DEFAULT_BRANCH: 'main',
  });

  it('an older success that finishes after a newer failure leaves the issue open', async () => {
    const gh = fakeGitHub({
      [runs]: { workflow_runs: [{ run_number: 8, conclusion: 'failure' }] },
      [scheduled]: { workflow_runs: [] },
      [list]: [{ number: 4, body: '<!-- main-red: .github/workflows/ci.yml -->' }],
    });
    const lines = [];
    await main(env({ conclusion: 'success' }), gh.fetch, (l) => lines.push(l));
    assert.deepEqual(gh.calls.map((c) => c.key).sort(), [runs, scheduled].sort());
    assert.equal(lines.at(-1), 'A newer run (#8, failure) finished first: it decides.');
  });

  it('acts when the run is the newest finished one', async () => {
    const gh = fakeGitHub({
      [runs]: { workflow_runs: [{ run_number: 7, conclusion: 'success' }] },
      [scheduled]: { workflow_runs: [{ run_number: 3, conclusion: 'failure' }] },
      [list]: [{ number: 4, body: '<!-- main-red: .github/workflows/ci.yml -->' }],
      'POST /repos/o/r/issues/4/comments': {},
      'PATCH /repos/o/r/issues/4': {},
    });
    const lines = [];
    await main(env({ conclusion: 'success' }), gh.fetch, (l) => lines.push(l));
    assert.equal(lines.at(-1), 'closed #4');
  });

  it('opens the issue with the label', async () => {
    const gh = fakeGitHub({
      [runs]: { workflow_runs: [] },
      [scheduled]: { workflow_runs: [] },
      [list]: [],
      'POST /repos/o/r/issues': { number: 12 },
    });
    const lines = [];
    await main(
      {
        GITHUB_TOKEN: 't',
        GITHUB_REPOSITORY: 'o/r',
        WORKFLOW_RUN: JSON.stringify(run()),
        DEFAULT_BRANCH: 'main',
      },
      gh.fetch,
      (l) => lines.push(l),
    );
    assert.deepEqual(lines, ['CI (push to main): failure', 'opened #12: Red main: CI fails']);
    assert.deepEqual(gh.calls.find((c) => c.key === 'POST /repos/o/r/issues').body.labels, [
      'main-red',
    ]);
  });

  it('does not call GitHub for a run that is not a push to the default branch', async () => {
    const gh = fakeGitHub({});
    await main(
      { WORKFLOW_RUN: JSON.stringify(run({ event: 'pull_request' })), DEFAULT_BRANCH: 'main' },
      gh.fetch,
      () => {},
    );
    assert.equal(gh.calls.length, 0);
  });

  it('a late run of one event defers to a newer run of the other', async () => {
    // Scheduled #7 succeeds after push #8 failed: it must not close #8's issue.
    const gh = fakeGitHub({
      [runs]: { workflow_runs: [{ run_number: 8, conclusion: 'failure' }] },
      [scheduled]: { workflow_runs: [{ run_number: 7, conclusion: 'success' }] },
    });
    const lines = [];
    await main(env({ event: 'schedule', conclusion: 'success' }), gh.fetch, (l) => lines.push(l));
    assert.equal(lines.at(-1), 'A newer run (#8, failure) finished first: it decides.');
    // Push #6 fails after scheduled #7 passed: it must not open an issue.
    const gh2 = fakeGitHub({
      [runs]: { workflow_runs: [{ run_number: 6, conclusion: 'failure' }] },
      [scheduled]: { workflow_runs: [{ run_number: 7, conclusion: 'success' }] },
    });
    const lines2 = [];
    await main(env({ run_number: 6 }), gh2.fetch, (l) => lines2.push(l));
    assert.equal(lines2.at(-1), 'A newer run (#7, success) finished first: it decides.');
  });

  it('needs a workflow_run event', async () => {
    await assert.rejects(
      main({ WORKFLOW_RUN: 'null' }, fakeGitHub({}).fetch, () => {}),
      /workflow_run/,
    );
  });
});
