// The rules of the `pr-gate` commit status, as pure functions of what pr-gate.mjs reads from the
// API. Two rules:
// 1. A change to a high-risk path (the caller's `risky` globs: CI, release and build tooling,
//    dependencies, tool and agent configs, whatever else the repository counts) needs the
//    `risk-approved` label, added by a maintainer after the head commit was pushed to this pull
//    request. Every push (and a reopen or a new base) removes the label, so an approved change
//    cannot be changed afterwards.
// 2. An external pull request (from a fork, or by anyone but OWNER) needs OWNER's approving review
//    on its current head commit, and CodeRabbit's review of that commit with none of CodeRabbit's
//    review threads left unresolved (CodeRabbit cannot approve here: its auto-approval is a paid
//    feature, and it reads its config from the fork's branch). A later push makes both stale.
//    Renovate's own pull requests (the renovate[bot] app, on a branch of this repository) need
//    only OWNER's approval, and so do a release workflow's release-notes pull requests
//    (github-actions[bot] on a branch of this repository under the caller's `release-notes-prefix`)
//    where the caller names that prefix. A recording workflow's pull requests (the same app, under
//    the caller's `recording-prefix`) need only it too, while every path they change is one of the
//    caller's `recording-paths`; with any other path they are external.
// 3. The check runs the caller names (`required-checks`, `path-filtered-checks`; checks.mjs) have
//    finished and passed on the head commit: until then the status is pending, and a failed,
//    cancelled or timed-out run fails it.
// Core and transcoda-plugins ran this as their own scripts/pr-gate.ts and scripts/pr-gate.mjs;
// equivalence.test.mjs holds the shared action to what those did.

export const OWNER = 'jhadenfeldt';
export const LABEL = 'risk-approved';
export const CONTEXT = 'pr-gate';
export const CODERABBIT = 'coderabbitai[bot]';
/** CodeRabbit's login in GraphQL, which leaves out the `[bot]` suffix. */
const CODERABBIT_GRAPHQL = 'coderabbitai';
/** pr-gate.yml: its runs, named by its `run-name`, record when each push reached a pull request. */
export const WORKFLOW = 'pr-gate.yml';
export const RENOVATE = 'renovate[bot]';
export const ACTIONS_BOT = 'github-actions[bot]';

/**
 * The changed paths (a rename counts with both names) that are high-risk.
 * @param {{ filename: string, previous_filename?: string }[]} files
 * @param {(path: string) => boolean} isRisky
 * @returns {string[]}
 */
export function riskyPaths(files, isRisky) {
  const paths = files.flatMap((f) =>
    f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
  );
  return [...new Set(paths.filter((p) => isRisky(p)))];
}

/**
 * Who opened the pull request. `owner`: OWNER (login exactly OWNER and a User account), from any
 * head, a fork included: the owner can't approve their own pull request, and their own work needs
 * no outside review. `renovate`: the Renovate app (login exactly RENOVATE and a Bot account), from
 * a branch of this repository.
 * `release-notes`: only when `releaseNotesPrefix` is set: ACTIONS_BOT (a Bot account) from a
 * branch of this repository whose name starts with it (plugins' release.yml opens these on
 * `release-notes/`). `recording`: the same for `recordingPrefix` (plugins' record.yml, on
 * `record/`), and only a claim by branch name: `recordingOrExternal` checks its files. Anything
 * else, a fork, a look-alike name or another branch included, is `external`.
 * @param {{ user: { login: string, type: string } | null,
 *   head: { ref?: string, repo: { full_name: string } | null } }} pr
 * @param {string} repository
 * @param {string} [releaseNotesPrefix]
 * @param {string} [recordingPrefix]
 * @returns {'owner' | 'renovate' | 'release-notes' | 'recording' | 'external'}
 */
export function authorOf(pr, repository, releaseNotesPrefix = '', recordingPrefix = '') {
  if (pr.user?.login === OWNER && pr.user.type === 'User') return 'owner';
  if (pr.head.repo?.full_name !== repository) return 'external';
  if (pr.user?.login === RENOVATE && pr.user.type === 'Bot') return 'renovate';
  if (pr.user?.login !== ACTIONS_BOT || pr.user.type !== 'Bot') return 'external';
  const ref = pr.head.ref;
  if (typeof ref !== 'string') return 'external';
  if (releaseNotesPrefix !== '' && ref.startsWith(releaseNotesPrefix)) return 'release-notes';
  if (recordingPrefix !== '' && ref.startsWith(recordingPrefix)) return 'recording';
  return 'external';
}

