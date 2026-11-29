import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  allowedUrl,
  checkLockfiles,
  checkNpmrc,
  checkPackageLock,
  checkPnpmLock,
  checkWorkspace,
  parseArgs,
  registryTarball,
  run,
} from './check-lockfile.mjs';

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SHA = '690ae52154e1b41a4cbd3b33069f1e590daa011d';
/** @param {...string} resolutions */
const lock = (...resolutions) =>
  [
    "lockfileVersion: '9.0'",
    'packages:',
    ...resolutions.flatMap((r, i) => [`  pkg${i}@1.0.0:`, `    resolution: ${r}`]),
  ].join('\n');

/** A checkout in a temporary directory with these files; removed after `fn`. */
function withCheckout(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'check-lockfile-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const EVIL_PACKAGE_LOCK = JSON.stringify({
  lockfileVersion: 3,
  packages: { '': {}, 'node_modules/b': { version: '1.0.0', resolved: 'https://x.invalid/b.tgz' } },
});

describe('checkLockfiles', () => {
  it("this repository's own pnpm-lock.yaml and .npmrc pass", () => {
    assert.deepEqual(checkPnpmLock(readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8')), []);
    assert.deepEqual(checkNpmrc(readFileSync(join(repoRoot, '.npmrc'), 'utf8')), []);
  });

  it('checks the package-lock.json files it is given, between pnpm-lock.yaml and the workspace', () => {
    const files = {
      'pnpm-lock.yaml': lock('{integrity: sha512-abc==, tarball: https://x.invalid/a.tgz}'),
      'docker/corepack/package-lock.json': EVIL_PACKAGE_LOCK,
      'pnpm-workspace.yaml': 'pnpmfile: x.cjs\n',
      '.npmrc': 'registry=https://npm.example.invalid/\n',
      '.pnpmfile.cjs': '',
    };
    withCheckout(files, (root) => {
      assert.deepEqual(checkLockfiles(root, ['docker/corepack/package-lock.json']), [
        'pnpm-lock.yaml line 4: https://x.invalid/a.tgz is not on an allowed host',
        'pnpm-lock.yaml line 4: tarball https://x.invalid/a.tgz is not on an allowed host',
        'pnpm-lock.yaml line 4: tarball on a package that is not git-hosted',
        'docker/corepack/package-lock.json node_modules/b: resolved https://x.invalid/b.tgz is not on an allowed host',
        'pnpm-workspace.yaml line 1: pnpmfile: x.cjs (registries and pnpmfiles are not allowed)',
        '.npmrc line 1: registry=https://npm.example.invalid/ is not registry=https://registry.npmjs.org/',
        '.pnpmfile.cjs: a pnpmfile can rewrite what gets installed',
      ]);
      // Without the package-lock (the plugins repository), that file is not read.
      assert.equal(
        checkLockfiles(root).some((p) => p.startsWith('docker/')),
        false,
      );
    });
  });

  it('fails when a named package-lock.json is missing', () => {
    const files = {
      'pnpm-lock.yaml': lock('{integrity: sha512-abc==}'),
      'pnpm-workspace.yaml': '',
    };
    withCheckout(files, (root) => {
      assert.deepEqual(checkLockfiles(root), []);
      assert.throws(() => checkLockfiles(root, ['docker/corepack/package-lock.json']), /ENOENT/);
    });
  });
});

describe('the CLI', () => {
  it('takes package-locks and one root, and refuses anything else', () => {
    assert.deepEqual(parseArgs([]), { root: '.', packageLocks: [] });
    assert.deepEqual(parseArgs(['--package-lock', 'a/package-lock.json', '--', 'x']), {
      root: 'x',
      packageLocks: ['a/package-lock.json'],
    });
    assert.deepEqual(parseArgs(['--', '-odd']), { root: '-odd', packageLocks: [] });
    for (const bad of [['--package-lock'], ['--root', 'x'], ['a', 'b'], ['--', 'a', 'b']]) {
      assert.equal(parseArgs(bad), null, bad.join(' '));
    }
  });

  it('exits 0, 1 with one line per problem, or 2', () => {
    const files = {
      'pnpm-lock.yaml': lock('{integrity: sha512-abc==}'),
      'pnpm-workspace.yaml': '',
      'p/package-lock.json': EVIL_PACKAGE_LOCK,
    };
    withCheckout(files, (root) => {
      const out = [];
      const err = [];
      assert.equal(run([root], out.push.bind(out), err.push.bind(err)), 0);
      assert.deepEqual(out, ['check-lockfile: ok']);
      assert.equal(
        run(['--package-lock', 'p/package-lock.json', root], () => {}, err.push.bind(err)),
        1,
      );
      assert.deepEqual(err, [
        'Lockfile sources outside the npm registry and transcoda/.github:',
        '  - p/package-lock.json node_modules/b: resolved https://x.invalid/b.tgz is not on an allowed host',
      ]);
      assert.equal(
        run(
          ['--bad'],
          () => {},
          () => {},
        ),
        2,
      );
    });
  });
});

describe('allowedUrl', () => {
  it('allows the npm registry and a pinned commit of transcoda/.github', () => {
    assert.equal(allowedUrl('https://registry.npmjs.org/corepack/-/corepack-0.36.0.tgz'), true);
    assert.equal(allowedUrl(`https://codeload.github.com/transcoda/.github/tar.gz/${SHA}`), true);
  });

  it('refuses other hosts, other repositories, branches and plain http', () => {
    for (const url of [
      'https://registry.example.invalid/pkg/-/pkg-1.0.0.tgz',
      'http://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz',
      'https://registry.npmjs.org.example.invalid/pkg.tgz',
      `https://codeload.github.com/someone/.github/tar.gz/${SHA}`,
      `https://codeload.github.com/transcoda/other/tar.gz/${SHA}`,
      'https://codeload.github.com/transcoda/.github/tar.gz/main',
    ]) {
      assert.equal(allowedUrl(url), false, url);
    }
  });
});

describe('checkPnpmLock', () => {
  it('passes registry and allowed tarball resolutions', () => {
    const text = lock(
      '{integrity: sha512-abc==}',
      `{gitHosted: true, integrity: sha512-def==, tarball: https://codeload.github.com/transcoda/.github/tar.gz/${SHA}}`,
    );
    assert.deepEqual(checkPnpmLock(text), []);
  });

  it('fails a tarball on another host', () => {
    const text = lock(
      '{integrity: sha512-abc==, tarball: https://evil.example.invalid/pkg-1.0.0.tgz}',
    );
    assert.deepEqual(checkPnpmLock(text), [
      'line 4: https://evil.example.invalid/pkg-1.0.0.tgz is not on an allowed host',
      'line 4: tarball https://evil.example.invalid/pkg-1.0.0.tgz is not on an allowed host',
      'line 4: tarball on a package that is not git-hosted',
    ]);
  });

  it('fails git, directory and file resolutions', () => {
    const text = lock(
      '{type: git, repo: https://github.com/someone/pkg.git, commit: 0123456789}',
      '{directory: ../pkg, type: directory}',
      '{integrity: sha512-abc==, tarball: file:pkg-1.0.0.tgz}',
    );
    const problems = checkPnpmLock(text).join('\n');
    assert.match(problems, /line 4: resolution field type \(git\) is not allowed/);
    assert.match(problems, /line 4: resolution field repo/);
    assert.match(problems, /line 6: resolution field directory/);
    assert.match(problems, /line 8: tarball file:pkg-1.0.0.tgz is not on an allowed host/);
  });

  it('fails a tarball on a package that is not git-hosted, even on the registry', () => {
    const text = lock(
      '{integrity: sha512-abc==, tarball: https://registry.npmjs.org/evil/-/evil-1.0.0.tgz}',
      `{integrity: sha512-def==, tarball: https://codeload.github.com/transcoda/.github/tar.gz/${SHA}}`,
      `{gitHosted: false, integrity: sha512-def==, tarball: https://codeload.github.com/transcoda/.github/tar.gz/${SHA}}`,
    );
    assert.deepEqual(checkPnpmLock(text), [
      'line 4: tarball on a package that is not git-hosted',
      'line 6: tarball on a package that is not git-hosted',
      'line 8: tarball on a package that is not git-hosted',
    ]);
  });

  it('fails a resolution without an integrity hash, or one it cannot read', () => {
    const text = lock(`{tarball: https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz}`, '');
    assert.deepEqual(checkPnpmLock(text), [
      'line 4: tarball on a package that is not git-hosted',
      'line 4: resolution has no integrity hash',
      "line 6: a resolution or tarball key not in pnpm's one-line form",
    ]);
  });

  it('fails quoted or escaped keys and block-style resolutions, which pnpm does not write', () => {
    const quoted = [
      '  pkg@1.0.0:',
      '    "resolution": {integrity: sha512-abc==, "tarball": https://registry.npmjs.org/x.tgz}',
      "    'resolution': {integrity: sha512-abc==}",
      '    resolution: {integrity: sha512-abc==, "tar\\u0062all": https://registry.npmjs.org/x.tgz}',
      '    resolution:',
      '      tarball: https://registry.npmjs.org/x.tgz',
    ].join('\n');
    assert.deepEqual(checkPnpmLock(quoted), [
      'line 2: double quote or backslash, which pnpm does not write',
      "line 3: a resolution or tarball key not in pnpm's one-line form",
      'line 4: double quote or backslash, which pnpm does not write',
      "line 5: a resolution or tarball key not in pnpm's one-line form",
      "line 6: a resolution or tarball key not in pnpm's one-line form",
    ]);
  });

  it('fails a URL on another host anywhere but a deprecation message', () => {
    const text = [
      "  'pkg@https://evil.example.invalid/pkg.tgz':",
      '    resolution: {integrity: sha512-abc==}',
      '    deprecated: moved, see https://example.invalid/notes',
    ].join('\n');
    assert.deepEqual(checkPnpmLock(text), [
      'line 1: https://evil.example.invalid/pkg.tgz is not on an allowed host',
    ]);
  });
});

describe('checkPackageLock', () => {
  it('passes registry URLs and fails anything else', () => {
    const text = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'x' },
        'node_modules/a': {
          version: '1.0.0',
          resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
        },
        'node_modules/b': {
          version: '1.0.0',
          resolved: 'https://evil.example.invalid/b-1.0.0.tgz',
        },
        'node_modules/c': {},
      },
    });
    assert.deepEqual(checkPackageLock(text), [
      'node_modules/b: resolved https://evil.example.invalid/b-1.0.0.tgz is not on an allowed host',
      'node_modules/c: no resolved URL',
    ]);
  });

  it("fails a registry URL that is not the entry's own name and version", () => {
    const entry = (version, resolved) => ({ version, resolved });
    const text = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'x' },
        'node_modules/corepack': entry(
          '0.36.0',
          'https://registry.npmjs.org/corepack/-/corepack-0.36.0.tgz',
        ),
        'node_modules/@scope/pkg': entry(
          '2.0.0-rc.1',
          'https://registry.npmjs.org/@scope/pkg/-/pkg-2.0.0-rc.1.tgz',
        ),
        'node_modules/a/node_modules/b': entry(
          '1.0.0',
          'https://registry.npmjs.org/b/-/b-1.0.0.tgz',
        ),
        'node_modules/alias': {
          name: 'real',
          ...entry('1.0.0', 'https://registry.npmjs.org/real/-/real-1.0.0.tgz'),
        },
        'node_modules/swapped': entry('1.0.0', 'https://registry.npmjs.org/evil/-/evil-1.0.0.tgz'),
        'node_modules/older': entry('1.0.1', 'https://registry.npmjs.org/older/-/older-1.0.0.tgz'),
        'node_modules/noversion': {
          resolved: 'https://registry.npmjs.org/noversion/-/noversion-1.0.0.tgz',
        },
      },
    });
    assert.deepEqual(checkPackageLock(text), [
      'node_modules/swapped: resolved https://registry.npmjs.org/evil/-/evil-1.0.0.tgz is not https://registry.npmjs.org/swapped/-/swapped-1.0.0.tgz',
      'node_modules/older: resolved https://registry.npmjs.org/older/-/older-1.0.0.tgz is not https://registry.npmjs.org/older/-/older-1.0.1.tgz',
      'node_modules/noversion: resolved https://registry.npmjs.org/noversion/-/noversion-1.0.0.tgz is not a tarball of noversion at a plain version',
    ]);
  });

  it('fails a version 1 lockfile, and checks the old dependencies tree of a version 2 one', () => {
    const evil = { resolved: 'https://evil.example.invalid/b-1.0.0.tgz' };
    assert.deepEqual(
      checkPackageLock(JSON.stringify({ lockfileVersion: 1, dependencies: { b: evil } })),
      ['not a version 2 or 3 lockfile with a packages object'],
    );
    assert.deepEqual(
      checkPackageLock(
        JSON.stringify({
          lockfileVersion: 2,
          packages: {},
          dependencies: { a: { version: '1.0.0', dependencies: { b: evil } } },
        }),
      ),
      [
        'dependencies > a > b: resolved https://evil.example.invalid/b-1.0.0.tgz is not on an allowed host',
      ],
    );
  });
});

