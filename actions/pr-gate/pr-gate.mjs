// Posts the `pr-gate` commit status on a pull request's head commit (the rules are in rules.mjs).
// Run by action.yml in the caller's pr-gate.yml, from the default branch's copy of that workflow
// only (pull_request_target, workflow_run, workflow_dispatch on main). It reads the pull request
// through the API and never checks out or runs its code.
//   node pr-gate.mjs
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_RUN_ID (set by
// Actions); GATE_STEP (`invalidate` or `evaluate`), RISKY (the high-risk path globs, one per line;
// needed to evaluate), RELEASE_NOTES_PREFIX (empty: no release-notes authors), RECORDING_PREFIX and
// RECORDING_PATHS (empty prefix: no recording authors; the path globs they may change), REQUIRED_CHECKS and
// PATH_FILTERED_CHECKS (check-run names, one per line, that must pass on the head; checks.mjs),
// PR_NUMBER (a run by hand), INVALIDATE_RESULT (the `invalidate` job's result, for the evaluate step).
import { readFileSync } from 'node:fs';
import { matcher } from '../../lib/glob.mjs';
import { isMain } from '../../lib/main.mjs';
import { checkNames, checkResults, checksKey, headCheckRuns } from './checks.mjs';
import {
  approvedOnHead,
  authorOf,
  CONTEXT,
  coderabbitOnHead,
  decide,
  headSeenAt,
  inputsKey,
  LABEL,
  labelAdded,
  labelPredatesPush,
  OWNER,
  recordingOrExternal,
  riskyPaths,
  targets,
  unresolvedCodeRabbitThreads,
  WORKFLOW,
} from './rules.mjs';

const MAINTAINER_PERMISSIONS = ['admin', 'maintain', 'write'];

/** @typedef {{ isRisky: (path: string) => boolean, releaseNotesPrefix: string,
 *   recordingPrefix: string, isRecording: (path: string) => boolean,
 *   requiredChecks: string[], pathFilteredChecks: string[] }} Config */

/** A caller of the REST and GraphQL API with the token; `fetchImpl` is replaced in tests. */
export function api(token, fetchImpl = globalThis.fetch) {
  return (path, init = {}) => {
    // The token only ever goes to the API: a next-page link must point there too.
    const url = path.startsWith('/') ? `https://api.github.com${path}` : path;
    if (!url.startsWith('https://api.github.com/')) throw new Error(`refusing to call ${url}`);
    return fetchImpl(url, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'transcoda-pr-gate',
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
  };
}

async function json(call, path) {
  const res = await call(path);
  if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  return await res.json();
}

async function all(call, path) {
  const out = [];
  let next = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
  while (next) {
    const res = await call(next);
    if (!res.ok) throw new Error(`GET ${next}: ${res.status} ${await res.text()}`);
    out.push(...(await res.json()));
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
  }
  return out;
}

/** Every page of a workflow-runs listing (the runs sit under `workflow_runs`). */
async function allRuns(call, path) {
  const out = [];
  let next = `${path}&per_page=100`;
  while (next) {
    const res = await call(next);
    if (!res.ok) throw new Error(`GET ${next}: ${res.status} ${await res.text()}`);
    out.push(...(await res.json()).workflow_runs);
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
  }
  return out;
}

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated comments(first: 1) { nodes { author { login } } } }
      }
    }
  }
}`;

/** Every review thread on the pull request, through GraphQL (REST does not show resolution). */
async function reviewThreads(call, repo, number) {
  const [owner, name] = repo.split('/');
  const out = [];
  let after = null;
  do {
    const res = await call('/graphql', {
      method: 'POST',
      body: { query: THREADS_QUERY, variables: { owner, name, number, after } },
    });
    if (!res.ok) throw new Error(`review threads: ${res.status} ${await res.text()}`);
    const body = await res.json();
    const page = body.data?.repository?.pullRequest?.reviewThreads;
    if (body.errors || !page) throw new Error(`review threads: ${JSON.stringify(body.errors)}`);
    out.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return out;
}

async function maintainer(call, repo, login) {
  const res = await call(`/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
  if (!res.ok) return false;
  const body = await res.json();
  return MAINTAINER_PERMISSIONS.includes(body.permission ?? '');
}

