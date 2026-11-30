import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

type GateStep = {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
};

const steps: readonly GateStep[] = [
  {
    label: 'production readiness',
    command: process.execPath,
    args: [fileURLToPath(new URL('./production-check.js', import.meta.url))],
  },
  {
    label: 'database migration status',
    command: process.execPath,
    args: [fileURLToPath(new URL('../api/src/database/migration/status.js', import.meta.url))],
  },
  {
    label: 'secret rotation attestation',
    command: process.execPath,
    args: [fileURLToPath(new URL('./secret-rotation-ledger-check.js', import.meta.url))],
  },
];

async function runStep(step: GateStep): Promise<void> {
  console.log(`\n==> ${step.label}`);

  await new Promise<void>((resolve, reject) => {
    const invocation = childProcessInvocation(step);
    const child = spawn(invocation.command, invocation.args, {
      env: childProcessEnv(process.env),
      stdio: 'inherit',
    });

    child.once('error', (error) => {
      reject(new Error(`${step.label} could not start: ${error.message}`));
    });

    child.once('exit', (code, signal) => {
      if (signal) {
        reject(new Error(`${step.label} interrupted by ${signal}`));
        return;
      }

      if (code !== 0) {
        reject(new Error(`${step.label} failed with exit code ${code ?? 'unknown'}`));
        return;
      }

      resolve();
    });
  });
}

function childProcessInvocation(step: GateStep): { command: string; args: string[] } {
  return {
    command: step.command,
    args: [...step.args],
  };
}

function childProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => key.length > 0 && !key.startsWith('=') && value !== undefined),
  ) as NodeJS.ProcessEnv;
}

export async function runGoLiveValidate(): Promise<void> {
  console.log('DZ23 backend go-live validation gate');
  console.log('- This command prints sanitized operational evidence only.');
  console.log('- It intentionally fails until provider-side secret rotation is attested.');

  for (const step of steps) {
    await runStep(step);
  }

  console.log('\nGo-live validation gate passed.');
}

const invokedPath = process.argv[1];

if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  runGoLiveValidate().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown go-live validation error';
    console.error(message);
    process.exitCode = 1;
  });
}
