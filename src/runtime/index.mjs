import { realpath, stat } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, relative, resolve, sep } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { getWorkspaceSpecs } from '../tool-specs.mjs';
import { CommandJobs, truncateCommandResultJson, truncateOutputText } from './command-jobs.mjs';
import { resolveWorkspaceShell, scriptArguments } from './shell.mjs';
export { resolveWorkspaceShell, truncateOutputText };
import { randomUUID } from 'node:crypto';
import { Context } from '@deepseek-ai/cordis';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy';
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox';
import LocalSandboxProvider from '@deepseek-ai/dsh-sandbox-local';
import { createDownloadTool, downloadLimits } from './download.mjs';

export function isProtectedWritePath(targetPath, protectedRoots) {
  if (process.env.TINA_ALLOW_PROTECTED_WRITES === '1') return false;
  const roots = protectedRoots ?? process.env.TINA_PROTECTED_WRITE_PATHS?.split(delimiter).map(root => root.trim()).filter(Boolean) ?? [];
  const target = resolve(targetPath);
  return roots.some(root => {
    const rel = relative(resolve(root), target);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  });
}

// Scope units have no exec context. Set the score in the process that execs the command.
// FD 3 acknowledges scope startup before any user command can run, so fallback cannot replay it.
const scopeLauncher = String.raw`
printf '%s\n' "$1" > /proc/self/oom_score_adj || :
shift
printf '1' >&3 || exit 125
exec "$@" 3>&-
`;

export function buildIsolatedCommand(argv, {
  platform = process.platform, env = process.env, systemdRunPath, systemdVersion = 0,
  enforcement = 'none', unitName,
} = {}) {
  if (platform !== 'linux' || env.TINA_WORKSPACE_ISOLATE_SCOPE !== '1' || !systemdRunPath) {
    return { argv, enforcement };
  }
  unitName ??= `tina-ws-${randomUUID().slice(0, 8)}`;
  return {
    argv: [typeof systemdRunPath === 'string' ? systemdRunPath : 'systemd-run', '--user', '--scope', '--quiet',
      `--unit=${unitName}`,
      '-p', `MemoryHigh=${env.TINA_WORKSPACE_MEM_HIGH ?? '4G'}`,
      '-p', `MemoryMax=${env.TINA_WORKSPACE_MEM_MAX ?? '6G'}`,
      '-p', `MemorySwapMax=${env.TINA_WORKSPACE_MEM_SWAP_MAX ?? '2G'}`,
      '-p', 'KillSignal=SIGKILL',
      ...(systemdVersion >= 253 ? ['-p', 'OOMPolicy=kill'] : []),
      ...(systemdVersion >= 254 ? ['--expand-environment=no'] : []),
      '--', '/bin/sh', '-c', scopeLauncher, 'tina-workspace', env.TINA_WORKSPACE_OOM_SCORE_ADJ ?? '400', ...argv],
    enforcement: 'systemd-user-scope',
    unitName,
  };
}

export function classifyExitDiagnostic({ code, signal, reason = null, scopeResult, memoryOomEvents }) {
  if (scopeResult === 'oom-kill' || memoryOomEvents > 0) {
    return { oomKilled: true, diagnostic: 'Process was terminated by the Linux OOM killer inside the isolated workspace memory scope. Reduce memory usage or offload weights.' };
  }
  if (reason === 'timeout') {
    return { diagnostic: 'Process exceeded timeoutMs and was terminated. For heavy or long tasks, pass waitMs=0 to run as a background job with sufficient timeoutMs.' };
  }
  if (reason === 'aborted') return { diagnostic: 'Process was cancelled/aborted before completion.' };
  if (reason === null && signal === 'SIGKILL') return { suspectedOom: true, diagnostic: 'Process received SIGKILL. Its cause is unknown.' };
  if (reason === null && code === 137) return { diagnostic: 'Exit code 137; the cause is unknown.' };
  return { diagnostic: null };
}

function systemdCommand(file, args, env) {
  return new Promise(resolve => {
    execFile(file, args, { env, timeout: 800, killSignal: 'SIGKILL', maxBuffer: 8192 }, (error, stdout) => {
      resolve(error ? null : stdout.trim());
    });
  });
}

