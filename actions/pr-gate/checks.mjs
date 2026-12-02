// The CI rule of the `pr-gate` status: the check runs a caller names must have finished, and
// passed, on the pull request's head commit before the gate turns green. pr-gate.mjs reads the
// head's check runs; the rest is pure.
//
// - `required` (the `required-checks` input): each must report on the head. Until it does, and
//   while it runs, the gate is pending; a job skipped by its `if:` reports `skipped` and passes.
// - `ifRun` (the `path-filtered-checks` input): check runs of a workflow with a `paths:` filter,
//   which GitHub never starts for a pull request outside its paths. Absent, it doesn't apply;
//   present, it must pass like a required one.
// Only GitHub Actions' check runs count, and of several with one name (a re-run, a reopen) the
// newest: a re-run that passes clears an older failure without a new push.

/** The app whose check runs count: workflows' jobs, not another app's checks of the same name. */
export const ACTIONS_APP = 'github-actions';
const PASSED = ['success', 'neutral', 'skipped'];

/**
 * Check-run names, one per line; blank lines and `#` comments are left out.
 * @param {string} text
 * @returns {string[]}
 */
export function checkNames(text) {
  return [
    ...new Set(
      (text ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !l.startsWith('#')),
    ),
  ];
}

/**
 * The newest GitHub Actions check run of each name.
 * @param {{ id: number, name: string, app?: { slug?: string } | null }[]} runs
 */
function newestByName(runs) {
  const out = new Map();
  for (const r of runs) {
    if (r.app?.slug !== ACTIONS_APP) continue;
    const seen = out.get(r.name);
    if (!seen || r.id > seen.id) out.set(r.name, r);
  }
  return out;
}

/**
 * What the named check runs say about the head: `failed` (`name (conclusion)`), `pending` (names
 * not finished, or required and not started) and `passed` (names). Empty lists when nothing is
 * named.
 * @param {string[]} required
 * @param {string[]} ifRun
 * @param {{ id: number, name: string, status: string, conclusion: string | null,
 *   app?: { slug?: string } | null }[]} runs
 */
export function checkResults(required, ifRun, runs) {
  const newest = newestByName(runs);
  const result = { failed: [], pending: [], passed: [] };
  const names = [...required.map((n) => [n, true]), ...ifRun.map((n) => [n, false])];
  for (const [name, mustRun] of names) {
    const run = newest.get(name);
    if (!run) {
      if (mustRun) result.pending.push(name);
    } else if (run.status !== 'completed') result.pending.push(name);
    else if (PASSED.includes(run.conclusion ?? '')) result.passed.push(name);
    else result.failed.push(`${name} (${(run.conclusion ?? 'no conclusion').replace('_', ' ')})`);
  }
  return result;
}

/**
 * The key of what the check runs said, for the freshness check: an evaluation that read pending
 * runs is stale once one has finished, so it evaluates again rather than leave its pending status
 * over a later success.
 */
export function checksKey(results) {
  return [results.failed, results.pending, results.passed];
}

/**
 * Every check run on the commit (all of them, not only the latest per app), through `call`
 * (pr-gate.mjs's API caller).
 */
export async function headCheckRuns(call, repo, sha) {
  const out = [];
  let next = `/repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`;
  while (next) {
    const res = await call(next);
    if (!res.ok) throw new Error(`GET ${next}: ${res.status} ${await res.text()}`);
    out.push(...(await res.json()).check_runs);
    next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
  }
  return out;
}
