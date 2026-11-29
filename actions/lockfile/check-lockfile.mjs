#!/usr/bin/env node
// Every package the lockfiles resolve comes from the npm registry, or is the shared tooling
// (@transcoda/dev-config) from a pinned commit of transcoda/.github. Anything else (another
// registry, a tarball on some other host, a git or local-directory dependency) fails, so a
// pull request cannot swap in a package from elsewhere by editing the lockfile.
// - pnpm-lock.yaml: each `resolution: {...}` is integrity only (the registry), or a git-hosted
//   tarball (`gitHosted: true`) on an allowed URL. No git, directory or file: resolutions, no
//   tarball on a registry package, and every URL in the file is allowed.
//   The check reads the lines as pnpm writes them and fails on what it cannot read that way:
//   double quotes or backslashes (quoted or escaped keys), a `resolution` or `tarball` key in
//   any other form, or a block scalar. A `link:` version, in pnpm's one form, must name another
//   importer of the lockfile, seen from the importer it is in, that pnpm-workspace.yaml's
//   `packages` globs declare.
// - Each npm package-lock.json named with --package-lock (core's docker/corepack one): a version 2
//   or 3 lockfile whose every `resolved` is an allowed URL, and a registry URL is the tarball of
//   that entry's own name and version; a link points at a package folder inside the lockfile, and
//   an entry of version 2's legacy `dependencies` tree without `resolved` has a plain version.
// - .npmrc and pnpm-workspace.yaml: no registry other than the npm registry (an integrity-only
//   resolution is fetched from whatever registry is configured), and no pnpmfile (it could
//   rewrite what gets installed). pnpm-workspace.yaml may hold no double quotes or backslashes
//   (outside comments), so no quoted or escaped key hides a registry or pnpmfile.
// It has no dependencies, so CI runs it before `pnpm install` (action.yml) as well as in a
// repository's own `pnpm check` (the @transcoda/dev-config bin):
//   transcoda-check-lockfile [--package-lock <file>]... [<root>]
// <root> is the checkout to check (default: the current directory); --package-lock paths are
// relative to it. Exits 0 when fine, 1 with one line per problem, 2 for bad arguments.
import { existsSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { matcher } from '../../lib/glob.mjs';
import { isMain } from '../../lib/main.mjs';

const REGISTRY = 'https://registry.npmjs.org/';
const ALLOWED_URLS = [
  /^https:\/\/registry\.npmjs\.org\/[^\s]+$/,
  /^https:\/\/codeload\.github\.com\/transcoda\/\.github\/tar\.gz\/[0-9a-f]{40}$/,
];
const RESOLUTION_FIELDS = ['integrity', 'tarball', 'gitHosted'];

/** @param {string} url */
export const allowedUrl = (url) => ALLOWED_URLS.some((re) => re.test(url));

const SCHEME = /[a-z0-9+.-]/i;
const LETTER = /[a-z]/i;
const URL_END = /[\s,}']/;

/**
 * The URLs in a line: what `line.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s,}']+/gi)` finds, in one pass
 * (that expression takes quadratic time on a long run of scheme characters without `://`).
 * A URL is a scheme (a letter, then letters, digits, `+`, `.` or `-`), `://`, and everything up to
 * a space, comma, `}` or `'`; the scheme starts at the first letter of its run of scheme characters.
 * @param {string} line
 * @returns {string[]}
 */
export function urlsIn(line) {
  const urls = [];
  let i = 0;
  while (i < line.length) {
    if (!SCHEME.test(line.charAt(i))) {
      i++;
      continue;
    }
    // A run of scheme characters [start, end): a URL when `://` and at least one more character
    // follow it and the run has a letter, where the scheme starts.
    const start = i;
    while (i < line.length && SCHEME.test(line.charAt(i))) i++;
    const end = i;
    if (!line.startsWith('://', end)) continue;
    let rest = end + 3;
    while (rest < line.length && !URL_END.test(line.charAt(rest))) rest++;
    let from = start;
    while (from < end && !LETTER.test(line.charAt(from))) from++;
    if (rest === end + 3 || from === end) continue;
    urls.push(line.slice(from, rest));
    i = rest;
  }
  return urls;
}

/**
 * Problems in a pnpm-lock.yaml's text, each prefixed with its line number. `packages` are the
 * workspace's package globs (pnpm-workspace.yaml), which every link must match; leave them out
 * to check links against the importers only.
 * @param {string} text
 * @param {string[]} [packages]
 * @returns {string[]}
 */
export function checkPnpmLock(text, packages) {
  const problems = [];
  for (const [i, line] of text.split('\n').entries()) {
    const at = `line ${i + 1}`;
    if (/["\\]/.test(line)) {
      problems.push(`${at}: double quote or backslash, which pnpm does not write`);
      continue;
    }
    // A deprecation message is text pnpm shows, not a source; any other URL must be allowed.
    if (!/^\s*deprecated:/.test(line)) {
      for (const url of urlsIn(line)) {
        if (!allowedUrl(url)) problems.push(`${at}: ${url} is not on an allowed host`);
      }
    }
    const resolution = /^\s*resolution: \{([^{}]*)\}$/.exec(line);
    if (!resolution) {
      if (/(resolution|tarball)'?\s*:/.test(line)) {
        problems.push(`${at}: a resolution or tarball key not in pnpm's one-line form`);
      }
      continue;
    }
    const fields = new Map(
      (resolution[1] ?? '').split(', ').map((part) => {
        const [key = '', ...rest] = part.split(': ');
        return [key, rest.join(': ')];
      }),
    );
    for (const [key, value] of fields) {
      if (!RESOLUTION_FIELDS.includes(key))
        problems.push(`${at}: resolution field ${key} (${value}) is not allowed`);
    }
    const tarball = fields.get('tarball');
    if (tarball !== undefined && !allowedUrl(tarball)) {
      problems.push(`${at}: tarball ${tarball} is not on an allowed host`);
    }
    // pnpm writes a tarball only for a git-hosted package; a registry package is fetched by name,
    // version and integrity, so a tarball there would swap in another file.
    if (tarball !== undefined && fields.get('gitHosted') !== 'true') {
      problems.push(`${at}: tarball on a package that is not git-hosted`);
    }
    if (!fields.has('integrity')) problems.push(`${at}: resolution has no integrity hash`);
  }
  problems.push(...checkLinks(text, packages));
  return problems.sort((a, b) => lineOf(a) - lineOf(b));
}

/** @param {string} problem */
const lineOf = (problem) => Number(/^line (\d+)/.exec(problem)?.[1] ?? 0);

/** pnpm's one form of a link: `version: link:<path>` alone on its line, under an importer. */
const CANONICAL_LINK = /^( +)version: link:([^\s'#,{}[\]]+)$/;
/** A dependency key named `link` (the npm package), which is not a link. */
const LINK_KEY = /^\s*'?link'?:(?=\s|$)/;

/**
 * Problems with `link:` versions in a pnpm-lock.yaml's text: a link points at a local directory,
 * which no resolution covers, so it must be another importer of the lockfile, seen from the
 * importer it is in, and (given `workspacePackages`, the `packages` globs of pnpm-workspace.yaml)
 * a package the workspace declares, or the root. Only pnpm's own form passes: `version: link:<path>`
 * alone on its line in `importers`, with no continuation line. Any other `link:` (in a package, a
 * snapshot or an override, quoted, in a flow mapping) fails, and so does every block scalar
 * (`|`, `>`), which pnpm does not write and which could hide one.
 * @param {string} text
 * @param {string[]} [workspacePackages]
 * @returns {string[]}
 */
export function checkLinks(text, workspacePackages) {
  const lines = text.split('\n');
  /** The importer each line is in, or null outside the `importers` section. */
  const importerOf = [];
  const importers = new Set();
  let section = '';
  let importer = null;
  for (const line of lines) {
    if (/^\S/.test(line)) {
      section = line;
      importer = null;
    } else if (section === 'importers:') {
      const key = /^ {2}([^\s'#][^:]*|'[^']*'):\s*$/.exec(line)?.[1];
      if (key !== undefined) {
        importer = posix.normalize(key.replace(/^'(.*)'$/, '$1'));
        importers.add(importer);
      }
    }
    importerOf.push(importer);
  }
  const declared =
    workspacePackages === undefined
      ? () => true
      : workspacePackages.some((g) => !g.startsWith('!'))
        ? matcher(workspacePackages)
        : () => false;
  const indent = (line) => /^ */.exec(line)?.[0].length ?? 0;
  const problems = [];
  for (const [i, line] of lines.entries()) {
    if (/^\s*(#|deprecated:)/.test(line)) continue;
    const at = `line ${i + 1}`;
    if (/:\s+[|>][-+0-9]*\s*(#.*)?$/.test(line) || /^\s*-\s+[|>][-+0-9]*\s*$/.test(line)) {
      problems.push(`${at}: a block scalar, which pnpm does not write`);
      continue;
    }
    if (!line.replace(LINK_KEY, '').includes('link:')) continue;
    const link = CANONICAL_LINK.exec(line);
    const from = importerOf[i];
    const next = lines.slice(i + 1).find((l) => l.trim() !== '');
    const path = link?.[2] ?? '';
    const target = link && from !== null && !path.startsWith('/') ? posix.join(from, path) : null;
    if (
      target === null ||
      (next !== undefined && indent(next) > (link?.[1]?.length ?? 0)) ||
      !importers.has(target) ||
      (target !== '.' && !declared(target))
    ) {
      problems.push(`${at}: ${line.trim()} is not a link to another workspace package`);
    }
  }
  return problems;
}

/**
 * The `packages` globs of a pnpm-workspace.yaml (its block list, plain or single-quoted items).
 * @param {string} text
 * @returns {string[]}
 */
export function workspacePackages(text) {
  const globs = [];
  let inPackages = false;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) inPackages = /^packages:\s*$/.test(line);
    else if (inPackages) {
      const item = /^\s+-\s+'?([^'#\s]+)'?\s*$/.exec(line)?.[1];
      if (item !== undefined) globs.push(item);
    }
  }
  return globs;
}

/**
 * @typedef {{ name?: string, version?: string, resolved?: string, link?: boolean,
 *   dependencies?: Record<string, LockEntry> }} LockEntry
 */

/**
 * The npm registry's tarball URL for a package at a version, or undefined when the name or the
 * version is not one the registry serves (an alias like `npm:other@1.0.0`, a range, a path).
 * @param {string} name
 * @param {string | undefined} version
 * @returns {string | undefined}
 */
export function registryTarball(name, version) {
  const m = /^(?:@([a-z0-9][a-z0-9._-]*)\/)?([a-z0-9][a-z0-9._-]*)$/.exec(name);
  if (!m || version === undefined || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) {
    return undefined;
  }
  return `${REGISTRY}${name}/-/${m[2]}-${version}.tgz`;
}

/**
 * Problems in an npm package-lock.json's text.
 * @param {string} text
 * @returns {string[]}
 */
export function checkPackageLock(text) {
  /** @type {{ lockfileVersion?: number, packages?: Record<string, LockEntry>,
   *   dependencies?: Record<string, LockEntry> }} */
  const lock = JSON.parse(text);
  if (
    (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) ||
    typeof lock.packages !== 'object'
  ) {
    return ['not a version 2 or 3 lockfile with a packages object'];
  }
  /** @type {string[]} */
  const problems = [];
  const packages = lock.packages;
  /** @type {(path: string, name: string, entry: LockEntry, legacy: boolean) => void} */
  const check = (path, name, entry, legacy) => {
    // A link (packages only) points at a package folder of this lockfile: not outside it.
    if (entry.link && !legacy) {
      const target = entry.resolved;
      if (
        typeof target !== 'string' ||
        target === '' ||
        target.startsWith('/') ||
        target.split('/').includes('..') ||
        !Object.hasOwn(packages, target)
      ) {
        problems.push(`${path}: link to ${target} is not a package folder of this lockfile`);
      }
      return;
    }
    if (entry.resolved === undefined) {
      // The legacy tree leaves `resolved` out of bundled packages; their version is then a plain
      // registry version, never a `file:` or `link:` path.
      if (!legacy) problems.push(`${path}: no resolved URL`);
      else if (registryTarball(name, entry.version) === undefined) {
        problems.push(`${path}: version ${entry.version} is not a plain registry version`);
      }
    } else if (!allowedUrl(entry.resolved)) {
      problems.push(`${path}: resolved ${entry.resolved} is not on an allowed host`);
    } else if (entry.resolved.startsWith(REGISTRY)) {
      const expected = registryTarball(name, entry.version);
      if (entry.resolved !== expected) {
        problems.push(
          `${path}: resolved ${entry.resolved} is not ${expected ?? `a tarball of ${name} at a plain version`}`,
        );
      }
    }
  };
  for (const [path, entry] of Object.entries(lock.packages)) {
    // The name is the folder after the last node_modules/, or `name` for an alias.
    if (path !== '') check(path, entry.name ?? path.replace(/^.*node_modules\//, ''), entry, false);
  }
  // Version 2 also keeps the old `dependencies` tree, which older npm reads.
  /** @type {(deps: Record<string, LockEntry> | undefined, at: string) => void} */
  const walk = (deps, at) => {
    for (const [name, entry] of Object.entries(deps ?? {})) {
      check(`${at}${name}`, name, entry, true);
      walk(entry.dependencies, `${at}${name} > `);
    }
  };
  walk(lock.dependencies, 'dependencies > ');
  return problems;
}

/**
 * Problems in an .npmrc's text: any registry setting but the npm registry itself.
 * @param {string} text
 * @returns {string[]}
 */
export function checkNpmrc(text) {
  const problems = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (!/registry/i.test(line)) continue;
    const m = /^((?:@[a-z0-9][a-z0-9._-]*:)?registry)=(\S+)$/.exec(line.trim());
    if (!m || m[2]?.replace(/\/?$/, '/') !== REGISTRY) {
      problems.push(`line ${i + 1}: ${line.trim()} is not registry=${REGISTRY}`);
    }
  }
  return problems;
}

/**
 * Problems in a pnpm-workspace.yaml's text: registries and pnpmfiles are set nowhere, and no line
 * but a comment holds a double quote or backslash, so a quoted or escaped key (`"regi\x73try"`)
 * can't hide one.
 * @param {string} text
 * @returns {string[]}
 */
export function checkWorkspace(text) {
  return text.split('\n').flatMap((line, i) => {
    if (/registr|pnpmfile/i.test(line)) {
      return [`line ${i + 1}: ${line.trim()} (registries and pnpmfiles are not allowed)`];
    }
    if (/["\\]/.test(line) && !/^\s*#/.test(line)) {
      return [`line ${i + 1}: double quote or backslash (use plain or single-quoted text)`];
    }
    return [];
  });
}

/**
 * Every problem in the repository's lockfiles and package-manager settings, prefixed with the file.
 * @param {string} root
 * @param {string[]} [packageLocks] npm package-lock.json files to check too, relative to `root`
 * @returns {string[]}
 */
export function checkLockfiles(root, packageLocks = []) {
  /** @param {string} file */
  const read = (file) => readFileSync(join(root, file), 'utf8');
  /** @type {(file: string, problems: string[]) => string[]} */
  const prefixed = (file, problems) => problems.map((p) => `${file} ${p}`);
  const problems = [
    ...prefixed(
      'pnpm-lock.yaml',
      checkPnpmLock(read('pnpm-lock.yaml'), workspacePackages(read('pnpm-workspace.yaml'))),
    ),
    ...packageLocks.flatMap((file) => prefixed(file, checkPackageLock(read(file)))),
    ...prefixed('pnpm-workspace.yaml', checkWorkspace(read('pnpm-workspace.yaml'))),
  ];
  if (existsSync(join(root, '.npmrc')))
    problems.push(...prefixed('.npmrc', checkNpmrc(read('.npmrc'))));
  for (const file of ['.pnpmfile.cjs', '.pnpmfile.mjs']) {
    if (existsSync(join(root, file)))
      problems.push(`${file}: a pnpmfile can rewrite what gets installed`);
  }
  return problems;
}

/**
 * `[--package-lock <file>]... [--] [<root>]`; null when the arguments are not that.
 * @param {string[]} argv
 * @returns {{ root: string, packageLocks: string[] } | null}
 */
export function parseArgs(argv) {
  const packageLocks = [];
  const roots = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '--') {
      roots.push(...argv.slice(i + 1));
      break;
    }
    if (a === '--package-lock') {
      const file = argv[++i];
      if (!file) return null;
      packageLocks.push(file);
    } else if (a.startsWith('-')) return null;
    else roots.push(a);
  }
  if (roots.length > 1) return null;
  return { root: roots[0] ?? '.', packageLocks };
}

/** The CLI; returns the exit code. */
export function run(argv, out = console.log, err = console.error) {
  const args = parseArgs(argv);
  if (!args) {
    err('usage: transcoda-check-lockfile [--package-lock <file>]... [<root>]');
    return 2;
  }
  const problems = checkLockfiles(resolve(args.root), args.packageLocks);
  if (problems.length > 0) {
    err('Lockfile sources outside the npm registry and transcoda/.github:');
    for (const p of problems) err(`  - ${p}`);
    return 1;
  }
  out('check-lockfile: ok');
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = run(process.argv.slice(2));
