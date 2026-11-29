// For the tests: the high-risk path lists core and transcoda-plugins gave their own copies of the
// gate (scripts/pr-gate.ts and scripts/pr-gate.mjs, as regular expressions), and the globs each now
// passes as the action's `risky` input. equivalence.test.mjs holds the two to the same answers.

/** Core's RISKY, as it was in scripts/pr-gate.ts. */
export const OLD_CORE = [
  /^\.github\//,
  /^scripts\//,
  /^docker\//,
  /(^|\/)Dockerfile[^/]*$/,
  /(^|\/)\.dockerignore$/,
  /^e2e\//,
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /(^|\/)\.npmrc$/,
  /^\.node-version$/,
  /^renovate\.json$/,
  /^\.coderabbit\.ya?ml$/,
  /(^|\/)[^/]+\.config\.[^/]+$/,
  /(^|\/)(AGENTS|CLAUDE)\.md$/,
  /(^|\/)\.(claude|vscode|cursor|devcontainer)\//,
  /(^|\/)\.mcp\.json$/,
  /(^|\/)\.git(attributes|modules)$/,
  /^apps\/server\/src\/platform\/official-plugins\.ts$/,
  /(^|\/)signing-keys[^/]*$/,
  /^apps\/server\/src\/plugins\/trust\//,
];

/** The plugins repository's RISKY, as it was in scripts/pr-gate.mjs. */
export const OLD_PLUGINS = [
  /^\.github\//,
  /^scripts\//,
  /^catalog\//,
  /(^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /(^|\/)\.npmrc$/,
  /^\.node-version$/,
  /^renovate\.json$/,
  /^\.coderabbit\.ya?ml$/,
  /(^|\/)[^/]+\.config\.[^/]+$/,
  /(^|\/)(AGENTS|CLAUDE)\.md$/,
  /(^|\/)\.(claude|vscode|cursor|devcontainer)\//,
  /(^|\/)\.mcp\.json$/,
  /(^|\/)\.git(attributes|modules)$/,
];

/** What both repositories count as high-risk. */
const SHARED = `
# CI, dependencies and package-manager settings
.github/**
scripts/**
**/package.json
pnpm-lock.yaml
pnpm-workspace.yaml
**/.npmrc
.node-version
renovate.json
.coderabbit.{yaml,yml}
# Tool configs that run as code (vite, vitest, playwright, tsdown) or steer one
**/?*.config.?*
# What coding agents and editors read and run: instructions, settings, MCP servers, tasks
**/{AGENTS,CLAUDE}.md
**/.{claude,vscode,cursor,devcontainer}/**
**/.mcp.json
# Git attributes (filters, diff and merge drivers) and submodules (code from elsewhere)
**/.git{attributes,modules}
`;

/** Core's `risky` input (README, "actions/pr-gate"). */
export const CORE_GLOBS = `${SHARED}
# Docker images and the browser tests' container
docker/**
**/Dockerfile*
**/.dockerignore
e2e/**
# The plugin trust chain: pinned keys, signature, catalog and blocklist checks
apps/server/src/platform/official-plugins.ts
**/signing-keys*
apps/server/src/plugins/trust/**
`;

/** The plugins repository's `risky` input (README, "actions/pr-gate"). */
export const PLUGINS_GLOBS = `${SHARED}
# The catalog and its blocklist
catalog/**
`;
