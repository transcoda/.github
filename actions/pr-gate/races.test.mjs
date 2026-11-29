// The races of transcoda/transcoda#393: an earlier success must never outlive its inputs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { fakeGitHub } from '../../lib/fake-github.mjs';
import { main } from './pr-gate.mjs';
import { CONTEXT, OWNER } from './rules.mjs';

const REPO = 'transcoda/x';
const HEAD = 'a'.repeat(40);
const P = `/repos/${REPO}`;
const RUNS = `GET ${P}/actions/workflows/pr-gate.yml/runs?event=pull_request_target&branch=feature&created=%3E%3D2026-11-28T09%3A00%3A00Z&per_page=100`;

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr-gate-races-'));
  mock.method(console, 'log', () => {});
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
  mock.restoreAll();
});

function env(payload, over = {}) {
  const path = join(dir, `${Math.random()}.json`);
  writeFileSync(path, JSON.stringify(payload));
  return {
    GITHUB_TOKEN: 't',
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: 'pull_request_target',
    GITHUB_EVENT_PATH: path,
    GITHUB_RUN_ID: '99',
    GATE_STEP: 'evaluate',
    RISKY: '.github/**',
    ...over,
  };
}

const pull = (over = {}) => ({
  number: 7,
  state: 'open',
  created_at: '2026-11-28T09:00:00Z',
  user: { login: OWNER, type: 'User' },
  head: { sha: HEAD, ref: 'feature', repo: { full_name: REPO } },
  base: { ref: 'main' },
  labels: [],
  changed_files: 1,
  ...over,
});
const threadsPage = (nodes) => ({
  data: {
    repository: {
      pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } },
    },
  },
});
const coderabbitThread = (isResolved) => ({
  isResolved,
  isOutdated: false,
  comments: { nodes: [{ author: { login: 'coderabbitai' } }] },
});

function routes(over = {}) {
  return {
    [`GET ${P}/pulls/7`]: pull(),
    [`GET ${P}/pulls/7/files?per_page=100`]: [{ filename: 'src/x.ts' }],
    [`GET ${P}/issues/7/events?per_page=100`]: [],
    [`GET ${P}/pulls/7/reviews?per_page=100`]: [],
    [RUNS]: { workflow_runs: [] },
    [`POST ${P}/statuses/${HEAD}`]: {},
    ...over,
  };
}
const statuses = (calls) =>
  calls
    .filter((c) => c.key.startsWith('POST') && c.key.includes('/statuses/'))
    .map((c) => ({ sha: c.key.split('/').at(-1), ...c.body }));
const REOPEN = { action: 'reopened', pull_request: { number: 7, head: { sha: HEAD } } };

describe('when the invalidate job failed', () => {
  for (const result of ['failure', 'cancelled']) {
    it(`posts a failure on the head instead of a verdict (${result})`, async () => {
      const gh = fakeGitHub(routes());
      await assert.rejects(
        main(env(REOPEN, { INVALIDATE_RESULT: result }), gh.fetch),
        new RegExp(`result was ${result}`),
      );
      assert.deepEqual(statuses(gh.calls), [
        {
          sha: HEAD,
          state: 'failure',
          context: CONTEXT,
          description: 'removing the risk-approved label after a push failed; run pr-gate again',
        },
      ]);
      assert.ok(!gh.calls.some((c) => c.key.includes('/files')));
    });
  }

  it("falls back to the event's head when the pull request can't be read", async () => {
    const gh = fakeGitHub({ [`POST ${P}/statuses/${HEAD}`]: {} });
    await assert.rejects(main(env(REOPEN, { INVALIDATE_RESULT: 'failure' }), gh.fetch));
    assert.equal(statuses(gh.calls)[0]?.state, 'failure');
  });

  it('evaluates as usual after a success or a skipped invalidate', async () => {
    for (const result of ['success', 'skipped', '']) {
      const gh = fakeGitHub(routes());
      await main(env(REOPEN, { INVALIDATE_RESULT: result }), gh.fetch);
      assert.equal(statuses(gh.calls).at(-1)?.state, 'success', result);
    }
  });

  it('pr-gate.yml runs evaluate whatever invalidate did, and passes its result', () => {
    const workflow = readFileSync(
      new URL('../../.github/workflows/pr-gate.yml', import.meta.url),
      'utf8',
    );
    const evaluate = workflow.slice(workflow.indexOf('  evaluate:'));
    assert.ok(!evaluate.includes("needs.invalidate.result != 'failure'"));
    assert.ok(evaluate.includes('invalidate-result: ${{ needs.invalidate.result }}'));
  });
});

describe('when the re-read after the verdict fails', () => {
  it('posts a failure on the head it evaluated', async () => {
    let reads = 0;
    const gh = fakeGitHub(
      routes({
        [`GET ${P}/pulls/7`]: () => {
          reads++;
          if (reads > 1) throw new Error('boom');
          return pull();
        },
      }),
    );
    // The fake turns a throwing route into a rejected fetch.
    await assert.rejects(main(env({ action: 'labeled', pull_request: { number: 7 } }), gh.fetch));
    assert.deepEqual(
      statuses(gh.calls).map((s) => s.state),
      ['pending', 'success', 'failure'],
    );
    assert.equal(statuses(gh.calls).at(-1)?.sha, HEAD);
  });
});

describe("CodeRabbit's threads in the freshness key", () => {
  it('evaluates an external pull request again when a thread reopens meanwhile', async () => {
    let graphql = 0;
    const external = pull({ user: { login: 'someone', type: 'User' } });
    const gh = fakeGitHub(
      routes({
        [`GET ${P}/pulls/7`]: external,
        [`GET ${P}/pulls/7/reviews?per_page=100`]: [
          { id: 1, user: { login: OWNER }, state: 'APPROVED', commit_id: HEAD, submitted_at: 'a' },
          {
            id: 2,
            user: { login: 'coderabbitai[bot]' },
            state: 'COMMENTED',
            commit_id: HEAD,
            submitted_at: 'b',
          },
        ],
        // Resolved for the first evaluation; reopened when the gate reads the threads again.
        'POST /graphql': () => threadsPage([coderabbitThread(graphql++ === 0)]),
      }),
    );
    await main(env({ action: 'labeled', pull_request: { number: 7 } }), gh.fetch);
    const posted = statuses(gh.calls);
    assert.deepEqual(
      posted.map((s) => s.state),
      ['pending', 'success', 'pending', 'failure'],
    );
    assert.equal(posted.at(-1)?.description, 'external: CodeRabbit has 1 unresolved thread');
  });
});