let systemdRun;
async function findSystemdRun() {
  for (const systemdRunPath of ['/usr/bin/systemd-run', 'systemd-run']) {
    const version = await systemdCommand(systemdRunPath, ['--version']);
    if (version !== null) return { systemdRunPath, systemdVersion: Number(/^systemd (\d+)/.exec(version)?.[1] ?? 0) };
  }
  return {};
}

function decodePage(bytes) {
  for (let trim = 0; trim <= 3 && trim <= bytes.length; trim++) {
    try {
      const length = bytes.length - trim;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      if (!bytes.length || length) return { text, length };
    } catch { /* An incomplete trailing code point may span the next page. */ }
  }
  throw new Error('WORKSPACE_INVALID_UTF8_OR_OFFSET');
}

function applyBatchEdits(original, edits) {
  const matches = edits.map((edit, index) => {
    if (typeof edit?.oldString !== 'string' || !edit.oldString || typeof edit.newString !== 'string') {
      throw new TypeError(`edits[${index}] requires oldString and newString`);
    }
    const start = original.indexOf(edit.oldString);
    if (start < 0) throw new Error(`WORKSPACE_EDIT_NOT_FOUND: edits[${index}]`);
    if (original.indexOf(edit.oldString, start + 1) >= 0) throw new Error(`WORKSPACE_EDIT_AMBIGUOUS: edits[${index}]`);
    return { index, start, end: start + edit.oldString.length, text: edit.newString };
  }).sort((a, b) => a.start - b.start);

  const parts = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start < cursor) throw new Error(`WORKSPACE_EDIT_OVERLAP: edits[${match.index}]`);
    parts.push(original.slice(cursor, match.start), match.text);
    cursor = match.end;
  }
  parts.push(original.slice(cursor));
  return parts.join('');
}

