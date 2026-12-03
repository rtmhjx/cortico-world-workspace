import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { constants as bufferConstants } from 'node:buffer';
import { lookup as systemLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { downloadSpec } from '../tool-specs.mjs';

// Runs inside the selected DSH OS sandbox. Keep the staging hardlink until the
// parent knows whether it should commit or remove a cancelled publication.
const writerCode = `
const fs = require('node:fs');
const [temp, target] = process.argv.slice(1);
const file = fs.openSync(temp, 'wx', 0o600);
try {
  for (;;) {
    const buffer = Buffer.allocUnsafe(65536);
    const length = fs.readSync(0, buffer, 0, buffer.length, null);
    if (!length) break;
    let offset = 0;
    while (offset < length) offset += fs.writeSync(file, buffer, offset, length - offset);
  }
  fs.fsyncSync(file);
} finally { fs.closeSync(file); }
fs.linkSync(temp, target);
`;
const cleanupCode = `
const fs = require('node:fs');
const [temp, target, rollback] = process.argv.slice(1);
if (rollback === '1') {
  try {
    const a = fs.statSync(temp);
    const b = fs.statSync(target);
    if (a.dev === b.dev && a.ino === b.ino) fs.unlinkSync(target);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
`;

function runSandbox(sandbox, policy, workspace, args, { input, signal } = {}) {
  const wrapped = sandbox.confine([process.execPath, '-e', ...args], policy);
  const child = spawn(wrapped.argv[0], wrapped.argv.slice(1), {
    cwd: workspace, stdio: ['pipe', 'ignore', 'pipe'],
    detached: process.platform !== 'win32', windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
  child.stdin.on('error', () => {});
  let stopping;
  const abort = () => {
    if (!child.pid || stopping) return;
    if (process.platform === 'win32') {
      stopping = new Promise(resolve => {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => { child.kill(); resolve(false); });
        killer.once('close', code => resolve(code === 0));
      });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); stopping = Promise.resolve(true); }
      catch { child.kill('SIGKILL'); stopping = Promise.resolve(false); }
    }
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', async code => {
      signal?.removeEventListener('abort', abort);
      if (stopping && !await stopping) return reject(new Error('WORKSPACE_TERMINATION_UNVERIFIED'));
      if (signal?.aborted) return reject(signal.reason);
      if (code !== 0) return reject(new Error('WORKSPACE_DOWNLOAD_WRITER_FAILED: ' + stderr));
      resolve({ enforcement: wrapped.enforcement });
    });
  });
}

export function downloadLimits(options = {}) {
  const { maxBytes = 8 * 1024 * 1024, timeoutMs = 30000, maxRedirects = 3,
    allowedOrigins = [], allowedAddresses = [], resolveAddress = systemLookup, trustedCa } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > bufferConstants.MAX_LENGTH ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
      !Number.isSafeInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 10 ||
      !Array.isArray(allowedOrigins) || !Array.isArray(allowedAddresses) ||
      typeof resolveAddress !== 'function' || (trustedCa !== undefined && typeof trustedCa !== 'string')) {
    throw new TypeError('Invalid trusted download size or timeout limit');
  }
  const origins = allowedOrigins.map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw new TypeError('Invalid trusted download origin');
    return url.origin;
  });
  const addresses = allowedAddresses.map(normalizeAddress);
  return { maxBytes, timeoutMs, maxRedirects, origins, addresses, resolveAddress, trustedCa };
}

function normalizeAddress(value) {
  if (typeof value !== 'string') throw new TypeError('Invalid trusted IP address');
  let address = value.toLowerCase();
  if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) address = address.slice(7);
  const family = isIP(address);
  if (!family) throw new TypeError('Invalid trusted IP address');
  return family === 6 ? new URL('http://[' + address + ']/').hostname.slice(1, -1) : address;
}

function checkedUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid download URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Download requires an HTTP(S) URL without embedded credentials');
  }
  return url;
}

async function requestPinned(url, address, family, signal, trustedCa) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      agent: false,
      signal,
      ...(url.protocol === 'https:' && trustedCa !== undefined ? { ca: trustedCa } : {}),
      lookup(_host, options, callback) {
        if (options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
    });
    request.once('socket', socket => {
      socket.once('connect', () => {
        try {
          if (normalizeAddress(socket.remoteAddress) !== normalizeAddress(address)) {
            request.destroy(new Error('WORKSPACE_DOWNLOAD_ADDRESS_MISMATCH'));
          }
        } catch (error) { request.destroy(error); }
      });
    });
    request.once('error', reject);
    request.once('response', resolve);
    request.end();
  });
}

