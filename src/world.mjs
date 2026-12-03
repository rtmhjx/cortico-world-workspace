import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getWorkspaceSpecs, downloadSpec } from './tool-specs.mjs';
import { resolveWorkspaceShell } from './runtime/shell.mjs';

const ID = 'workspace';
const skillPath = fileURLToPath(new URL('../skills/workspace/SKILL.md', import.meta.url));
const allPermissions = ['read', 'write', 'execute', 'network'];
const operations = {
  workspace_read: 'read', workspace_search: 'read', workspace_create: 'write',
  workspace_edit: 'write', workspace_run: 'execute', workspace_job: 'execute',
  workspace_download: 'network',
};

function defaults() {
  return {
    enabled: false, mode: 'danger-full-access', root: '', jobsDir: '', maxWaitMs: 600000,
    permissions: [...allPermissions], search: false,
    download: { enabled: false, allowedOrigins: [], allowedAddresses: [] },
  };
}

function settings(ctx) {
  const cfg = { ...defaults(), ...ctx.cfg };
  if (!['danger-full-access', 'workspace-write'].includes(cfg.mode)) throw new Error('Unsupported workspace mode');
  if (!Number.isSafeInteger(cfg.maxWaitMs) || cfg.maxWaitMs < 0 || cfg.maxWaitMs > 3600000) {
    throw new Error('maxWaitMs must be an integer from 0 to 3600000');
  }
  for (const key of ['root', 'jobsDir']) {
    if (typeof cfg[key] !== 'string' || (cfg[key] && !isAbsolute(cfg[key]))) {
      throw new Error(`${key} must be empty or an absolute path on the World host`);
    }
  }
  if (typeof cfg.search !== 'boolean') throw new Error('search must be a boolean');
  const unrestricted = cfg.mode === 'danger-full-access';
  if (!unrestricted && (!Array.isArray(cfg.permissions) || cfg.permissions.some(p => !allPermissions.includes(p)))) {
    throw new Error('Invalid workspace permissions');
  }
  const permissions = new Set(unrestricted ? allPermissions : cfg.permissions);
  if (cfg.download?.enabled && (!permissions.has('write') || !permissions.has('network') ||
    !Array.isArray(cfg.download.allowedOrigins) || !cfg.download.allowedOrigins.length ||
    !Array.isArray(cfg.download.allowedAddresses) || !cfg.download.allowedAddresses.length)) {
    throw new Error('workspace_download requires write and network access, allowedOrigins and allowedAddresses');
  }
  return {
    ...cfg, unrestricted, permissions,
    root: cfg.root || ctx.botDir, jobsDir: cfg.jobsDir || join(ctx.dataDir, 'workspace-jobs'),
  };
}

function declaredTools(cfg) {
  const specs = getWorkspaceSpecs({
    unrestricted: cfg.unrestricted, shell: basename(resolveWorkspaceShell()), maxWaitMs: cfg.maxWaitMs,
    enableProcess: cfg.permissions.has('execute'),
  }).filter(spec => cfg.permissions.has(operations[spec.name]) && (spec.name !== 'workspace_search' || cfg.search));
  if (cfg.unrestricted) {
    const read = specs.find(spec => spec.name === 'workspace_read');
    read.description += ` For the optional coding workflow, read ${skillPath}.`;
  }
  if (cfg.download?.enabled) specs.push(downloadSpec(cfg.download));
  return specs;
}

async function deliverCompletion(host, job, { retry = false } = {}) {
  const senderKey = `workspace.job:${job.id}`;
  // The host may have accepted the event immediately before our receipt write failed.
  if (retry) {
    const records = await host.store.range({ source: ID, senderKey, limit: 1 });
    if (records.some(record => record.type === 'workspace.job')) return;
  }
  const event = await host.pushEvent({
    // External World events participate in Cortico's persisted wake replay.
    // Keep process output inside the job record, outside this event's text.
    source: ID, type: 'workspace.job', senderKey, origin: 'external',
    ts: new Date(job.endedAt ?? Date.now()).toISOString(),
    text: `Workspace job ${job.id} ${job.state}. Read its result with workspace_job.`,
    meta: { jobId: job.id, state: job.state },
  }, { trigger: 'flush' });
  // Visibility is a host decision. archive-only is also a durable host receipt.
  if (!Number.isSafeInteger(event?.cursor)) throw new Error('Workspace job event has no host receipt');
}

function create(ctx) {
  const cfg = settings(ctx);
  const specs = declaredTools(cfg);
  let owner;
  let active;
  let lifecycle = Promise.resolve();

  // Keep teardown and startup ordered even if activation is superseded mid-import.
  function enqueue(work) {
    const result = lifecycle.then(work);
    lifecycle = result.catch(() => {});
    return result;
  }
  async function disposeActive() {
    const previous = active;
    active = undefined;
    if (previous) await previous.runtime.dispose();
  }

  return {
    id: ID,
    envPromptVars() { return null; },
    tools() {
      const snapshot = active;
      return specs.map(spec => ({
        ...spec,
        async handler(args, context) {
          // The host may capture tool definitions before start(). Handles captured
          // during a running generation must never execute on a later one.
          const current = snapshot ?? active;
          if (!current || current.owner !== owner) throw new Error('WORKSPACE_UNAVAILABLE');
          return current.handlers.get(spec.name)(args, context);
        },
      }));
    },
    start(host) {
      if (owner && owner.host === host) return owner.ready;
      const lease = { host };
      owner = lease;
      lease.ready = enqueue(async () => {
        try {
          await disposeActive();
          if (owner !== lease) return;
          const { openDshWorkspace } = await import('./runtime/index.mjs');
          if (owner !== lease) return;
          const runtime = await openDshWorkspace({
            root: cfg.root, jobsDir: cfg.jobsDir, maxWaitMs: cfg.maxWaitMs, mode: cfg.mode, sessionId: 'main',
            enableProcess: cfg.permissions.has('execute'),
            enableDownload: cfg.download?.enabled === true, downloadOptions: cfg.download,
            authorize: ({ operation }) => owner === lease && cfg.permissions.has(operation),
            onJobComplete(job, attempt) {
              if (owner !== lease) return false;
              return deliverCompletion(host, job, attempt);
            },
            onJobError(error) { host.log?.warn('workspace.job', { error: String(error) }); },
          });
          if (owner !== lease) {
            await runtime.dispose();
            return;
          }
          const handlers = new Map(runtime.tools.map(tool => [tool.name, tool.handler]));
          const missing = specs.find(spec => !handlers.has(spec.name));
          if (missing) {
            await runtime.dispose();
            throw new Error(`Workspace runtime did not provide ${missing.name}`);
          }
          active = { runtime, handlers, owner: lease };
        } catch (error) {
          if (owner === lease) owner = undefined;
          throw error;
        }
      });
      return lease.ready;
    },
    stop() {
      owner = undefined;
      return enqueue(disposeActive);
    },
  };
}

export default {
  id: ID, label: 'Workspace', defaults, create,
  preflight(ctx) { settings(ctx); },
  describe: {
    tools: [...getWorkspaceSpecs(), downloadSpec()].map(({ name, description, parameters, tags }) =>
      ({ name, description, parameters, tags })),
    events: [{
      type: 'workspace.job', trigger: 'flush',
      description: { zh: '后台命令已结束，按作业 ID 读取结果。', en: 'A background command ended. Read its result by job ID.' },
    }],
  },
};