describe('registryTarball', () => {
  it('builds the URL for plain and scoped names, and refuses aliases, ranges and odd names', () => {
    assert.equal(
      registryTarball('corepack', '0.36.0'),
      'https://registry.npmjs.org/corepack/-/corepack-0.36.0.tgz',
    );
    assert.equal(
      registryTarball('@scope/pkg', '1.0.0'),
      'https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz',
    );
    for (const [name, version] of [
      ['corepack', 'npm:other@1.0.0'],
      ['corepack', '^1.0.0'],
      ['corepack', undefined],
      ['../corepack', '1.0.0'],
      ['Corepack', '1.0.0'],
      ['@scope/', '1.0.0'],
    ]) {
      assert.equal(registryTarball(name, version), undefined, `${name}@${version}`);
    }
  });
});

describe('checkNpmrc', () => {
  it('passes no registry or the npm registry, and fails another one or one it cannot read', () => {
    assert.deepEqual(checkNpmrc('save-exact=true\nregistry=https://registry.npmjs.org\n'), []);
    assert.deepEqual(checkNpmrc('@transcoda:registry=https://npm.example.invalid/'), [
      'line 1: @transcoda:registry=https://npm.example.invalid/ is not registry=https://registry.npmjs.org/',
    ]);
    assert.equal(checkNpmrc('"registry"=https://npm.example.invalid/').length, 1);
    assert.equal(checkNpmrc('registry = https://registry.npmjs.org/').length, 1);
  });
});

describe('checkWorkspace', () => {
  it('fails registries and pnpmfiles in pnpm-workspace.yaml', () => {
    assert.deepEqual(checkWorkspace("packages:\n  - 'apps/*'\n"), []);
    assert.equal(
      checkWorkspace('registries:\n  default: https://npm.example.invalid/\npnpmfile: x.cjs\n')
        .length,
      2,
    );
  });
});