/** Create an owned Cordis scope. Call dispose() when its World stops. */
export async function openDshWorkspace({
  root, sessionId = 'main', authorize = () => true, mode = 'danger-full-access',
  enableProcess = true, processEnv, enableDownload = false, downloadOptions,
  jobsDir, onJobComplete, onJobError, maxWaitMs = 600000,
}) {
  if (typeof sessionId !== 'string' || !sessionId || typeof authorize !== 'function') {
    throw new TypeError('sessionId and an authorization callback are required');
  }
  if (!['workspace-write', 'danger-full-access'].includes(mode)) throw new TypeError('Unsupported workspace mode');
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 3600000) {
    throw new TypeError('maxWaitMs must be a safe integer between 0 and 3600000');
  }
  const unrestricted = mode === 'danger-full-access';
  if (enableDownload) downloadLimits(downloadOptions);
  const workspace = await realpath(root);
  if (!(await stat(workspace)).isDirectory()) throw new Error('WORKSPACE_NOT_DIRECTORY');
  const ctx = new Context();
  const fibers = [];
  const active = new Map();
  const searchPages = new Map();
  const jobs = enableProcess && jobsDir ? new CommandJobs(jobsDir, onJobComplete, onJobError, maxWaitMs) : null;
  let closed = false;
  let disposing;
  function dispose() {
    if (disposing) return disposing;
    closed = true;
    disposing = (async () => {
      const jobsClosing = jobs?.close();
      for (const controller of active.values()) controller.abort();
      await jobsClosing;
      await Promise.allSettled([...active.keys()]);
      const errors = [];
      for (const fiber of fibers.reverse()) {
        try { await fiber.dispose(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, 'Failed to dispose one or more DSH workspace plugins');
    })();
    return disposing;
  }
  try {
    for (const [plugin, config] of [
      [SessionProjectionRegistry, {}],
      [SandboxPolicyService, { mode, workspaceRoot: workspace }],
      [SandboxedFileSystem, { cwd: workspace }],
      ...(!unrestricted || enableDownload ? [[LocalSandboxProvider, {}]] : []),
    ]) {
      const fiber = ctx.plugin(plugin, config);
      fibers.push(fiber);
      await fiber;
    }
  } catch (error) {
    await dispose();
    throw error;
  }
  const policy = { mode, workspaceRoot: workspace, sessionId };
  async function targetFor(path, operation, context, confined = !unrestricted) {
    if (closed) throw new Error('WORKSPACE_CLOSED');
    context?.signal?.throwIfAborted();
    if (typeof path !== 'string' || !path.trim()) throw new TypeError('path is required');
    const target = await ctx.fs.resolve(path, { cwd: workspace, signal: context?.signal });
    if (operation === 'write' && isProtectedWritePath(target.targetKey)) {
      throw new Error('WORKSPACE_PROTECTED_PATH: path is protected by the host configuration.');
    }
    if (confined) {
      const rel = relative(workspace, target.targetKey);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('WORKSPACE_PATH_OUTSIDE');
    }
    if (!await authorize({ operation, sessionId, target, context })) throw new Error('WORKSPACE_PERMISSION_DENIED');
    context?.signal?.throwIfAborted();
    return target;
  }
  const maxTimeout = unrestricted ? 2 ** 31 - 1 : 60000;
  const defaultWaitMs = Math.min(60000, maxWaitMs);
  const shell = resolveWorkspaceShell(processEnv);
  const readConflict = 'WORKSPACE_REVISION_CONFLICT: Read this file again at offset 0 without version to get its current version.';
  const handlers = {
    async workspace_read({ path, offset = 0, limit = 65536, version }, context) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative safe integer in bytes');
      if (!Number.isSafeInteger(limit) || limit < 4 || limit > 262144) throw new TypeError('limit must be an integer from 4 to 262144 bytes');
      if (offset > 0 && (typeof version !== 'string' || !version)) {
        throw new TypeError('WORKSPACE_READ_VERSION_REQUIRED: Pass version from a previous read of this file. ' +
          'For the next page, use its nextOffset as offset. If you have no version, read at offset 0 first.');
      }
      const target = await targetFor(path, 'read', context);
      const before = await ctx.fs.stat(target, context?.signal);
      if (!before || before.type !== 'file') throw new Error('WORKSPACE_NOT_FILE');
      if (version !== undefined && version !== before.version) throw new Error(readConflict);
      if (offset > before.size) throw new RangeError('Read offset exceeds file size');
      const bytes = await ctx.fs.readByteRange(target, { offset, length: Math.min(limit, before.size - offset) }, context?.signal);
      const after = await ctx.fs.stat(target, context?.signal);
      if (!after || before.version !== after.version) throw new Error(readConflict);
      if (bytes.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
      const { text, length } = decodePage(bytes);
      return JSON.stringify({ text, version: after.version, offset, nextOffset: offset + length,
        complete: offset + length === after.size, size: after.size });
    },
    async workspace_create({ path, text }, context) {
      if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024) {
        throw new TypeError('text must be a UTF-8 string no larger than 1 MiB');
      }
      const target = await targetFor(path, 'write', context);
      const result = await ctx.fs.writeText(target, text, { kind: 'createIfAbsent' }, context?.signal, policy);
      return JSON.stringify({ version: result.version });
    },
    async workspace_search({ query, path, cursor }, context) {
      let page;
      if (cursor !== undefined) {
        page = searchPages.get(cursor);
        if (!page) throw new Error('WORKSPACE_SEARCH_CURSOR_UNKNOWN');
        if ((query !== undefined && query !== page.state.query) ||
            (path !== undefined && path !== page.state.startPath)) throw new Error('WORKSPACE_SEARCH_CURSOR_MISMATCH');
      } else {
        if (typeof query !== 'string' || !query || query.length > 1000 || /[\r\n]/.test(query)) {
          throw new TypeError('query must be a non-empty, single-line string of at most 1000 characters');
        }
        const startPath = path ?? '.';
        const start = await targetFor(startPath, 'read', context);
        page = { state: { query, startPath, pending: [start], visited: [], entries: [], entryIndex: 0, file: null } };
      }
      await targetFor(page.state.startPath, 'read', context);
      if (!page.result) {
        if (!page.pending) page.pending = (async () => {
          const state = structuredClone(page.state);
          const matches = [];
          const skipped = [];
          let scanned = 0;
          let chunks = 0;
          while (matches.length < 100) {
            context?.signal?.throwIfAborted();
            if (state.file) {
              const fileTarget = await targetFor(state.file.path, 'read', context);
              if (!state.file.buffer && !state.file.eof) {
                if (chunks >= 64) break;
                const before = await ctx.fs.stat(fileTarget, context?.signal);
                if (!before || before.version !== state.file.version) throw new Error('WORKSPACE_REVISION_CONFLICT');
                const bytes = await ctx.fs.readByteRange(fileTarget,
                  { offset: state.file.offset, length: Math.min(65536, before.size - state.file.offset) }, context?.signal);
                const after = await ctx.fs.stat(fileTarget, context?.signal);
                if (!after || after.version !== before.version) throw new Error('WORKSPACE_REVISION_CONFLICT');
                if (bytes.includes(0)) {
                  skipped.push({ path: state.file.path, reason: 'binary' });
                  state.file = null;
                  continue;
                }
                let decoded;
                try { decoded = decodePage(bytes); }
                catch (error) {
                  if (error.message !== 'WORKSPACE_INVALID_UTF8_OR_OFFSET') throw error;
                  skipped.push({ path: state.file.path, reason: 'invalid-utf8' });
                  state.file = null;
                  continue;
                }
                state.file.offset += decoded.length;
                state.file.buffer = decoded.text;
                state.file.eof = state.file.offset === before.size;
                chunks++;
              }
              const newline = state.file.buffer.indexOf('\n');
              const segment = newline < 0 ? state.file.buffer : state.file.buffer.slice(0, newline);
              const combined = state.file.tail + segment;
              const matchIndex = combined.indexOf(state.query);
              if (!state.file.matched && matchIndex >= 0) {
                state.file.matched = true;
                state.file.matchSnippet = combined.slice(Math.max(0, matchIndex - 120), matchIndex + state.query.length + 120);
              }
              state.file.tail = state.query.length > 1 ? combined.slice(-(state.query.length - 1)) : '';
              state.file.buffer = newline < 0 ? '' : state.file.buffer.slice(newline + 1);
              if (newline >= 0 || state.file.eof) {
                if (state.file.matched) matches.push({ path: state.file.path, line: state.file.line, text: state.file.matchSnippet });
                state.file.line++;
                state.file.tail = '';
                state.file.matchSnippet = '';
                state.file.matched = false;
                if (newline < 0 && state.file.eof) state.file = null;
              }
              if (matches.length >= 100) break;
              if (state.file) continue;
            }
            if (scanned >= 2000) break;
            if (state.entryIndex >= state.entries.length) {
              const directory = state.pending.pop();
              if (!directory) break;
              if (state.visited.includes(directory.targetKey)) continue;
              state.visited.push(directory.targetKey);
              const checked = await targetFor(directory.displayPath, 'read', context);
              state.entries = await ctx.fs.listDir(checked, context?.signal);
              state.entryIndex = 0;
              continue;
            }
            const entry = state.entries[state.entryIndex++];
            scanned++;
            let target;
            try { target = await targetFor(entry.target.displayPath, 'read', context); }
            catch (error) { if (error.message === 'WORKSPACE_PATH_OUTSIDE') continue; throw error; }
            if (entry.type === 'directory') state.pending.push(target);
            else if (entry.type === 'file') {
              const info = await ctx.fs.stat(target, context?.signal);
              if (!info || info.type !== 'file') continue;
              state.file = { path: unrestricted ? target.targetKey : relative(workspace, target.targetKey),
                version: info.version, offset: 0,
                line: 1, tail: '', matchSnippet: '', matched: false, buffer: '', eof: false };
            }
          }
          const more = Boolean(state.file || state.entryIndex < state.entries.length || state.pending.length);
          let nextCursor = null;
          if (more) {
            if (searchPages.size >= 128) searchPages.delete(searchPages.keys().next().value);
            nextCursor = randomUUID();
            searchPages.set(nextCursor, { state });
          }
          return { matches, skipped, truncated: more, nextCursor };
        })();
        try { page.result = await page.pending; } finally { page.pending = undefined; }
      }
      for (const match of page.result.matches) await targetFor(match.path, 'read', context);
      return JSON.stringify(page.result);
    },
    async workspace_edit({ path, version, oldString, newString, edits }, context) {
      if (typeof version !== 'string' || !version) throw new TypeError('version is required');
      const target = await targetFor(path, 'write', context);
      if (edits !== undefined) {
        if (!Array.isArray(edits) || !edits.length || oldString !== undefined || newString !== undefined) {
          throw new TypeError('provide a non-empty edits array or the single replacement fields');
        }
        const before = await ctx.fs.stat(target, context.signal);
        if (before?.version !== version) throw new Error('WORKSPACE_REVISION_CONFLICT');
        const bytes = await ctx.fs.readBytes(target, context.signal);
        if (bytes.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
        const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const content = applyBatchEdits(original, edits);
        const result = await ctx.fs.writeText(target, content, { kind: 'replaceIfVersion', version }, context.signal, policy);
        return JSON.stringify({ version: result.version, replacements: edits.length });
      }
      if (typeof oldString !== 'string' || !oldString || typeof newString !== 'string') {
        throw new TypeError('oldString and newString are required');
      }
      const result = await ctx.fs.editText(target, { oldString, newString, replaceAll: false }, { version }, context?.signal, policy);
      return JSON.stringify({ version: result.version });
    },
    async workspace_run({ script, command, args, cwd, timeoutMs = unrestricted ? undefined : 30000, waitMs = defaultWaitMs }, context) {
      const hasScript = script !== undefined;
      const hasCommand = command !== undefined || args !== undefined;
      const validScript = hasScript && !hasCommand && typeof script === 'string' && script.length > 0;
      const validCommand = !hasScript && typeof command === 'string' && command.length > 0 &&
        Array.isArray(args) && args.every(arg => typeof arg === 'string');
      if ((!validScript && !validCommand) ||
          (cwd !== undefined && (!unrestricted || typeof cwd !== 'string' || !cwd)) ||
          (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 100 || timeoutMs > maxTimeout))) throw new TypeError('Invalid command arguments');
      if (closed) throw new Error('WORKSPACE_CLOSED');
      context?.signal?.throwIfAborted();
      const execCommand = validScript ? shell : command;
      const execArgs = validScript ? scriptArguments(script) : args;
      if (!await authorize({ operation: 'execute', sessionId, command: execCommand, args: execArgs, ...(validScript ? { script } : {}), context })) {
        throw new Error('WORKSPACE_PERMISSION_DENIED');
      }
      context?.signal?.throwIfAborted();
      // DSH's confined runner accepts only sandboxed modes.
      const argv = [execCommand, ...execArgs];
      const wrapped = unrestricted
        ? { argv, enforcement: 'none' }
        : ctx.sandbox.confine(argv, policy);
      const execute = (signal, onOutputBytes) => executeCommand(wrapped, cwd === undefined ? workspace : resolve(workspace, cwd), processEnv, timeoutMs, signal, onOutputBytes);
      return jobs
        ? jobs.run(execCommand, waitMs, context?.signal, execute)
        : truncateCommandResultJson(await execute(context?.signal));
    },
    async workspace_job(args, context) {
      if (!await authorize({ operation: 'execute', sessionId, context })) throw new Error('WORKSPACE_PERMISSION_DENIED');
      return JSON.stringify(jobs.operate(args));
    },
  };
  const specs = getWorkspaceSpecs({ unrestricted, shell: basename(shell), defaultWaitMs, maxWaitMs,
    enableProcess, enableJobs: Boolean(jobs) });
  const tools = specs.map(spec => ({ ...spec, handler: handlers[spec.name] }));
  if (enableDownload) tools.push(createDownloadTool({
    sandbox: ctx.sandbox, policy: { ...policy, mode: 'workspace-write' }, workspace, sessionId,
    authorize, targetFor: (path, operation, context) => targetFor(path, operation, context, true),
    options: downloadOptions,
  }));
  for (const tool of tools) {
    const handler = tool.handler;
    tool.handler = async (args, context = {}) => {
      if (closed) throw new Error('WORKSPACE_CLOSED');
      const controller = new AbortController();
      const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
      const operation = Promise.resolve().then(() => handler(args, { ...context, signal }));
      active.set(operation, controller);
      try { return await operation; } finally { active.delete(operation); }
    };
  }
  return {
    tools,
    jobs,
    dispose,
    capabilities: {
      backend: 'dsh-fs-sandbox@0.1.5-rc.2',
      shell: enableProcess ? basename(shell) : null,
      workspaceWrite: true,
      filesystemContainment: unrestricted ? 'OS account permissions' : 'canonical-path-check; concurrent replacement requires additional protection',
      subprocess: !enableProcess ? 'unavailable' : unrestricted ? 'OS account permissions' : 'DSH OS sandbox; enforcement reported per execution',
      download: enableDownload ? 'authorized HTTP(S), redirects checked, DSH OS sandbox publication' : 'unavailable',
      tempPolicy: unrestricted ? 'OS account permissions' : 'file tools reject paths outside workspace; subprocess uses DSH session temp; Windows may retain a workspace ACL grant',
    },
  };
}

