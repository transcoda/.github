import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inputsKey, OWNER, targets } from './rules.mjs';

// Which pull requests a run evaluates, and when it evaluates again: both repositories' tests.
const HEAD = 'a'.repeat(40);

describe('targets', () => {
  it('takes the number from a pull_request_target event and removes the label after a push', () => {
    assert.deepEqual(
      targets(
        'pull_request_target',
        { action: 'synchronize', pull_request: { number: 7 } },
        undefined,
      ),
      {
        numbers: [7],
        removeLabel: true,
      },
    );
    assert.deepEqual(
      targets('pull_request_target', { action: 'labeled', pull_request: { number: 7 } }, undefined),
      {
        numbers: [7],
        removeLabel: false,
      },
    );
    assert.equal(
      targets(
        'pull_request_target',
        { action: 'edited', changes: { base: {} }, pull_request: { number: 7 } },
        undefined,
      ).removeLabel,
      true,
    );
    assert.equal(
      targets('pull_request_target', { action: 'reopened', pull_request: { number: 7 } }, undefined)
        .removeLabel,
      true,
    );
    assert.equal(
      targets('pull_request_target', { action: 'opened', pull_request: { number: 7 } }, undefined)
        .removeLabel,
      true,
    );
    assert.equal(
      targets(
        'pull_request_target',
        { action: 'edited', changes: { title: {} }, pull_request: { number: 7 } },
        undefined,
      ).removeLabel,
      false,
    );
  });

  it('takes only a well-formed commit from a workflow_run event', () => {
    assert.deepEqual(targets('workflow_run', { workflow_run: { head_sha: HEAD } }, undefined), {
      headSha: HEAD,
      removeLabel: false,
    });
    assert.throws(() =>
      targets('workflow_run', { workflow_run: { head_sha: 'main; rm -rf /' } }, undefined),
    );
  });

  it('takes only a positive integer by hand', () => {
    assert.deepEqual(targets('workflow_dispatch', {}, '12'), { numbers: [12], removeLabel: false });
    for (const bad of ['0', '-1', '1.5', '12 && x', '']) {
      assert.throws(() => targets('workflow_dispatch', {}, bad), bad);
    }
    assert.throws(() => targets('push', {}, undefined));
  });
});

describe('inputsKey', () => {
  const pr = {
    number: 7,
    state: 'open',
    user: { login: 'someone', type: 'User' },
    head: { sha: HEAD, repo: { full_name: 'someone/transcoda-plugins' } },
    base: { ref: 'main' },
    labels: [{ name: 'b' }, { name: 'a' }],
    changed_files: 1,
  };
  const approval = { id: 1, user: { login: OWNER }, state: 'APPROVED', commit_id: HEAD };
  const reviews = [approval];
  it('is the same for the same inputs, in any label order', () => {
    assert.equal(
      inputsKey({ ...pr, labels: [{ name: 'a' }, { name: 'b' }] }, reviews),
      inputsKey(pr, reviews),
    );
  });
  it('changes with the base, the head, a label or a review', () => {
    const key = inputsKey(pr, reviews);
    assert.notEqual(inputsKey({ ...pr, base: { ref: 'next' } }, reviews), key);
    assert.notEqual(inputsKey({ ...pr, head: { ...pr.head, sha: 'f'.repeat(40) } }, reviews), key);
    assert.notEqual(inputsKey({ ...pr, labels: [{ name: 'a' }] }, reviews), key);
    assert.notEqual(
      inputsKey(pr, [...reviews, { id: 2, user: null, state: 'COMMENTED', commit_id: HEAD }]),
      key,
    );
    assert.notEqual(inputsKey(pr, [{ ...approval, state: 'DISMISSED' }]), key);
  });

  it("changes with the count of CodeRabbit's open threads", () => {
    assert.equal(inputsKey(pr, reviews, 0), inputsKey(pr, reviews));
    assert.notEqual(inputsKey(pr, reviews, 1), inputsKey(pr, reviews));
  });
});
