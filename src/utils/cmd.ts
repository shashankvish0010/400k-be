// No ESM libs. Works in CommonJS and ts-node-dev.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export type ExecOpts = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  input?: Buffer | string;
};

export async function run(cmd: string, args: string[] = [], opts: ExecOpts = {}) {
  // Larger buffer for chatty CLIs; adjust if you like
  const defaults: ExecOpts = { maxBuffer: 64 * 1024 * 1024 };
  return execFileP(cmd, args, { ...defaults, ...opts });
}
