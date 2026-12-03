import { jobTool } from './runtime/command-jobs.mjs';

function objectSchema(properties, required = []) {
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

export function downloadSpec({ maxRedirects = 3, maxBytes = 8 * 1024 * 1024, timeoutMs = 30000 } = {}) {
  return {
    name: 'workspace_download',
    description: `Download an allowlisted HTTP(S) URL into a new workspace file. Limit ${maxBytes} bytes, ${timeoutMs} ms and ${maxRedirects} redirects.`,
    tags: ['act', 'write'],
    interruptible: true,
    parameters: objectSchema({ url: { type: 'string' }, path: { type: 'string' } }, ['url', 'path']),
  };
}

/** Shared by the extension inspector, pre-start tool list and live handlers. */
export function getWorkspaceSpecs({
  unrestricted = true, shell = 'the host shell', maxWaitMs = 600000,
  defaultWaitMs = Math.min(60000, maxWaitMs), enableProcess = true, enableJobs = true,
} = {}) {
  const string = { type: 'string' };
  const scope = unrestricted ? 'at any path the OS account can access' : 'in the configured workspace';
  const specs = [
    {
      name: 'workspace_read', tags: ['read'],
      description: `Read a UTF-8 file ${scope}. Pass nextOffset and version to read the next page; nonzero offset requires version.`,
      parameters: objectSchema({
        path: string, offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 4, maximum: 262144 }, version: string,
      }, ['path']),
    },
    {
      name: 'workspace_create', tags: ['write'],
      description: `Create a new UTF-8 file ${scope}. Fails if the file already exists.`,
      parameters: objectSchema({ path: string, text: string }, ['path', 'text']),
    },
    {
      name: 'workspace_edit', tags: ['write'],
      description: `Edit a previously read file version ${scope}. Use oldString/newString for one change, or edits for multiple unique, non-overlapping replacements in one atomic write.`,
      parameters: {
        ...objectSchema({
          path: string, version: string, oldString: string, newString: string,
          edits: {
            type: 'array', minItems: 1,
            items: objectSchema({ oldString: { type: 'string', minLength: 1 }, newString: string }, ['oldString', 'newString']),
          },
        }, ['path', 'version']),
        oneOf: [
          { required: ['oldString', 'newString'], not: { required: ['edits'] } },
          { required: ['edits'], not: { anyOf: [{ required: ['oldString'] }, { required: ['newString'] }] } },
        ],
      },
    },
    {
      name: 'workspace_search', tags: ['read'],
      description: `Find a literal string in UTF-8 files in a directory ${scope}. Use nextCursor to continue.`,
      parameters: objectSchema({ query: string, path: string, cursor: string }),
    },
  ];
  if (!enableProcess) return specs;
  specs.push({
    name: 'workspace_run', tags: ['act'], interruptible: true,
    description: `Run a command ${unrestricted ? 'as the OS account' : 'in the workspace sandbox'}. Pass script (${shell}) or command + args array.` +
      (enableJobs ? ` Waits up to waitMs (default ${defaultWaitMs}); unfinished runs return a job ID and wake the session on completion—end the turn instead of polling.` : ''),
    parameters: objectSchema({
      script: string, command: string, args: { type: 'array', items: string },
      ...(unrestricted ? { cwd: string } : {}),
      ...(enableJobs ? { waitMs: { type: 'integer', minimum: 0, maximum: maxWaitMs } } : {}),
      timeoutMs: { type: 'integer', minimum: 100, maximum: unrestricted ? 2147483647 : 60000 },
    }),
  });
  if (enableJobs) specs.push({ ...jobTool, tags: ['act'] });
  return specs;
}