async function executeCommand(wrapped, cwd, processEnv, timeoutMs, signal, onOutputBytes) {
  signal?.throwIfAborted();
  const env = processEnv ?? process.env;
  const scoped = process.platform === 'linux' && env.TINA_WORKSPACE_ISOLATE_SCOPE === '1'
    ? buildIsolatedCommand(wrapped.argv, { env, enforcement: wrapped.enforcement, ...await (systemdRun ??= findSystemdRun()) })
    : wrapped;
  const startedAt = performance.now();
  let result = await spawnCommand(scoped, cwd, processEnv, timeoutMs, signal, onOutputBytes);
  let scopeResult;
  let enforcement = wrapped.enforcement;
  if (scoped.unitName) {
    const unit = `${scoped.unitName}.scope`;
    if (result.code !== 0 || result.reason) {
      // Failed units stay loaded without --collect, so Result can be read before cleanup.
      scopeResult = await systemdCommand('systemctl', ['--user', 'show', unit, '-p', 'Result', '--value'], processEnv);
      void systemdCommand('systemctl', ['--user', 'reset-failed', unit], processEnv);
    }
    if (result.scopeStarted || scopeResult) enforcement = scoped.enforcement;
    // A regular failure after the startup acknowledgement belongs to the command itself.
    if (!result.scopeStarted && !result.reason && !result.signal && result.code !== 137 && scopeResult !== 'oom-kill') {
      const remaining = timeoutMs === undefined ? undefined : Math.ceil(timeoutMs - (performance.now() - startedAt));
      if (signal?.aborted) result.reason = 'aborted';
      else if (remaining !== undefined && remaining <= 0) result.reason = 'timeout';
      else {
        result = await spawnCommand(wrapped, cwd, processEnv, remaining, signal, onOutputBytes);
        enforcement = wrapped.enforcement;
        scopeResult = undefined;
      }
    }
  }
  const { code, signal: exitSignal, reason, output, truncated } = result;
  const { diagnostic, ...oom } = classifyExitDiagnostic({ code, signal: exitSignal, reason, scopeResult, output });
  return JSON.stringify({ code, signal: exitSignal, reason, enforcement, output, truncated, ...oom,
    ...(diagnostic ? { diagnostic } : {}) });
}