/**
 * After a push (or an open, reopen or new base): removes the label when it was added no later
 * than the push that started this run (`runId`, created by GitHub when the event happened).
 */
async function invalidate(call, repo, number, runId) {
  const [pr, events, run] = await Promise.all([
    json(call, `/repos/${repo}/pulls/${number}`),
    all(call, `/repos/${repo}/issues/${number}/events`),
    json(call, `/repos/${repo}/actions/runs/${encodeURIComponent(runId)}`),
  ]);
  const added = labelAdded(pr, events);
  if (!added) return;
  if (!labelPredatesPush(added, run.created_at)) {
    console.log(
      `#${number}: kept ${LABEL}, added at ${added.at}, after this push (${run.created_at})`,
    );
    return;
  }
  const res = await call(`/repos/${repo}/issues/${number}/labels/${LABEL}`, { method: 'DELETE' });
  if (!res.ok && res.status !== 404)
    throw new Error(`removing ${LABEL}: ${res.status} ${await res.text()}`);
  if (res.ok) console.log(`#${number}: removed ${LABEL} after a push`);
}

async function postStatus(call, repo, sha, verdict) {
  const res = await call(`/repos/${repo}/statuses/${sha}`, {
    method: 'POST',
    body: { state: verdict.state, context: CONTEXT, description: verdict.description },
  });
  if (!res.ok) throw new Error(`posting the status: ${res.status} ${await res.text()}`);
}

/**
 * Evaluates one pull request and posts the status on its head commit. It first marks the status
 * pending, so an evaluation that fails half-way leaves a blocking status, never an earlier success.
 */
async function gate(call, repo, number, config) {
  // An evaluation started by a review or a finished workflow queues by head commit, not by pull
  // request, so it can run beside one started by the pull request and post after it. After posting,
  // each reads the pull request again: if its head, base, labels, reviews, CodeRabbit's open
  // threads or the named check runs moved while it worked, it evaluates again, so the last status posted is never from older inputs.
  for (let round = 1; ; round++) {
    const seen = await evaluateOnce(call, repo, number, config);
    if (seen === undefined) return;
    let pr;
    let key;
    try {
      pr = await json(call, `/repos/${repo}/pulls/${number}`);
      key = await currentKey(call, repo, pr, config);
    } catch (error) {
      // Without the re-read, an overlapping evaluation's older success could stay: block instead.
      await postStatus(call, repo, seen.sha, {
        state: 'failure',
        description: 'could not read the pull request again after the verdict; run pr-gate again',
      }).catch((e) => console.log(`posting the failure: ${e.message}`));
      throw error;
    }
    if (pr.state !== 'open' || key === seen.key) return;
    if (round === 3) {
      // Never leave a verdict from older inputs: block until the next event evaluates again.
      await postStatus(call, repo, pr.head.sha, {
        state: 'failure',
        description: 'the pull request kept changing while it was evaluated; run pr-gate again',
      });
      throw new Error(`#${number} kept changing while it was evaluated`);
    }
    console.log(`#${number} changed while it was evaluated; evaluating again`);
  }
}

/**
 * The inputs key of the pull request as it is now: its reviews, its last push (a push or reopen
 * started meanwhile, whose label removal may have failed, makes an older verdict stale) and, when
 * external or on a recording branch, CodeRabbit's threads (the same condition as evaluateOnce's).
 */
async function currentKey(call, repo, pr, config) {
  const claimed = authorOf(pr, repo, config.releaseNotesPrefix, config.recordingPrefix);
  const [reviews, threads, runs, checks] = await Promise.all([
    all(call, `/repos/${repo}/pulls/${pr.number}/reviews`),
    readsThreads(claimed) ? reviewThreads(call, repo, pr.number) : [],
    pushRuns(call, repo, pr),
    ciChecks(call, repo, pr.head.sha, config),
  ]);
  return inputsKey(
    pr,
    reviews,
    unresolvedCodeRabbitThreads(threads),
    headSeenAt(runs, pr),
    checks && checksKey(checks),
  );
}

