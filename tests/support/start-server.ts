import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const serverStartBudget = 60_000;

export interface StartedServer {
  output: () => string;
  directory: string;
  stop: () => Promise<void>;
}

/** Starts the server process and waits for its listening and token notice lines, reporting stderr if it never appears. */
export async function startServer(env: Record<string, string> = {}, budget = serverStartBudget): Promise<StartedServer> {
  const directory = mkdtempSync(join(tmpdir(), 'repo-master-start-'));
  const child = spawn(process.execPath, ['src/server/main.ts'], {
    env: {
      ...process.env,
      PORT: '0',
      REPO_MASTER_DATA: join(directory, 'data.db'),
      REPO_MASTER_GIT_ROOT: join(directory, 'git'),
      REPO_MASTER_WORKERS: '0',
      ...env,
    },
  });
  let stdout = '';
  let stderr = '';
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((resolve) => child.once('close', resolve));
      child.kill();
      await closed;
    }
    rmSync(directory, { recursive: true, force: true });
  };
  const listening = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start within ${budget} ms\nstderr: ${stderr}\nstdout: ${stdout}`)), budget);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited with ${code} before listening\nstderr: ${stderr}\nstdout: ${stdout}`));
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('listening at') && /token configured[^\n]*\n/.test(stdout)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => (stderr += chunk));
  });
  try {
    await listening;
  } catch (error) {
    await stop();
    throw error;
  }
  return { output: () => stdout + stderr, directory, stop };
}
