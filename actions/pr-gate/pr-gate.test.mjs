import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { fakeGitHub } from '../../lib/fake-github.mjs';
import { main } from './pr-gate.mjs';
import { CONTEXT, LABEL, OWNER } from './rules.mjs';

const REPO = 'transcoda/x';
const HEAD = 'a'.repeat(40);
const CREATED = '2026-11-28T09:00:00Z';
const PUSHED = '2026-11-28T10:00:00Z';
const AFTER = '2026-11-28T10:05:00Z';
const P = `/repos/${REPO}`;
const RUNS = `GET ${P}/actions/workflows/pr-gate.yml/runs?event=pull_request_target&branch=feature&created=%3E%3D2026-11-28T09%3A00%3A00Z&per_page=100`;

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-gate-'));
  mock.method(console, 'log', () => {});
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
  mock.restoreAll();
});

/** The env of a run for this event, its payload written where GITHUB_EVENT_PATH points. */
function env(event, payload, over = {}) {
  const path = join(dir, `${event}-${Math.random()}.json`);
  writeFileSync(path, JSON.stringify(payload));
  return {
    GITHUB_TOKEN: 't',
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: event,
    GITHUB_EVENT_PATH: path,
    GITHUB_RUN_ID: '99',
    GATE_STEP: 'evaluate',
    RISKY: '.github/**\nscripts/**',
    ...over,
  };
}

const pull = (over = {}) => ({
  number: 7,
  state: 'open',
  created_at: CREATED,
  user: { login: OWNER, type: 'User' },
  head: { sha: HEAD, ref: 'feature', repo: { full_name: REPO } },
  base: { ref: 'main' },
  labels: [],
  changed_files: 1,
  ...over,
});
const labeled = (at) => ({
  event: 'labeled',
  created_at: at,
  actor: { login: OWNER, type: 'User' },
  label: { name: LABEL },
});
const pushRun = {
  display_title: 'PR gate #7 synchronize',
  created_at: PUSHED,
  head_sha: HEAD,
  event: 'pull_request_target',
  head_repository: { full_name: REPO },
};

/** The routes of one evaluation of pull request 7; `over` replaces some. */
function routes(over = {}) {
  return {
    [`GET ${P}/pulls/7`]: pull(),
    [`GET ${P}/pulls/7/files?per_page=100`]: [{ filename: 'src/x.ts' }],
    [`GET ${P}/issues/7/events?per_page=100`]: [],
    [`GET ${P}/pulls/7/reviews?per_page=100`]: [],
    [RUNS]: { workflow_runs: [pushRun] },
    [`POST ${P}/statuses/${HEAD}`]: {},
    [`GET ${P}/collaborators/${OWNER}/permission`]: { permission: 'admin' },
    ...over,
  };
}
const statuses = (calls) =>
  calls.filter((c) => c.key.startsWith('POST') && c.key.includes('/statuses/')).map((c) => c.body);
const PR_EVENT = { action: 'labeled', pull_request: { number: 7 } };