/**
 * Whether a pull request on a recording branch is one: `recording` when the file list is whole, not
 * empty, and every changed path (a rename counts with both names) is a recording path; otherwise
 * `external`, with all that an external pull request needs.
 * @param {{ filename: string, previous_filename?: string }[]} files
 * @param {boolean} truncated
 * @param {(path: string) => boolean} isRecording
 * @returns {'recording' | 'external'}
 */
export function recordingOrExternal(files, truncated, isRecording) {
  if (truncated || files.length === 0) return 'external';
  const ok = files.every(
    (f) =>
      isRecording(f.filename) &&
      (f.previous_filename === undefined || isRecording(f.previous_filename)),
  );
  return ok ? 'recording' : 'external';
}

/** The last time the label was added, and by whom; null when the label is not on the pull request now. */
export function labelAdded(pr, events) {
  if (!pr.labels.some((l) => l.name === LABEL)) return null;
  const added = events
    .filter((e) => e.event === 'labeled' && e.label?.name === LABEL)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .at(-1);
  if (!added) return null;
  return { at: added.created_at, by: added.actor?.login ?? '', bot: added.actor?.type !== 'User' };
}

/**
 * Whether a push run should remove the label: only when the label was added no later than the push
 * that started the run. A run that starts late (behind other runs) must not remove a label a
 * maintainer added after a newer push.
 */
export function labelPredatesPush(added, pushedAt) {
  return added !== null && Date.parse(added.at) <= Date.parse(pushedAt);
}

/**
 * The run titles pr-gate.yml's `run-name` gives the events that change what the pull request
 * would merge: `PR gate #<number> <opened|reopened|synchronize|base>`.
 */
export const PUSH_TITLE = /^PR gate #([1-9]\d*) (opened|reopened|synchronize|base)$/;

/**
 * When the head commit reached this pull request: the start of the newest pr-gate run for a push
 * (or an open, reopen or new base) of this pull request. GitHub creates the run, with its time and
 * commit, when the event happens, and only main's copy of the workflow names it. Null when the
 * newest such run is for another commit (a push whose run is not listed yet) or there is none:
 * the caller then takes now, so no earlier label counts.
 */
export function headSeenAt(runs, pr) {
  const newest = runs
    .filter(
      (r) =>
        r.event === 'pull_request_target' &&
        r.head_repository?.full_name === pr.head.repo?.full_name &&
        Number(PUSH_TITLE.exec(r.display_title)?.[1]) === pr.number,
    )
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .at(-1);
  return newest?.head_sha === pr.head.sha ? newest.created_at : null;
}

/** Whether `login`'s latest approve, request-changes or dismissal on the head commit is an approval. */
export function approvedOnHead(reviews, headSha, login) {
  const verdicts = reviews
    .filter(
      (r) =>
        r.user?.login === login &&
        r.commit_id === headSha &&
        ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state),
    )
    .sort((a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? ''));
  return verdicts.at(-1)?.state === 'APPROVED';
}

/**
 * CodeRabbit's review of the head commit: `none` when it has not reviewed that commit, `changes`
 * when its latest review there requests changes, `reviewed` otherwise (commented or approved).
 */
export function coderabbitOnHead(reviews, headSha) {
  const latest = reviews
    .filter(
      (r) =>
        r.user?.login === CODERABBIT &&
        r.commit_id === headSha &&
        ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(r.state),
    )
    .sort((a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? ''))
    .at(-1);
  if (!latest) return 'none';
  return latest.state === 'CHANGES_REQUESTED' ? 'changes' : 'reviewed';
}

/** CodeRabbit's unresolved review threads: started by CodeRabbit, outdated ones included. */
export function unresolvedCodeRabbitThreads(threads) {
  return threads.filter((t) => {
    const login = t.comments.nodes[0]?.author?.login;
    return !t.isResolved && (login === CODERABBIT_GRAPHQL || login === CODERABBIT);
  }).length;
}

/**
 * The verdict from the facts: `risky` (high-risk paths changed), `truncated` (the file list was cut
 * short, so assume one), `label` (null, or `{ at, by, maintainer }`), `headSeenAt` (when the head
 * commit was pushed to this pull request), `author` (`owner`, `renovate`, `release-notes`,
 * `recording` or `external`), `coderabbit` (`{ review, unresolved }`), `ownerApproved` (on the head) and `checks`
 * (checks.mjs's `checkResults` on the head; left out when the caller names none). A problem fails
 * the status; with none, a check run not finished yet keeps it pending.
 */
