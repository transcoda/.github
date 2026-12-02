import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { fakeGitHub } from '../../lib/fake-github.mjs';
import { checkNames, checkResults } from './checks.mjs';
import { configFrom, main } from './pr-gate.mjs';
import { CONTEXT, decide, OWNER } from './rules.mjs';

// The CI rule (transcoda/transcoda#497): pr-gate waits for the named check runs on the head.
const REPO = 'transcoda/x';
const HEAD = 'a'.repeat(40);
const P = `/repos/${REPO}`;
const RUNS = `GET ${P}/actions/workflows/pr-gate.yml/runs?event=pull_request_target&branch=feature&created=%3E%3D2026-11-28T09%3A00%3A00Z&per_page=100`;
const CHECKS = `GET ${P}/commits/${HEAD}/check-runs?filter=all&per_page=100`;

const run = (id, name, status, conclusion = null, slug = 'github-actions') => ({
  id,
  name,
  status,
  conclusion,
  app: { slug },
});

describe('checkNames', () => {
  it('takes one name per line, without blanks, comments or repeats', () => {
    assert.deepEqual(checkNames('check\n\n  e2e  \n# a note\ncheck\n'), ['check', 'e2e']);
    assert.deepEqual(checkNames(''), []);
  });

  it('a name in both inputs is required', () => {
    const config = configFrom({
      RISKY: '**',
      REQUIRED_CHECKS: 'e2e',
      PATH_FILTERED_CHECKS: 'e2e\nx',
    });
    assert.deepEqual(config.requiredChecks, ['e2e']);
    assert.deepEqual(config.pathFilteredChecks, ['x']);
  });
});

describe('checkResults', () => {
  it('waits for a required run that has not started or is running', () => {
    assert.deepEqual(checkResults(['check', 'e2e'], [], [run(1, 'check', 'in_progress')]), {
      failed: [],
      pending: ['check', 'e2e'],
      passed: [],
    });
  });

  it('names each run that failed, was cancelled or timed out', () => {
    const runs = [
      run(1, 'check', 'completed', 'failure'),
      run(2, 'e2e', 'completed', 'timed_out'),
      run(3, 'lint', 'completed', 'cancelled'),
    ];
    assert.deepEqual(checkResults(['check', 'e2e', 'lint'], [], runs).failed, [
      'check (failure)',
      'e2e (timed out)',
      'lint (cancelled)',
    ]);
    assert.deepEqual(
      checkResults(['x'], [], [run(1, 'x', 'completed', 'action_required')]).failed,
      ['x (action required)'],
    );
  });

  it('passes a success, a neutral run and a job skipped by its if', () => {
    const runs = [
      run(1, 'check', 'completed', 'success'),
      run(2, 'e2e', 'completed', 'skipped'),
      run(3, 'n', 'completed', 'neutral'),
    ];
    assert.deepEqual(checkResults(['check', 'e2e', 'n'], [], runs).passed, ['check', 'e2e', 'n']);
  });

  it('takes the newest run of a name: a passing re-run clears the failure', () => {
    const runs = [run(5, 'e2e', 'completed', 'success'), run(2, 'e2e', 'completed', 'failure')];
    assert.deepEqual(checkResults(['e2e'], [], runs).passed, ['e2e']);
    const rerun = [run(2, 'e2e', 'completed', 'success'), run(5, 'e2e', 'queued')];
    assert.deepEqual(checkResults(['e2e'], [], rerun).pending, ['e2e']);
  });

  it("counts only GitHub Actions' runs, not another app's of the same name", () => {
    const runs = [
      run(1, 'e2e', 'completed', 'failure'),
      run(9, 'e2e', 'completed', 'success', 'some-app'),
    ];
    assert.deepEqual(checkResults(['e2e'], [], runs).failed, ['e2e (failure)']);
    assert.deepEqual(checkResults(['check'], [], [run(1, 'check', 'completed', 'success', 'x')]), {
      failed: [],
      pending: ['check'],
      passed: [],
    });
  });

  it('a path-filtered run that never started does not apply; one that ran must pass', () => {
    assert.deepEqual(checkResults([], ['ffmpeg'], []), { failed: [], pending: [], passed: [] });
    assert.deepEqual(checkResults([], ['ffmpeg'], [run(1, 'ffmpeg', 'queued')]).pending, [
      'ffmpeg',
    ]);
    assert.deepEqual(
      checkResults([], ['ffmpeg'], [run(1, 'ffmpeg', 'completed', 'failure')]).failed,
      ['ffmpeg (failure)'],
    );
  });
});

describe('decide with check runs', () => {
  const facts = {
    risky: [],
    truncated: false,
    label: null,
    headSeenAt: '2026-11-28T10:00:00Z',
    author: 'owner',
    coderabbit: { review: 'none', unresolved: 0 },
    ownerApproved: false,
  };
  const checks = (over) => ({ failed: [], pending: [], passed: [], ...over });

  it('is pending while a run is unfinished, and a success once all passed', () => {
    assert.deepEqual(decide({ ...facts, checks: checks({ pending: ['check', 'e2e'] }) }), {
      state: 'pending',
      description: 'waiting for check, e2e',
    });
    assert.deepEqual(decide({ ...facts, checks: checks({ passed: ['check', 'e2e'] }) }), {
      state: 'success',
      description: 'no high-risk paths; check, e2e passed',
    });
  });

  it('fails on a failed run even with its other rules met, and says which', () => {
    const verdict = decide({
      ...facts,
      checks: checks({ failed: ['e2e (failure)'], pending: ['check'] }),
    });
    assert.deepEqual(verdict, { state: 'failure', description: 'failed: e2e (failure)' });
  });

  it('fails on its own rules while the runs are still pending', () => {
    const verdict = decide({
      ...facts,
      risky: ['.github/x.yml'],
      checks: checks({ pending: ['e2e'] }),
    });
    assert.equal(verdict.state, 'failure');
    assert.match(verdict.description, /needs the risk-approved label/);
  });
});

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-gate-checks-'));
  mock.method(console, 'log', () => {});
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
  mock.restoreAll();
});

