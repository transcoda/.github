// The inputs of transcoda/transcoda#394: escaped workspace keys, `link:` versions in pnpm-lock.yaml,
// and links and the legacy `dependencies` tree in an npm package-lock.json.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkLinks,
  checkPackageLock,
  checkPnpmLock,
  checkWorkspace,
  workspacePackages,
} from './check-lockfile.mjs';
import { blockScalar } from './links.mjs';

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
    '        version: link:.',
    ...extra,
  ].join('\n');

const bad = (line, text) => `line ${line}: ${text} is not a link to another workspace package`;

describe('checkLinks: link: versions in pnpm-lock.yaml', () => {
  it('passes links to other importers, seen from the importer they are in', () => {
    assert.deepEqual(checkLinks(LOCK()), []);
    assert.deepEqual(checkLinks(LOCK(), ['packages/*', 'apps/*']), []);
    assert.deepEqual(checkPnpmLock(LOCK(), ['packages/*', 'apps/*']), []);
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
      bad(32, 'version: link:../../../outside'),
      bad(34, 'version: link:../web/src'),
      bad(36, 'version: link:/etc'),
      bad(37, 'flow: {specifier: x, version: link:../../apps/x}'),
    ]);
  });

  it('fails an importer that pnpm-workspace.yaml does not declare', () => {
    // Both links point into packages/shared, which `apps/*` leaves out.
    assert.deepEqual(checkLinks(LOCK(), ['apps/*']), [
      bad(23, 'version: link:../../packages/shared'),
      bad(29, 'version: link:.'),
    ]);
    assert.deepEqual(checkLinks(LOCK(), ['packages/*', '!packages/shared']).length, 2);
    assert.deepEqual(checkLinks(LOCK(), []).length, 2);
  });

  it("fails every form but pnpm's: quoted, continued, or in a block scalar", () => {
    const text = LOCK(
      '      q:',
      "        version: 'link:../shared extra'",
      '      cont:',
      '        version: link:../shared',
      '          extra',
      '      block:',
      '        version: |-',
      '          link:../../../outside',
      '      folded:',
      '        version: >',
      '          x',
    );
    assert.deepEqual(checkLinks(text), [
      bad(31, "version: 'link:../shared extra'"),
      bad(33, 'version: link:../shared'),
      'line 36: a block scalar, which pnpm does not write',
      bad(37, 'link:../../../outside'),
      'line 39: a block scalar, which pnpm does not write',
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
    assert.deepEqual(checkPnpmLock(text), [
      bad(32, 'a: link:packages/shared'),
      bad(38, 'c: link:../c'),
    ]);
  });

  it('leaves a package named link, and a deprecation message, alone', () => {
    const text = LOCK(
      '',
      'snapshots:',
      '',
      '  link@1.0.0:',
      '    deprecated: see link: the docs',
      '  x@1.0.0:',
      '    dependencies:',
      '      link: 1.0.0',
    );
    assert.deepEqual(checkLinks(text), []);
  });
});

describe('blockScalar', () => {
  it('finds a block scalar header after a key or a dash, with or without a comment', () => {
    for (const line of ['  a: |', '  a: >-', '  a: |2+ # c', '  - >', 'a:\t|-']) {
      assert.equal(blockScalar(line), true, line);
    }
    for (const line of ['  a: b', '  a: b | c', "  a: '|'", '  a: |x', '|']) {
      assert.equal(blockScalar(line), false, line);
    }
  });

  it('stays fast on a long line of near misses', () => {
    const started = performance.now();
    blockScalar(`a${': >#'.repeat(50_000)}x`);
    assert.ok(performance.now() - started < 500);
  });
});

describe('workspacePackages', () => {
  it('reads the packages list, plain or single-quoted, and nothing else', () => {
    const text = "packages:\n  - 'packages/*'\n  - apps/*  \n  # x\nallowBuilds:\n  - nope\n";
    assert.deepEqual(workspacePackages(text), ['packages/*', 'apps/*']);
    assert.deepEqual(workspacePackages("packages: ['a/*']\n"), []);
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
