import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { urlsIn } from './check-lockfile.mjs';

describe('urlsIn', () => {
  /** The expression it replaces. */
  const old = (line) => [...line.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s,}']+/gi)].map((m) => m[0]);

  it('finds what the regular expression found', () => {
    for (const line of [
      '',
      'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
      "  'pkg@https://evil.example.invalid/pkg.tgz':",
      '    resolution: {integrity: sha512-abc==, tarball: https://x.invalid/a.tgz}',
      '1abc://x 2+://y -a.b://z, A://B',
      'git+ssh://git@github.com/x.git#abc,file:///etc/passwd http://',
      'a://b://c x:// y://, z://}',
      '://x a b ://',
      'https://a.com/x://y,https://b',
      'é://x ab\u00a0c://d',
    ]) {
      assert.deepEqual(urlsIn(line), old(line), JSON.stringify(line));
    }
  });

  it('matches it on 20000 random lines', () => {
    const chars = [
      'a',
      'Z',
      '1',
      '+',
      '.',
      '-',
      ':',
      '/',
      '//',
      '://',
      ' ',
      ',',
      '}',
      "'",
      '\t',
      'é',
    ];
    let s = 288;
    const next = () => {
      s = (s * 1103515245 + 12345) % 2 ** 31;
      return s;
    };
    for (let n = 0; n < 20000; n++) {
      let line = '';
      const len = next() % 30;
      for (let j = 0; j < len; j++) line += chars[next() % chars.length];
      assert.deepEqual(urlsIn(line), old(line), JSON.stringify(line));
    }
  });

  it('takes linear time on a long run of scheme characters', () => {
    const started = Date.now();
    assert.deepEqual(urlsIn('a'.repeat(200000)), []);
    assert.deepEqual(urlsIn('1a'.repeat(100000)), []);
    assert.ok(Date.now() - started < 1000);
  });
});
