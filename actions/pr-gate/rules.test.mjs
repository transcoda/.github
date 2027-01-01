import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  approvedOnHead,
  authorOf,
  CODERABBIT,
  coderabbitOnHead,
  decide,
  LABEL,
  OWNER,
  unresolvedCodeRabbitThreads,
} from './rules.mjs';

// The decision tests both repositories' copies had (the plugins repository's, a superset).
const REPO = 'transcoda/transcoda-plugins';
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const PUSHED = '2026-11-28T10:00:00Z';
const BEFORE = '2026-11-28T09:59:59Z';
const AFTER = '2026-11-28T10:05:00Z';

const facts = (over = {}) => ({
  risky: [],
  truncated: false,
  label: null,
  headSeenAt: PUSHED,
  author: 'owner',
  coderabbit: { review: 'none', unresolved: 0 },
  ownerApproved: false,
  ...over,
});
const label = (at = AFTER, maintainer = true) => ({ at, by: OWNER, maintainer });
const review = (login, state, commit = HEAD, at = AFTER) => ({
  user: { login },
  state,
  commit_id: commit,
  submitted_at: at,
});
const thread = (resolved, login = 'coderabbitai', outdated = false) => ({
  isResolved: resolved,
  isOutdated: outdated,
  comments: { nodes: [{ author: { login } }] },
});
const approvals = (reviews, threads = []) => ({
  coderabbit: {
    review: coderabbitOnHead(reviews, HEAD),
    unresolved: unresolvedCodeRabbitThreads(threads),
  },
  ownerApproved: approvedOnHead(reviews, HEAD, OWNER),
});