export function createDownloadTool({ sandbox, policy, workspace, sessionId, authorize, targetFor, options }) {
  const { maxBytes, timeoutMs, maxRedirects, origins, addresses, resolveAddress, trustedCa } = downloadLimits(options);
  return {
    ...downloadSpec({ maxBytes, timeoutMs, maxRedirects }),
    async handler({ url, path }, context) {
      let parsed = checkedUrl(url);
      const target = await targetFor(path, 'write', context);
      context?.signal?.throwIfAborted();
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = context?.signal ? AbortSignal.any([context.signal, timeoutSignal]) : timeoutSignal;
      let response;
      const hops = [];
      for (let redirects = 0; ; redirects++) {
        signal.throwIfAborted();
        if (!origins.includes(parsed.origin) || !addresses.length) throw new Error('WORKSPACE_DOWNLOAD_ORIGIN_DENIED');
        if (!await authorize({ operation: 'network', phase: 'resolve', sessionId, url: parsed.href, target, context })) {
          throw new Error('WORKSPACE_PERMISSION_DENIED');
        }
        const hostname = parsed.hostname.startsWith('[') ? parsed.hostname.slice(1, -1) : parsed.hostname;
        const literalFamily = isIP(hostname);
        const answers = literalFamily
          ? [{ address: hostname, family: literalFamily }]
          : await resolveAddress(hostname, { all: true, verbatim: true });
        signal.throwIfAborted();
        if (!Array.isArray(answers)) throw new Error('WORKSPACE_DOWNLOAD_DNS_FAILED');
        let selected;
        for (const answer of answers) {
          const address = normalizeAddress(answer.address);
          const family = isIP(address);
          if (!addresses.includes(address)) continue;
          if (await authorize({ operation: 'network', phase: 'connect', sessionId,
            url: parsed.href, address, target, context })) {
            selected = { address, family };
            break;
          }
        }
        if (!selected) throw new Error('WORKSPACE_DOWNLOAD_ADDRESS_DENIED');
        signal.throwIfAborted();
        response = await requestPinned(parsed, selected.address, selected.family, signal, trustedCa);
        hops.push({ origin: parsed.origin, address: selected.address, status: response.statusCode });
        if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
          const location = response.headers.location;
          response.on('error', () => {});
          response.destroy();
          if (!location || redirects >= maxRedirects) throw new Error('WORKSPACE_DOWNLOAD_REDIRECT_DENIED');
          parsed = checkedUrl(new URL(location, parsed));
          continue;
        }
        if (response.statusCode < 200 || response.statusCode >= 300 || response.statusCode === 206) {
          response.on('error', () => {});
          response.destroy();
          throw new Error('WORKSPACE_DOWNLOAD_HTTP_' + response.statusCode);
        }
        break;
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        response.destroy();
        throw new Error('WORKSPACE_DOWNLOAD_TOO_LARGE');
      }
      const chunks = [];
      let length = 0;
      for await (const chunk of response) {
        length += chunk.length;
        if (length > maxBytes) { response.destroy(); throw new Error('WORKSPACE_DOWNLOAD_TOO_LARGE'); }
        chunks.push(chunk);
      }
      signal.throwIfAborted();
      const bytes = Buffer.concat(chunks, length);
      const checked = await targetFor(path, 'write', context);
      if (checked.targetKey !== target.targetKey) throw new Error('WORKSPACE_REVISION_CONFLICT');
      const temp = join(dirname(target.targetKey), '.tina-download-' + randomUUID());
      let written = false;
      let outcome;
      try {
        outcome = await runSandbox(sandbox, policy, workspace, [writerCode, temp, target.targetKey], { input: bytes, signal });
        signal.throwIfAborted();
        written = true;
      } finally {
        await runSandbox(sandbox, policy, workspace, [cleanupCode, temp, target.targetKey, written ? '0' : '1'],
          { signal: AbortSignal.timeout(30000) });
      }
      return JSON.stringify({ bytes: length, sha256: createHash('sha256').update(bytes).digest('hex'),
        limits: { maxBytes, timeoutMs }, hops, enforcement: outcome.enforcement });
    },
  };
}
