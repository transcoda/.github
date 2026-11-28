// Keeps one issue open per workflow while its push or scheduled runs on the default branch fail:
// opened on the first failure, commented on while it keeps failing, closed when a run passes again.
// Run by action.yml from a `workflow_run` (completed) event:
//   node main-red.mjs
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY, WORKFLOW_RUN (the event's workflow_run as JSON),
// DEFAULT_BRANCH, LABEL. A run that was neither a push to the default branch nor a scheduled run
// there (pull requests, runs by hand, other branches), or that ended neither
// failed nor passed (cancelled, skipped), changes nothing.
import { client } from '../../lib/github.mjs';
import { apply, marker, openIssues } from '../../lib/issues.mjs';
import { isMain } from '../../lib/main.mjs';

/** The marker kind in an issue body: `<!-- main-red: <workflow file> -->`. */
export const KIND = 'main-red';
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
/** The events whose runs on the default branch count: a push, and a schedule (which runs there). */
export const EVENTS = new Set(['push', 'schedule']);
const what = (event) => (event === 'schedule' ? 'a scheduled run on' : 'a push to');

/**
 * What to do for one completed run. The issue is keyed by the workflow's file, so renaming the
 * workflow keeps its issue.
 * @param {{ event: string, head_branch: string, conclusion: string | null, name: string,
 *   path: string, html_url: string, head_sha: string, workflow_id: number, run_number: number }} run
 * @param {string} defaultBranch
 * @param {import('../../lib/issues.mjs').OpenIssue[]} open
 * @returns {import('../../lib/issues.mjs').Action[]}
 */
export function plan(run, defaultBranch, open) {
  if (!EVENTS.has(run.event) || run.head_branch !== defaultBranch) return [];
  const id = run.path.replace(/@.*$/, '');
  const number = open.find((i) => i.id === id)?.number;
  const where = `[run](${run.html_url}), commit ${run.head_sha.slice(0, 7)}`;
  if (FAILED.has(run.conclusion ?? '')) {
    if (number !== undefined) {
      return [
        { kind: 'comment', number, body: `Still failing on \`${defaultBranch}\`: ${where}.` },
      ];
    }
    return [
      {
        kind: 'create',
        id,
        title: `Red ${defaultBranch}: ${run.name} fails`.slice(0, 250),
        body: `The **${run.name}** workflow (\`${id}\`) failed on ${what(run.event)} \`${defaultBranch}\`: ${where}.\n\nIts log says which step. A failure that passed on the pull request is often a flaky test or a clash between two merges.\n\nThis issue gets a comment for every further failing run and is closed when the workflow passes on \`${defaultBranch}\` again.\n\n${marker(KIND, id)}`,
      },
    ];
  }
  if (run.conclusion === 'success' && number !== undefined) {
    return [{ kind: 'close', number, body: `Passes again on \`${defaultBranch}\`: ${where}.` }];
  }
  return [];
}

/**
 * The newest finished push or scheduled run of the workflow on the branch, when it is newer than
 * `run`. Both events share the workflow's issue, so a late run of either kind must not undo what a
 * newer run of the other kind said.
 */
export async function newerRun(api, repo, branch, run) {
  const lists = await Promise.all(
    [...EVENTS].map((event) =>
      api(
        `/repos/${repo}/actions/workflows/${run.workflow_id}/runs?branch=${encodeURIComponent(branch)}&event=${event}&status=completed&per_page=1`,
      ),
    ),
  );
  const newest = lists
    .flatMap((l) => l.workflow_runs.slice(0, 1))
    .sort((a, b) => b.run_number - a.run_number)[0];
  return newest && newest.run_number > run.run_number ? newest : null;
}

export async function main(env = process.env, fetchImpl = globalThis.fetch, log = console.log) {
  const run = JSON.parse(env.WORKFLOW_RUN || 'null');
  if (!run?.path) throw new Error('No workflow_run event: run this action on `workflow_run`.');
  const label = env.LABEL || 'main-red';
  const repo = env.GITHUB_REPOSITORY ?? '';
  const branch = env.DEFAULT_BRANCH || 'main';
  log(`${run.name} (${run.event} to ${run.head_branch}): ${run.conclusion}`);
  if (!EVENTS.has(run.event) || run.head_branch !== branch) {
    log(`Not a push or a scheduled run on ${branch}: nothing to do.`);
    return;
  }
  const api = client(env.GITHUB_TOKEN ?? '', fetchImpl);
  // Runs can finish out of order: an older run that finishes after a newer one would undo what the
  // newer one said (close the issue its failure opened, or open one although it passed).
  const newer = await newerRun(api, repo, branch, run);
  if (newer) {
    log(`A newer run (#${newer.run_number}, ${newer.conclusion}) finished first: it decides.`);
    return;
  }
  const actions = plan(run, branch, await openIssues(api, repo, label, KIND));
  if (actions.length === 0) log('Nothing to do.');
  await apply(api, repo, label, KIND, actions, log);
}

if (isMain(import.meta.url)) await main();