describe('evaluate', () => {
  it('marks the status pending, then posts the verdict on the head commit', async () => {
    const gh = fakeGitHub(routes());
    await main(env('pull_request_target', PR_EVENT), gh.fetch);
    assert.deepEqual(statuses(gh.calls), [
      { state: 'pending', context: CONTEXT, description: 'evaluating' },
      { state: 'success', context: CONTEXT, description: 'no high-risk paths' },
    ]);
    assert.ok(gh.calls.every((c) => c.auth === 'Bearer t'));
  });

  it("matches the files against the caller's globs, and takes a label added after the push", async () => {
    const files = { [`GET ${P}/pulls/7/files?per_page=100`]: [{ filename: 'scripts/x.mjs' }] };
    const gh = fakeGitHub(routes(files));
    await main(env('pull_request_target', PR_EVENT), gh.fetch);
    assert.equal(
      statuses(gh.calls)[1].description,
      `changes scripts/x.mjs: needs the ${LABEL} label`,
    );
    const approved = fakeGitHub(
      routes({
        ...files,
        [`GET ${P}/pulls/7`]: pull({ labels: [{ name: LABEL }] }),
        [`GET ${P}/issues/7/events?per_page=100`]: [labeled(AFTER)],
      }),
    );
    await main(env('pull_request_target', PR_EVENT), approved.fetch);
    assert.deepEqual(statuses(approved.calls)[1], {
      state: 'success',
      context: CONTEXT,
      description: `${LABEL} by ${OWNER}`,
    });
    const other = fakeGitHub(routes(files));
    await main(env('pull_request_target', PR_EVENT, { RISKY: 'docs/**' }), other.fetch);
    assert.equal(statuses(other.calls)[1].description, 'no high-risk paths');
  });

  it("an external pull request reads CodeRabbit's threads; release notes only with the prefix", async () => {
    const bot = pull({
      user: { login: 'github-actions[bot]', type: 'Bot' },
      head: { sha: HEAD, ref: 'release-notes/x', repo: { full_name: REPO } },
    });
    const threads = {
      'POST /graphql': {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      },
    };
    const runs = {
      [RUNS.replace('branch=feature', 'branch=release-notes%2Fx')]: { workflow_runs: [] },
    };
    const external = fakeGitHub(routes({ [`GET ${P}/pulls/7`]: bot, ...threads, ...runs }));
    await main(env('pull_request_target', PR_EVENT), external.fetch);
    assert.equal(
      statuses(external.calls)[1].description,
      `external: needs CodeRabbit to review and ${OWNER} to approve the head commit`,
    );
    const notes = fakeGitHub(routes({ [`GET ${P}/pulls/7`]: bot, ...runs }));
    await main(
      env('pull_request_target', PR_EVENT, { RELEASE_NOTES_PREFIX: 'release-notes/' }),
      notes.fetch,
    );
    assert.equal(
      statuses(notes.calls)[1].description,
      `release notes: needs ${OWNER} to approve the head commit`,
    );
    assert.ok(!notes.calls.some((c) => c.key === 'POST /graphql'));
  });

  it('a recording needs only the owner, until it changes another path', async () => {
    const bot = pull({
      user: { login: 'github-actions[bot]', type: 'Bot' },
      head: { sha: HEAD, ref: 'record/x', repo: { full_name: REPO } },
    });
    const verdict = async (filename, over) => {
      const gh = fakeGitHub(
        routes({
          [`GET ${P}/pulls/7`]: bot,
          [`GET ${P}/pulls/7/files?per_page=100`]: [{ filename }],
          [`GET ${P}/pulls/7/reviews?per_page=100`]: [
            {
              id: 1,
              user: { login: OWNER },
              state: 'APPROVED',
              commit_id: HEAD,
              submitted_at: AFTER,
            },
          ],
          'POST /graphql': {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            },
          },
          [RUNS.replace('branch=feature', 'branch=record%2Fx')]: { workflow_runs: [] },
        }),
      );
      await main(env('pull_request_target', PR_EVENT, over), gh.fetch);
      const posted = statuses(gh.calls);
      assert.equal(posted.length, 2);
      return posted[1].description;
    };
    const inputs = { RECORDING_PREFIX: 'record/', RECORDING_PATHS: 'plugins/*/fixtures/**' };
    const fixture = 'plugins/ntfy/fixtures/versions.json';
    const external = 'external: needs CodeRabbit to review the head commit';
    assert.equal(await verdict(fixture, inputs), `no high-risk paths; ${OWNER} approved`);
    assert.equal(await verdict('plugins/ntfy/src/index.ts', inputs), external);
    assert.equal(await verdict(fixture, {}), external);
  });

  it('refuses a recording prefix with no paths before calling the API', async () => {
    const gh = fakeGitHub(routes());
    await assert.rejects(
      main(env('pull_request_target', PR_EVENT, { RECORDING_PREFIX: 'record/' }), gh.fetch),
      /No glob patterns/,
    );
    assert.deepEqual(gh.calls, []);
  });

  it('posts nothing for a closed pull request', async () => {
    const gh = fakeGitHub(routes({ [`GET ${P}/pulls/7`]: pull({ state: 'closed' }) }));
    await main(env('pull_request_target', PR_EVENT), gh.fetch);
    assert.deepEqual(statuses(gh.calls), []);
  });

  it('blocks a pull request that keeps changing while it is evaluated', async () => {
    let reads = 0;
    const gh = fakeGitHub(
      routes({ [`GET ${P}/pulls/7`]: () => pull({ labels: [{ name: `l${reads++}` }] }) }),
    );
    await assert.rejects(main(env('pull_request_target', PR_EVENT), gh.fetch), /kept changing/);
    assert.deepEqual(statuses(gh.calls).at(-1), {
      state: 'failure',
      context: CONTEXT,
      description: 'the pull request kept changing while it was evaluated; run pr-gate again',
    });
  });

  it('after a review, evaluates every open pull request with that head', async () => {
    const gh = fakeGitHub(
      routes({
        [`GET ${P}/pulls?state=open&per_page=100`]: [
          pull(),
          pull({ number: 8, head: { sha: 'f'.repeat(40) } }),
        ],
      }),
    );
    await main(env('workflow_run', { workflow_run: { head_sha: HEAD } }), gh.fetch);
    assert.equal(statuses(gh.calls).length, 2);
    assert.ok(!gh.calls.some((c) => c.key.includes('/pulls/8')));
  });

  it('refuses an unknown step, or no high-risk globs, before calling the API', async () => {
    const gh = fakeGitHub(routes());
    await assert.rejects(
      main(env('pull_request_target', PR_EVENT, { GATE_STEP: 'gate' }), gh.fetch),
      /step must be/,
    );
    await assert.rejects(
      main(env('pull_request_target', PR_EVENT, { RISKY: '' }), gh.fetch),
      /No glob patterns/,
    );
    await assert.rejects(
      main(env('pull_request_target', PR_EVENT, { RISKY: '!x' }), gh.fetch),
      /only exclusions/,
    );
    assert.deepEqual(gh.calls, []);
  });
});

describe('invalidate', () => {
  const push = { action: 'synchronize', pull_request: { number: 7 } };
  const invalidateRoutes = (at) => ({
    [`GET ${P}/pulls/7`]: pull({ labels: [{ name: LABEL }] }),
    [`GET ${P}/issues/7/events?per_page=100`]: [labeled(at)],
    [`GET ${P}/actions/runs/99`]: { created_at: PUSHED },
    [`DELETE ${P}/issues/7/labels/${LABEL}`]: [],
  });
  const step = { GATE_STEP: 'invalidate', RISKY: '' };

  it('removes a label added before the push, and keeps one added after it', async () => {
    const old = fakeGitHub(invalidateRoutes('2026-11-28T09:30:00Z'));
    await main(env('pull_request_target', push, step), old.fetch);
    assert.ok(old.calls.some((c) => c.key === `DELETE ${P}/issues/7/labels/${LABEL}`));
    const fresh = fakeGitHub(invalidateRoutes(AFTER));
    await main(env('pull_request_target', push, step), fresh.fetch);
    assert.ok(!fresh.calls.some((c) => c.key.startsWith('DELETE')));
    assert.deepEqual(statuses(fresh.calls), []);
  });

  it('runs only for a push event', async () => {
    const gh = fakeGitHub(invalidateRoutes(AFTER));
    await assert.rejects(
      main(env('pull_request_target', PR_EVENT, step), gh.fetch),
      /only for a push/,
    );
  });
});