describe('decide', () => {
  it('passes our own pull request with no high-risk paths', () => {
    assert.deepEqual(decide(facts()), { state: 'success', description: 'no high-risk paths' });
  });

  it('fails a high-risk path without the label', () => {
    const v = decide(facts({ risky: ['.github/workflows/ci.yml'] }));
    assert.equal(v.state, 'failure');
    assert.equal(v.description, `changes .github/workflows/ci.yml: needs the ${LABEL} label`);
  });

  it('passes a high-risk path with the label added after the last push', () => {
    assert.deepEqual(decide(facts({ risky: ['pnpm-lock.yaml'], label: label() })), {
      state: 'success',
      description: `${LABEL} by ${OWNER}`,
    });
  });

  it('fails when the label predates the last push', () => {
    const v = decide(facts({ risky: ['pnpm-lock.yaml'], label: label(BEFORE) }));
    assert.deepEqual(v, {
      state: 'failure',
      description: `${LABEL} predates the last push: add it again`,
    });
  });

  it('fails a label added by someone who is not a maintainer', () => {
    assert.equal(
      decide(facts({ risky: ['scripts/x.ts'], label: label(AFTER, false) })).state,
      'failure',
    );
  });

  it('treats a cut-short file list as high-risk', () => {
    assert.match(
      decide(facts({ truncated: true })).description,
      /too many files to check: needs the/,
    );
  });

  it("fails an external pull request CodeRabbit reviewed without the owner's approval", () => {
    const v = decide(
      facts({ author: 'external', ...approvals([review(CODERABBIT, 'COMMENTED')]) }),
    );
    assert.deepEqual(v, {
      state: 'failure',
      description: `external: needs ${OWNER} to approve the head commit`,
    });
  });

  it('fails an external pull request CodeRabbit has not reviewed', () => {
    const v = decide(facts({ author: 'external', ...approvals([review(OWNER, 'APPROVED')]) }));
    assert.deepEqual(v, {
      state: 'failure',
      description: 'external: needs CodeRabbit to review the head commit',
    });
  });

  it('fails an external pull request with no review', () => {
    assert.equal(
      decide(facts({ author: 'external' })).description,
      `external: needs CodeRabbit to review and ${OWNER} to approve the head commit`,
    );
  });

  it("passes an external pull request CodeRabbit reviewed with no threads, with the owner's approval", () => {
    for (const state of ['COMMENTED', 'APPROVED']) {
      const both = approvals([review(CODERABBIT, state), review(OWNER, 'APPROVED')]);
      assert.deepEqual(decide(facts({ author: 'external', ...both })), {
        state: 'success',
        description: `no high-risk paths; CodeRabbit reviewed, ${OWNER} approved`,
      });
    }
  });

  it('passes when every CodeRabbit thread is resolved, and ignores threads others started', () => {
    const both = approvals(
      [review(CODERABBIT, 'COMMENTED'), review(OWNER, 'APPROVED')],
      [thread(true), thread(true, 'coderabbitai', true), thread(false, OWNER)],
    );
    assert.equal(decide(facts({ author: 'external', ...both })).state, 'success');
  });

  it('fails an unresolved CodeRabbit thread, an outdated one included', () => {
    const reviews = [review(CODERABBIT, 'APPROVED'), review(OWNER, 'APPROVED')];
    assert.deepEqual(
      decide(facts({ author: 'external', ...approvals(reviews, [thread(false)]) })),
      {
        state: 'failure',
        description: 'external: CodeRabbit has 1 unresolved thread',
      },
    );
    assert.equal(
      decide(
        facts({
          author: 'external',
          ...approvals(reviews, [thread(false, 'coderabbitai', true), thread(false)]),
        }),
      ).description,
      'external: CodeRabbit has 2 unresolved threads',
    );
  });

  it('fails when CodeRabbit reviewed only an older commit', () => {
    const old = approvals([review(CODERABBIT, 'APPROVED', OLD), review(OWNER, 'APPROVED', OLD)]);
    assert.deepEqual(old, { coderabbit: { review: 'none', unresolved: 0 }, ownerApproved: false });
    const ownerNow = approvals([review(CODERABBIT, 'COMMENTED', OLD), review(OWNER, 'APPROVED')]);
    assert.equal(
      decide(facts({ author: 'external', ...ownerNow })).description,
      'external: needs CodeRabbit to review the head commit',
    );
  });

  it("fails when CodeRabbit's latest review of the head requests changes", () => {
    const reviews = [
      review(CODERABBIT, 'COMMENTED', HEAD, BEFORE),
      review(CODERABBIT, 'CHANGES_REQUESTED', HEAD, AFTER),
      review(OWNER, 'APPROVED'),
    ];
    assert.equal(
      decide(facts({ author: 'external', ...approvals(reviews) })).description,
      'external: CodeRabbit requests changes on the head commit',
    );
    const later = [...reviews, review(CODERABBIT, 'COMMENTED', HEAD, '2026-11-28T10:10:00Z')];
    assert.equal(decide(facts({ author: 'external', ...approvals(later) })).state, 'success');
  });

  it('an external pull request on a high-risk path needs the label too', () => {
    const both = approvals([review(CODERABBIT, 'COMMENTED'), review(OWNER, 'APPROVED')]);
    assert.equal(
      decide(facts({ author: 'external', risky: ['docker/Dockerfile'], ...both })).state,
      'failure',
    );
    assert.equal(
      decide(facts({ author: 'external', risky: ['docker/Dockerfile'], label: label(), ...both }))
        .state,
      'success',
    );
  });

  it("passes Renovate with the owner's approval and the label on a high-risk path", () => {
    const owner = approvals([review(OWNER, 'APPROVED')]);
    assert.deepEqual(
      decide(facts({ author: 'renovate', risky: ['pnpm-lock.yaml'], label: label(), ...owner })),
      { state: 'success', description: `${LABEL} by ${OWNER}; ${OWNER} approved` },
    );
  });

  it('fails Renovate on a high-risk path without the label', () => {
    const owner = approvals([review(OWNER, 'APPROVED')]);
    assert.deepEqual(decide(facts({ author: 'renovate', risky: ['pnpm-lock.yaml'], ...owner })), {
      state: 'failure',
      description: `changes pnpm-lock.yaml: needs the ${LABEL} label`,
    });
  });

  it("fails Renovate without the owner's approval, even with CodeRabbit's", () => {
    const coderabbit = approvals([review(CODERABBIT, 'APPROVED')]);
    assert.deepEqual(
      decide(
        facts({ author: 'renovate', risky: ['pnpm-lock.yaml'], label: label(), ...coderabbit }),
      ),
      { state: 'failure', description: `Renovate: needs ${OWNER} to approve the head commit` },
    );
  });

  it('a renovate-named user from a fork stays external and needs both approvals', () => {
    const fake = {
      number: 1,
      state: 'open',
      user: { login: 'renovate', type: 'User' },
      head: { sha: HEAD, repo: { full_name: 'renovate/transcoda-plugins' } },
      labels: [],
      changed_files: 1,
    };
    const owner = approvals([review(OWNER, 'APPROVED')]);
    assert.deepEqual(decide(facts({ author: authorOf(fake, REPO), ...owner })), {
      state: 'failure',
      description: 'external: needs CodeRabbit to review the head commit',
    });
  });

  it("passes release notes with the owner's approval, and fails them without it", () => {
    const owner = approvals([review(OWNER, 'APPROVED')]);
    assert.deepEqual(decide(facts({ author: 'release-notes', ...owner })), {
      state: 'success',
      description: `no high-risk paths; ${OWNER} approved`,
    });
    assert.deepEqual(
      decide(facts({ author: 'release-notes', ...approvals([review(CODERABBIT, 'APPROVED')]) })),
      { state: 'failure', description: `release notes: needs ${OWNER} to approve the head commit` },
    );
  });

  it("passes a recording with the owner's approval, and fails it without it or the label", () => {
    const owner = approvals([review(OWNER, 'APPROVED')]);
    assert.deepEqual(decide(facts({ author: 'recording', ...owner })), {
      state: 'success',
      description: `no high-risk paths; ${OWNER} approved`,
    });
    assert.deepEqual(
      decide(facts({ author: 'recording', ...approvals([review(CODERABBIT, 'APPROVED')]) })),
      { state: 'failure', description: `recording: needs ${OWNER} to approve the head commit` },
    );
    const stale = approvals([review(OWNER, 'APPROVED', OLD)]);
    assert.equal(decide(facts({ author: 'recording', ...stale })).state, 'failure');
    assert.equal(
      decide(facts({ author: 'recording', risky: ['scripts/x.mjs'], ...owner })).state,
      'failure',
    );
  });

  it('release notes on a high-risk path need the label too', () => {
    const owner = approvals([review(OWNER, 'APPROVED')]);
    assert.equal(
      decide(facts({ author: 'release-notes', risky: ['catalog/blocklist.json'], ...owner })).state,
      'failure',
    );
    assert.equal(
      decide(
        facts({
          author: 'release-notes',
          risky: ['catalog/blocklist.json'],
          label: label(),
          ...owner,
        }),
      ).state,
      'success',
    );
  });

  it('reports both rules when both fail, within 140 characters', () => {
    const v = decide(facts({ author: 'external', risky: ['renovate.json'] }));
    assert.equal(
      v.description,
      `changes renovate.json: needs the ${LABEL} label; external: needs CodeRabbit to review and ${OWNER} to approve the head commit`,
    );
    assert.ok(v.description.length <= 140);
    const long = decide(
      facts({ author: 'external', risky: ['.github/CODEOWNERS', 'renovate.json'] }),
    ).description;
    assert.equal(long.length, 140);
    assert.ok(long.endsWith('…'));
  });
});

describe('approvedOnHead', () => {
  it('takes the latest verdict on the head commit, ignoring comments', () => {
    assert.equal(
      approvedOnHead(
        [
          review(CODERABBIT, 'APPROVED', HEAD, BEFORE),
          review(CODERABBIT, 'COMMENTED', HEAD, AFTER),
        ],
        HEAD,
        CODERABBIT,
      ),
      true,
    );
    assert.equal(
      approvedOnHead(
        [
          review(CODERABBIT, 'APPROVED', HEAD, BEFORE),
          review(CODERABBIT, 'CHANGES_REQUESTED', HEAD, AFTER),
        ],
        HEAD,
        CODERABBIT,
      ),
      false,
    );
    assert.equal(approvedOnHead([review(CODERABBIT, 'DISMISSED')], HEAD, CODERABBIT), false);
  });

  it('ignores another account approving', () => {
    assert.equal(approvedOnHead([review('someone', 'APPROVED')], HEAD, CODERABBIT), false);
  });
});
