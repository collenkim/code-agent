import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './commit-message.mjs';

const EVENTS = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit',
  'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge',
  'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive', 'post-update',
  'reference-transaction', 'push-to-checkout', 'pre-auto-gc', 'post-rewrite',
  'sendemail-validate', 'fsmonitor-watchman', 'p4-changelist', 'p4-prepare-changelist',
  'p4-post-changelist', 'p4-pre-submit', 'post-index-change',
];
const quote = value => `'${value.replaceAll("'", "'\"'\"'")}'`;
const slash = value => value.replaceAll('\\', '/');
const readConfig = (key, cwd, extra = []) => {
  const result = git(['config', ...extra, '--get', key], { cwd, optional: true });
  if (![0, 1].includes(result.status)) throw new Error(result.stderr.trim());
  return result.status === 0 ? result.stdout.trimEnd() : null;
};

function wrapper(event, previous) {
  const delegate = `${slash(previous || '.').replace(/\/$/, '')}/${event}`;
  const messageHook = ['prepare-commit-msg', 'commit-msg'].includes(event);
  return `#!/bin/sh
# commit-convention dispatcher v1; original hooks stay in their original directory.
previous_hook=${quote(delegate)}
if test -x "$previous_hook"; then
  "$previous_hook" "$@" || exit $?
fi
${messageHook ? `repo_root=$(git rev-parse --show-toplevel) || exit $?
exec node "$repo_root/scripts/git/commit-message.mjs" hook ${event} "$@"` : 'exit 0'}
`;
}

export function install(cwd = process.cwd()) {
  const root = git(['rev-parse', '--show-toplevel'], { cwd }).stdout.trim();
  if (git(['rev-parse', '--is-bare-repository'], { cwd }).stdout.trim() !== 'false') throw new Error('A working-tree repository is required');
  const managed = path.join(path.resolve(root, git(['rev-parse', '--git-common-dir'], { cwd }).stdout.trim()), 'commit-convention');
  const hooks = path.join(managed, 'hooks');
  const stateFile = path.join(managed, 'state.json');
  const desiredPath = slash(hooks);
  const template = '.gitmessage';
  for (const file of [template, 'scripts/git/commit-message.mjs']) {
    if (!existsSync(path.join(root, file))) throw new Error(`Required file missing: ${file}`);
  }
  // A worktree override would shadow --local configuration. Do not silently replace it.
  if (readConfig('extensions.worktreeConfig', cwd) === 'true') {
    for (const key of ['core.hooksPath', 'commit.template']) {
      if (readConfig(key, cwd, ['--worktree']) !== null) throw new Error(`Existing worktree override: ${key}; resolve it explicitly before installing`);
    }
  }
  const currentHooks = readConfig('core.hooksPath', cwd, ['--path']);
  for (const key of ['core.hooksPath', 'commit.template']) {
    const values = git(['config', '--local', '--get-all', key], { cwd, optional: true });
    if (values.status === 0 && values.stdout.trimEnd().split('\n').length > 1) {
      throw new Error(`Multiple local values for ${key}; resolve ambiguity before installing`);
    }
  }
  let state;
  if (existsSync(stateFile)) {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (state.version !== 1 || state.managedHooks !== desiredPath) throw new Error('Unknown installer state; no files changed');
    if (currentHooks !== desiredPath || readConfig('commit.template', cwd) !== template) {
      throw new Error('Local settings changed after installation; preserve them and resolve the conflict before reinstalling');
    }
  } else {
    if (existsSync(managed)) throw new Error(`Existing unmanaged directory: ${managed}`);
    if (currentHooks && path.resolve(root, currentHooks) === hooks) throw new Error('Recursive hooksPath; no files changed');
    state = {
      version: 1,
      managedHooks: desiredPath,
      previousHooks: currentHooks ?? slash(path.resolve(root, git(['rev-parse', '--git-path', 'hooks'], { cwd }).stdout.trim())),
      previousLocalHooks: readConfig('core.hooksPath', cwd, ['--local']),
      previousLocalTemplate: readConfig('commit.template', cwd, ['--local']),
    };
  }
  const previousDirectory = path.resolve(root, state.previousHooks);
  const extra = existsSync(previousDirectory) && statSync(previousDirectory).isDirectory()
    ? readdirSync(previousDirectory).filter(name => /^[a-z][a-z0-9-]*$/.test(name)) : [];
  const events = [...new Set([...EVENTS, ...extra])].sort();
  // Preflight every generated file before writing any. User edits are never overwritten.
  for (const event of events) {
    const file = path.join(hooks, event);
    if (existsSync(file) && readFileSync(file, 'utf8') !== wrapper(event, state.previousHooks)) {
      throw new Error(`Modified dispatcher: ${file}; no files changed`);
    }
  }
  mkdirSync(hooks, { recursive: true });
  for (const event of events) {
    const file = path.join(hooks, event);
    if (!existsSync(file)) writeFileSync(file, wrapper(event, state.previousHooks), { flag: 'wx', mode: 0o755 });
    if (process.platform !== 'win32') chmodSync(file, 0o755);
  }
  if (!existsSync(stateFile)) writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx' });
  if (currentHooks !== desiredPath) git(['config', '--local', 'core.hooksPath', desiredPath], { cwd });
  if (readConfig('commit.template', cwd) !== template) git(['config', '--local', 'commit.template', template], { cwd });
  return { hooksPath: desiredPath, template, previousHooks: state.previousHooks, dispatchers: events.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 2) throw new Error('Usage: node scripts/git/install-commit-hooks.mjs (run from the target repository)');
    console.log(JSON.stringify(install(), null, 2));
  } catch (error) { console.error(`commit-convention install: ${error.message}`); process.exitCode = 1; }
}