/**
 * Whether CodeRabbit's threads are read: for an external pull request, and for one on a recording
 * branch, which its files may still make external.
 */
function readsThreads(claimed) {
  return claimed === 'external' || claimed === 'recording';
}

/** What the named check runs say on the head (checks.mjs); undefined when the caller names none. */
async function ciChecks(call, repo, sha, config) {
  if (config.requiredChecks.length === 0 && config.pathFilteredChecks.length === 0)
    return undefined;
  const runs = await headCheckRuns(call, repo, sha);
  return checkResults(config.requiredChecks, config.pathFilteredChecks, runs);
}

/** The pull request's own pr-gate runs: on its head branch, since it was opened. */
function pushRuns(call, repo, pr) {
  const query = new URLSearchParams({ event: 'pull_request_target' });
  if (pr.head.ref) query.set('branch', pr.head.ref);
  if (pr.created_at) query.set('created', `>=${pr.created_at}`);
  return allRuns(call, `/repos/${repo}/actions/workflows/${WORKFLOW}/runs?${query}`);
}

/**
 * One evaluation; returns the head it posted on and the key of the inputs it read, or nothing for
 * a closed pull request.
 */
async function evaluateOnce(call, repo, number, config) {
  const pr = await json(call, `/repos/${repo}/pulls/${number}`);
  if (pr.state !== 'open') {
    console.log(`#${number} is ${pr.state}; nothing to do`);
    return undefined;
  }
  const sha = pr.head.sha;
  await postStatus(call, repo, sha, { state: 'pending', description: 'evaluating' });
  const [files, events, reviews, runs, checks] = await Promise.all([
    all(call, `/repos/${repo}/pulls/${number}/files`),
    all(call, `/repos/${repo}/issues/${number}/events`),
    all(call, `/repos/${repo}/pulls/${number}/reviews`),
    pushRuns(call, repo, pr),
    ciChecks(call, repo, sha, config),
  ]);
  const seenAt = headSeenAt(runs, pr);
  const added = labelAdded(pr, events);
  const truncated = files.length < pr.changed_files;
  const claimed = authorOf(pr, repo, config.releaseNotesPrefix, config.recordingPrefix);
  const author =
    claimed === 'recording' ? recordingOrExternal(files, truncated, config.isRecording) : claimed;
  // Only an external pull request needs CodeRabbit; its threads cost a GraphQL call per 100.
  const threads = readsThreads(claimed) ? await reviewThreads(call, repo, number) : [];
  const facts = {
    risky: riskyPaths(files, config.isRisky),
    truncated,
    label: added && {
      at: added.at,
      by: added.by,
      maintainer: !added.bot && (await maintainer(call, repo, added.by)),
    },
    headSeenAt: seenAt ?? new Date().toISOString(),
    author,
    coderabbit: {
      review: coderabbitOnHead(reviews, sha),
      unresolved: unresolvedCodeRabbitThreads(threads),
    },
    ownerApproved: approvedOnHead(reviews, sha, OWNER),
    checks,
  };
  const verdict = decide(facts);
  console.log(`#${number} at ${sha}: ${verdict.state}: ${verdict.description}`);
  console.log(JSON.stringify(facts));
  await postStatus(call, repo, sha, verdict);
  const key = inputsKey(
    pr,
    reviews,
    facts.coderabbit.unresolved,
    seenAt,
    checks && checksKey(checks),
  );
  return { sha, key };
}

/**
 * After the `invalidate` job failed or was cancelled: posts a failure on the pull request's head (as
 * the API has it, else as the event payload has it), so an earlier success on a reopened, unchanged
 * head can't stay. A failure only blocks, so the payload's commit is good enough for it.
 */
