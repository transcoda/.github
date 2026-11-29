// The inputs of transcoda/transcoda#394: escaped workspace keys, `link:` versions in pnpm-lock.yaml,
// and links and the legacy `dependencies` tree in an npm package-lock.json.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkLinks, checkPackageLock, checkPnpmLock, checkWorkspace } from './check-lockfile.mjs';

describe('checkWorkspace: quoted or escaped keys', () => {
  it('fails a double quote or backslash outside a comment', () => {
    assert.deepEqual(
      checkWorkspace(
        [
          "packages:\n  - 'packages/*'",
          '"regi\\x73try": https://npm.example.invalid/',
          '"\\u0070nPMfile": x.cjs',
          '# a "quoted" comment and a \\ are fine',
        ].join('\n'),
      ),
      [
        'line 3: double quote or backslash (use plain or single-quoted text)',
        'line 4: double quote or backslash (use plain or single-quoted text)',
      ],
    );
  });

  it("passes core's and the plugins' kind of file", () => {
    const text = [
      'packages:',
      "  - 'packages/*'",
      'allowBuilds:',
      '  esbuild: false',
      '# A comment with "quotes".',
      'minimumReleaseAge: 4320',
      'minimumReleaseAgeExclude:',
      "  - '@transcoda/sdk'",
    ].join('\n');
    assert.deepEqual(checkWorkspace(text), []);
  });
});

/** A pnpm 11 lockfile: the package-manager document, then importers that link to each other. */
const LOCK = (...extra) =>
  [
    '---',
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    configDependencies: {}',
    '---',
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    '      typescript:',
    '        specifier: 6.0.0',
    '        version: 6.0.0',
    '',
    '  apps/web:',
    '    dependencies:',
    "      '@x/shared':",
    '        specifier: workspace:*',
    '        version: link:../../packages/shared',
    '',
    '  packages/shared:',
    '    dependencies:',
    '      self:',
    '        specifier: workspace:*',
    "        version: 'link:.'",
    ...extra,
  ].join('\n');

describe('checkLinks: link: versions in pnpm-lock.yaml', () => {
  it('passes links to other importers, seen from the importer they are in', () => {
    assert.deepEqual(checkLinks(LOCK()), []);
    assert.deepEqual(checkPnpmLock(LOCK()), []);
  });

  it('fails a link outside the workspace, to a folder that is not an importer, or absolute', () => {
    const text = LOCK(
      '      out:',
      '        specifier: workspace:*',
      '        version: link:../../../outside',
      '      near:',
      '        version: link:../web/src',
      '      abs:',
      '        version: link:/etc',
      '      flow: {specifier: x, version: link:../../apps/x}',
    );
    assert.deepEqual(checkLinks(text), [
      'line 32: link:../../../outside is not another workspace package of this lockfile',
      'line 34: link:../web/src is not another workspace package of this lockfile',
      'line 36: link:/etc is not another workspace package of this lockfile',
      'line 37: link:../../apps/x is not another workspace package of this lockfile',
    ]);
  });

  it('fails a link outside the importers section, and reports it in line order', () => {
    const text = LOCK(
      '',
      'overrides:',
      '  a: link:packages/shared',
      '',
      'snapshots:',
      '',
      '  b@1.0.0:',
      '    dependencies:',
      '      c: link:../c',
    );
    const problems = checkPnpmLock(text);
    assert.deepEqual(problems, [
      'line 32: link:packages/shared is not another workspace package of this lockfile',
      'line 38: link:../c is not another workspace package of this lockfile',
    ]);
  });

  it('leaves a package named link, and a deprecation message, alone', () => {
    const text = LOCK('', 'snapshots:', '', '  link@1.0.0:', '    deprecated: see link: the docs');
    assert.deepEqual(checkLinks(text), []);
  });
});

describe('checkPackageLock: links and the legacy tree', () => {
  const v2 = (packages, dependencies) =>
    JSON.stringify({ lockfileVersion: 2, packages: { '': {}, ...packages }, dependencies });

  it('passes a link to a package folder of the lockfile, and fails one outside it', () => {
    const folder = { 'packages/a': { version: '1.0.0' } };
    // (A workspace folder itself has no resolved URL, which fails on its own.)
    const links = (text) => checkPackageLock(text).filter((p) => p.includes('link'));
    assert.deepEqual(
      links(v2({ ...folder, 'node_modules/a': { resolved: 'packages/a', link: true } })),
      [],
    );
    for (const target of ['../outside', '/etc', 'packages/b', undefined]) {
      assert.deepEqual(
        links(v2({ ...folder, 'node_modules/a': { resolved: target, link: true } })),
        [`node_modules/a: link to ${target} is not a package folder of this lockfile`],
        String(target),
      );
    }
  });

  it('needs a plain registry version on a legacy entry without resolved', () => {
    assert.deepEqual(checkPackageLock(v2({}, { a: { version: '1.0.0', bundled: true } })), []);
    assert.deepEqual(
      checkPackageLock(
        v2(
          {},
          {
            a: { version: 'file:../outside' },
            b: { version: 'link:../outside', link: true },
            c: { dependencies: { d: { version: 'git+ssh://x.invalid/d.git' } } },
          },
        ),
      ),
      [
        'dependencies > a: version file:../outside is not a plain registry version',
        'dependencies > b: version link:../outside is not a plain registry version',
        'dependencies > c: version undefined is not a plain registry version',
        'dependencies > c > d: version git+ssh://x.invalid/d.git is not a plain registry version',
      ],
    );
  });
});
