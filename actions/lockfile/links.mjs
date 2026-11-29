// The `link:` part of the lockfile check (check-lockfile.mjs): a link in pnpm-lock.yaml points at
// a local directory, which no resolution covers, so only links between declared workspace
// packages pass.
import { posix } from 'node:path';
import { matcher } from '../../lib/glob.mjs';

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
    if (blockScalar(line)) {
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
 * Whether a line starts a block scalar: a `|` or `>` header (with its indicators) as the value of a
 * key or a list item, optionally followed by a comment. Read token by token, in linear time.
 * @param {string} line
 */
export function blockScalar(line) {
  const tokens = line.trim().split(/\s+/);
  return tokens.some(
    (t, k) =>
      k > 0 &&
      /^[|>][-+0-9]*$/.test(t) &&
      (tokens[k - 1]?.endsWith(':') || tokens[k - 1] === '-') &&
      (k === tokens.length - 1 || tokens[k + 1]?.startsWith('#')),
  );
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