async function blockHead(call, repo, number, payload) {
  const fromPayload = payload.pull_request?.head?.sha;
  let sha =
    typeof fromPayload === 'string' && /^[0-9a-f]{40}$/.test(fromPayload) ? fromPayload : '';
  try {
    sha = (await json(call, `/repos/${repo}/pulls/${number}`)).head.sha;
  } catch (e) {
    console.log(
      `#${number}: reading the pull request failed (${e.message}); using the event's head`,
    );
  }
  if (!sha) throw new Error(`#${number}: no head commit to block`);
  await postStatus(call, repo, sha, {
    state: 'failure',
    description: 'removing the risk-approved label after a push failed; run pr-gate again',
  });
}

/**
 * The configuration from the env: the high-risk path test, the release-notes and recording branch
 * prefixes, the paths a recording may change (a prefix without any is an error) and the check runs
 * to wait for.
 * @returns {Config}
 */
export function configFrom(env) {
  const recordingPrefix = env.RECORDING_PREFIX ?? '';
  return {
    isRisky: matcher(env.RISKY ?? ''),
    releaseNotesPrefix: env.RELEASE_NOTES_PREFIX ?? '',
    recordingPrefix,
    isRecording: recordingPrefix === '' ? () => false : matcher(env.RECORDING_PATHS ?? ''),
    requiredChecks: checkNames(env.REQUIRED_CHECKS ?? ''),
    pathFilteredChecks: checkNames(env.PATH_FILTERED_CHECKS ?? '').filter(
      (n) => !checkNames(env.REQUIRED_CHECKS ?? '').includes(n),
    ),
  };
}

export async function main(env = process.env, fetchImpl = globalThis.fetch) {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_RUN_ID } =
    env;
  const { PR_NUMBER, GATE_STEP, INVALIDATE_RESULT } = env;
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !GITHUB_EVENT_NAME || !GITHUB_EVENT_PATH) {
    throw new Error(
      'run in GitHub Actions: GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME and GITHUB_EVENT_PATH',
    );
  }
  if (GATE_STEP !== 'invalidate' && GATE_STEP !== 'evaluate') {
    throw new Error(`step must be invalidate or evaluate, not ${JSON.stringify(GATE_STEP)}`);
  }
  // Read before anything is posted: no high-risk globs is a broken workflow, not "no risk".
  const config = GATE_STEP === 'evaluate' ? configFrom(env) : undefined;
  const call = api(GITHUB_TOKEN, fetchImpl);
  const payload = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
  const t = targets(GITHUB_EVENT_NAME, payload, PR_NUMBER);
  let numbers = t.numbers ?? [];
  if (t.headSha) {
    // A review changed: every open pull request whose head is that commit, as the API lists them.
    const open = await all(call, `/repos/${GITHUB_REPOSITORY}/pulls?state=open`);
    numbers = open.filter((p) => p.head.sha === t.headSha).map((p) => p.number);
    if (numbers.length === 0) console.log(`no open pull request has head ${t.headSha}`);
  }
  // Two steps, two jobs in pr-gate.yml: `invalidate` (push runs only, never queued behind
  // anything) and `evaluate` (one at a time per pull request).
  if (
    config !== undefined &&
    (INVALIDATE_RESULT === 'failure' || INVALIDATE_RESULT === 'cancelled')
  ) {
    // The label may still be on after this push, so no verdict can be trusted: block the head.
    for (const n of numbers) await blockHead(call, GITHUB_REPOSITORY, n, payload);
    throw new Error(`the invalidate job's result was ${INVALIDATE_RESULT}; blocked the head`);
  }
  if (config === undefined) {
    if (!t.removeLabel || !GITHUB_RUN_ID) throw new Error('invalidate runs only for a push event');
    for (const n of numbers) await invalidate(call, GITHUB_REPOSITORY, n, GITHUB_RUN_ID);
  } else {
    for (const n of numbers) await gate(call, GITHUB_REPOSITORY, n, config);
  }
}

if (isMain(import.meta.url)) await main();