export function decide(f) {
  const problems = [];
  if (f.risky.length > 0 || f.truncated) {
    const what = f.truncated
      ? 'too many files to check'
      : `changes ${f.risky[0]}${f.risky.length > 1 ? ` and ${f.risky.length - 1} more` : ''}`;
    if (!f.label) problems.push(`${what}: needs the ${LABEL} label`);
    else if (!f.label.maintainer)
      problems.push(`${LABEL} was added by ${f.label.by}, not a maintainer`);
    else if (Date.parse(f.label.at) <= Date.parse(f.headSeenAt))
      problems.push(`${LABEL} predates the last push: add it again`);
  }
  if (f.author === 'external') {
    const { review, unresolved } = f.coderabbit;
    const needs = [
      review === 'none' ? 'CodeRabbit to review' : '',
      f.ownerApproved ? '' : `${OWNER} to approve`,
    ].filter(Boolean);
    const missing = [
      needs.length > 0 ? `needs ${needs.join(' and ')} the head commit` : '',
      review === 'changes' ? 'CodeRabbit requests changes on the head commit' : '',
      unresolved > 0
        ? `CodeRabbit has ${unresolved} unresolved thread${unresolved === 1 ? '' : 's'}`
        : '',
    ].filter(Boolean);
    if (missing.length > 0) problems.push(`external: ${missing.join(', ')}`);
  }
  if (f.author === 'renovate' && !f.ownerApproved) {
    problems.push(`Renovate: needs ${OWNER} to approve the head commit`);
  }
  if (f.author === 'release-notes' && !f.ownerApproved) {
    problems.push(`release notes: needs ${OWNER} to approve the head commit`);
  }
  if (f.author === 'recording' && !f.ownerApproved) {
    problems.push(`recording: needs ${OWNER} to approve the head commit`);
  }
  const checks = f.checks ?? { failed: [], pending: [], passed: [] };
  if (checks.failed.length > 0) problems.push(`failed: ${checks.failed.join(', ')}`);
  if (problems.length === 0 && checks.pending.length > 0) {
    return cut('pending', `waiting for ${checks.pending.join(', ')}`);
  }
  if (problems.length === 0) {
    const notes = [
      f.risky.length > 0 || f.truncated ? `${LABEL} by ${f.label?.by}` : 'no high-risk paths',
    ];
    if (f.author === 'external') notes.push(`CodeRabbit reviewed, ${OWNER} approved`);
    if (['renovate', 'release-notes', 'recording'].includes(f.author)) {
      notes.push(`${OWNER} approved`);
    }
    if (checks.passed.length > 0) notes.push(`${checks.passed.join(', ')} passed`);
    return cut('success', notes.join('; '));
  }
  return cut('failure', problems.join('; '));
}

/** A verdict, its description cut to the 140 characters a commit status takes. */
function cut(state, text) {
  return { state, description: text.length > 140 ? `${text.slice(0, 139)}…` : text };
}

/**
 * What a verdict was read from, apart from the files (a push changes the head): two evaluations
 * with the same key read the same pull request. `unresolved` is CodeRabbit's open thread count,
 * read for an external pull request, or one on a recording branch, only (0 otherwise); `seenAt` is `headSeenAt` as read (a
 * reopen keeps the head but starts a new push run); `checks` is checks.mjs's `checksKey` of the
 * head's check runs, null when the caller names none.
 */
export function inputsKey(pr, reviews, unresolved = 0, seenAt = null, checks = null) {
  return JSON.stringify([
    pr.head.sha,
    pr.base?.ref ?? null,
    pr.labels.map((l) => l.name).sort(),
    reviews.map((r) => [r.id ?? null, r.state, r.commit_id]),
    unresolved,
    seenAt,
    checks,
  ]);
}

/**
 * Which pull requests to evaluate, from the event. The payload is only a hint: a number must be a
 * positive integer, a commit 40 hex digits, and the pull request itself is always read from the API.
 */
export function targets(eventName, payload, input) {
  const num = (v) => {
    const n = typeof v === 'string' && /^[1-9]\d{0,9}$/.test(v) ? Number(v) : v;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1)
      throw new Error('no valid pull request number');
    return n;
  };
  if (eventName === 'pull_request_target') {
    const pr = payload.pull_request;
    const action = payload.action;
    const changes = payload.changes;
    // A push, an open, a reopen (the branch may have moved while it was closed) or a new base:
    // the same list as the `invalidate` job's condition in pr-gate.yml.
    const pushed =
      action === 'opened' ||
      action === 'synchronize' ||
      action === 'reopened' ||
      (action === 'edited' && changes?.base !== undefined);
    return { numbers: [num(pr?.number)], removeLabel: pushed };
  }
  // A review changed (PR review) or a workflow whose jobs the gate waits for finished (CI): the
  // pull requests with that head commit.
  if (eventName === 'workflow_run') {
    const run = payload.workflow_run;
    const sha = run?.head_sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha))
      throw new Error('no valid head commit');
    return { headSha: sha, removeLabel: false };
  }
  if (eventName === 'workflow_dispatch') return { numbers: [num(input)], removeLabel: false };
  throw new Error(`unexpected event ${eventName}`);
}