async function spawnCommand(wrapped, cwd, processEnv, timeoutMs, signal, onOutputBytes) {
  signal?.throwIfAborted();
  const unit = wrapped.unitName && `${wrapped.unitName}.scope`;
  const child = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
    cwd, stdio: unit ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    ...(processEnv ? { env: processEnv } : {}),
    detached: process.platform !== 'win32', windowsHide: true,
  });
  const chunks = [];
  let length = 0;
  let truncated = false;
  let scopeStarted = false;
  // stdout/stderr can arrive before the FD 3 startup acknowledgement. Count
  // those bytes only for a successful launch, never for a discarded wrapper.
  let unconfirmedBytes = 0;
  child.stdio[3]?.once('data', () => {
    scopeStarted = true;
    if (unconfirmedBytes) onOutputBytes?.(unconfirmedBytes);
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    if (unit && !scopeStarted) unconfirmedBytes += chunk.length;
    else onOutputBytes?.(chunk.length);
    const allowed = Math.max(0, 65536 - length);
    if (allowed) {
      const part = chunk.subarray(0, allowed);
      chunks.push(part);
      length += part.length;
    }
    if (chunk.length > allowed) truncated = true;
  });
  let reason = null;
  let termination;
  const stop = why => {
    if (reason) return;
    reason = why;
    const scopeStop = unit && systemdCommand('systemctl', ['--user', 'stop', unit, '--no-block'], processEnv);
    if (!child.pid) return;
    if (process.platform === 'win32') {
      termination = new Promise((resolve) => {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => { child.kill(); resolve(false); });
        killer.once('close', code => resolve(code === 0));
      });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); termination = Promise.resolve(true); }
      catch {
        child.kill('SIGKILL');
        termination = scopeStop ? scopeStop.then(result => result !== null) : Promise.resolve(false);
      }
    }
  };
  const onAbort = () => stop('aborted');
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), timeoutMs);
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      child.once('error', error => {
        if (!unit || child.pid || !['ENOENT', 'EACCES'].includes(error.code)) reject(error);
      });
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (termination && !await termination) throw new Error('WORKSPACE_TERMINATION_UNVERIFIED');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  return { ...result, reason, scopeStarted, output: Buffer.concat(chunks).toString('utf8'), truncated };
}