function env(event, payload, over = {}) {
  const path = join(dir, `${Math.random()}.json`);
  writeFileSync(path, JSON.stringify(payload));
  return {
    GITHUB_TOKEN: 't',
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: event,
    GITHUB_EVENT_PATH: path,
    GITHUB_RUN_ID: '99',
    GATE_STEP: 'evaluate',
    RISKY: '.github/**',
    REQUIRED_CHECKS: 'check\ne2e',
    ...over,
  };
}
const pull = {
  number: 7,
  state: 'open',
  created_at: '2026-11-28T09:00:00Z',
  user: { login: OWNER, type: 'User' },
  head: { sha: HEAD, ref: 'feature', repo: { full_name: REPO } },
  base: { ref: 'main' },
  labels: [],
  changed_files: 1,
};
function routes(checkRuns) {
  return {
    [`GET ${P}/pulls/7`]: pull,
    [`GET ${P}/pulls?state=open&per_page=100`]: [pull],
    [`GET ${P}/pulls/7/files?per_page=100`]: [{ filename: 'docs/x.md' }],
    [`GET ${P}/issues/7/events?per_page=100`]: [],
    [`GET ${P}/pulls/7/reviews?per_page=100`]: [],
    [RUNS]: { workflow_runs: [] },
    [CHECKS]: typeof checkRuns === 'function' ? checkRuns : { check_runs: checkRuns },
    [`POST ${P}/statuses/${HEAD}`]: {},
  };
}
const posted = (calls) =>
  calls.filter((c) => c.key === `POST ${P}/statuses/${HEAD}`).map((c) => c.body);
const LABELED = { action: 'labeled', pull_request: { number: 7 } };
const CI_DONE = { workflow_run: { head_sha: HEAD, event: 'pull_request', name: 'CI' } };

describe('evaluate with required checks', () => {
  it('stays pending while CI runs, and passes after CI ends', async () => {
    const running = fakeGitHub(routes([run(1, 'check', 'in_progress')]));
    await main(env('pull_request_target', LABELED), running.fetch);
    assert.deepEqual(posted(running.calls).at(-1), {
      state: 'pending',
      context: CONTEXT,
      description: 'waiting for check, e2e',
    });
    const done = fakeGitHub(
      routes([run(1, 'check', 'completed', 'success'), run(2, 'e2e', 'completed', 'success')]),
    );
    await main(env('workflow_run', CI_DONE), done.fetch);
    assert.deepEqual(posted(done.calls).at(-1), {
      state: 'success',
      context: CONTEXT,
      description: 'no high-risk paths; check, e2e passed',
    });
  });

  it('fails a failed e2e, then passes when its re-run succeeds', async () => {
    const failed = [run(1, 'check', 'completed', 'success'), run(2, 'e2e', 'completed', 'failure')];
    const gh = fakeGitHub(routes(failed));
    await main(env('workflow_run', CI_DONE), gh.fetch);
    assert.equal(posted(gh.calls).at(-1).description, 'failed: e2e (failure)');
    const rerun = fakeGitHub(routes([...failed, run(3, 'e2e', 'completed', 'success')]));
    await main(env('workflow_run', CI_DONE), rerun.fetch);
    assert.equal(posted(rerun.calls).at(-1).state, 'success');
  });

  it('evaluates again when a run finishes during the evaluation, so pending never stays', async () => {
    let reads = 0;
    const gh = fakeGitHub(
      routes(() => ({
        check_runs:
          reads++ === 0
            ? [run(1, 'check', 'in_progress'), run(2, 'e2e', 'in_progress')]
            : [run(1, 'check', 'completed', 'success'), run(2, 'e2e', 'completed', 'success')],
      })),
    );
    await main(env('pull_request_target', LABELED), gh.fetch);
    assert.deepEqual(
      posted(gh.calls).map((s) => s.state),
      ['pending', 'pending', 'pending', 'success'],
    );
  });

  it('reads no check runs when the caller names none', async () => {
    const gh = fakeGitHub(routes([]));
    await main(env('pull_request_target', LABELED, { REQUIRED_CHECKS: '' }), gh.fetch);
    assert.equal(posted(gh.calls).at(-1).state, 'success');
    assert.ok(!gh.calls.some((c) => c.key.includes('/check-runs')));
  });
});

describe('pr-gate.yml', () => {
  const workflow = readFileSync(
    new URL('../../.github/workflows/pr-gate.yml', import.meta.url),
    'utf8',
  );
  it('re-evaluates when CI ends, reads check runs and waits for check', () => {
    assert.match(workflow, /workflows: \[PR review, CI\]/);
    assert.match(workflow, /checks: read/);
    assert.match(workflow, /required-checks: check\n/);
    assert.match(workflow, /\["pull_request_review", "pull_request"\]/);
  });
});
