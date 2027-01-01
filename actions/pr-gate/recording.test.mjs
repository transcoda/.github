import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { matcher } from '../../lib/glob.mjs';
import { authorOf, recordingOrExternal } from './rules.mjs';

// Which pull requests count as a recording workflow's (`recording-prefix`, `recording-paths`).
const REPO = 'transcoda/transcoda-plugins';
const HEAD = 'a'.repeat(40);
const NOTES = 'release-notes/';

describe('recording pull requests', () => {
  it('recordings only as github-actions[bot] on a record/ branch of this repository', () => {
    const rec = (login, headRepo, type, ref) => ({
      user: { login, type },
      head: { sha: HEAD, ref, repo: headRepo === null ? null : { full_name: headRepo } },
    });
    const ACTIONS = 'github-actions[bot]';
    const of = (p) => authorOf(p, REPO, NOTES, 'record/');
    assert.equal(of(rec(ACTIONS, REPO, 'Bot', 'record/2026-12-02-1')), 'recording');
    assert.equal(of(rec(ACTIONS, REPO, 'Bot', 'release-notes/x')), 'release-notes');
    assert.equal(authorOf(rec(ACTIONS, REPO, 'Bot', 'record/x'), REPO, NOTES), 'external');
    for (const p of [
      rec(ACTIONS, REPO, 'Bot', 'recording'),
      rec(ACTIONS, REPO, 'Bot', 'x/record/1'),
      rec(ACTIONS, REPO, 'Bot', undefined),
      rec(ACTIONS, 'someone/transcoda-plugins', 'Bot', 'record/x'),
      rec(ACTIONS, null, 'Bot', 'record/x'),
      rec(ACTIONS, REPO, 'User', 'record/x'),
      rec('github-actions', REPO, 'User', 'record/x'),
      rec('other[bot]', REPO, 'Bot', 'record/x'),
    ]) {
      assert.equal(of(p), 'external', JSON.stringify(p));
    }
  });

  it('a recording with any other path, a cut-short list or no files is external', () => {
    const isRecording = matcher('plugins/*/fixtures/**');
    const of = (files, truncated = false) => recordingOrExternal(files, truncated, isRecording);
    const ok = { filename: 'plugins/ntfy/fixtures/versions.json' };
    assert.equal(of([ok, { filename: 'plugins/emby/fixtures/4.9/a.json' }]), 'recording');
    assert.equal(of([{ ...ok, previous_filename: 'plugins/ntfy/fixtures/old.json' }]), 'recording');
    assert.equal(of([ok], true), 'external');
    assert.equal(of([]), 'external');
    for (const filename of [
      'plugins/ntfy/src/index.ts',
      'plugins/fixtures/x.json',
      'plugins/a/b/fixtures/x.json',
      'x/plugins/ntfy/fixtures/x.json',
    ]) {
      assert.equal(of([ok, { filename }]), 'external', filename);
      assert.equal(of([{ ...ok, previous_filename: filename }]), 'external', filename);
    }
  });
});
