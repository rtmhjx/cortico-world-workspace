import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export function resolveWorkspaceShell(env = process.env) {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH');
  const directories = (env[pathKey] ?? '').split(delimiter).filter(isAbsolute);
  for (const directory of directories) {
    const executable = join(directory, 'pwsh.exe');
    if (existsSync(executable)) return executable;
  }
  return join(env.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function scriptArguments(script) {
  if (process.platform !== 'win32') return ['-lc', script];
  // Windows PowerShell 5 defaults to the console code page and loses a native
  // program's exit code under -Command. Preserve Unicode and diagnostic codes.
  const source = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    script,
    'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }',
  ].join('\n');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')];
}
