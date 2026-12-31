import { spawn, type ChildProcess } from 'node:child_process';

export interface KillChildProcessTreeOptions {
  graceMs?: number;
}

function unrefTimerIfPossible(timer: ReturnType<typeof setTimeout>): void {
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    unrefTimerIfPossible(timer);
    child.once('exit', onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      finish(true);
    }
  });
}

export async function killChildProcessTree(
  child: ChildProcess,
  options?: KillChildProcessTreeOptions,
): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const graceMs = options?.graceMs ?? 0;

  if (process.platform === 'win32') {
    // ACP servers and CLI wrappers often exit on their own once stdin closes;
    // give them a brief chance before brute-force killing the whole tree.
    if (graceMs > 0) {
      const exited = await waitForExit(child, graceMs);
      if (exited) return;
    }
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('close', () => resolve());
      killer.on('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      });
    });
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  if (graceMs <= 0) {
    return;
  }
  const exited = await waitForExit(child, graceMs);
  if (exited) {
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}
