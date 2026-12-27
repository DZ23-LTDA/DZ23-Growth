import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { envSchema } from '../api/src/config/env.js';

export const exampleFiles = [
  '.env.example',
  '.env.development.example',
  '.env.staging.example',
  '.env.production.example',
] as const;

const secretKeyPattern = /(SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY|TOKEN|API_KEY)$/u;
const allowedSecretValuePattern = /(placeholder|replace-with)/u;

export function parseEnvFile(contents: string): Record<string, string> {
  return contents
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .reduce<Record<string, string>>((accumulator, line) => {
      const separatorIndex = line.indexOf('=');

      if (separatorIndex === -1) {
        return accumulator;
      }

      const key = line.slice(0, separatorIndex).trim();
      const value = line.slice(separatorIndex + 1).trim();
      accumulator[key] = value;

      return accumulator;
    }, {});
}

export async function validateEnvExampleFile(file: string): Promise<string[]> {
  const fullPath = resolve(file);
  const parsed = parseEnvFile(await readFile(fullPath, 'utf8'));
  const requiredKeys = envSchema.keyof().options;
  const errors: string[] = [];

  for (const key of requiredKeys) {
    if (!(key in parsed)) {
      errors.push(`${file}: missing ${key}`);
    }
  }

  const parsedResult = envSchema.safeParse(parsed);
  if (!parsedResult.success) {
    for (const issue of parsedResult.error.issues) {
      errors.push(`${file}: invalid ${issue.path.join('.')}: ${issue.message}`);
    }
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (secretKeyPattern.test(key) && !allowedSecretValuePattern.test(value)) {
      errors.push(`${file}: ${key} must contain only placeholder values`);
    }
  }

  return errors;
}

export const composeExample = { compose: 'docker-compose.production.example.yml', env: '.env.production.example' } as const;

/** Toda `${VAR}` que o compose de produção de exemplo pede precisa constar no exemplo de ambiente de produção. */
export async function validateComposeExample(compose: string = composeExample.compose, env: string = composeExample.env): Promise<string[]> {
  const text = (await readFile(resolve(compose), 'utf8')).split(/\r?\n/u).filter((line) => !line.trim().startsWith('#')).join('\n');
  const declared = parseEnvFile(await readFile(resolve(env), 'utf8'));
  const wanted = new Set([...text.matchAll(/\$\{([A-Z0-9_]+)/gu)].map((match) => match[1]!));
  return [...wanted].filter((key) => !(key in declared)).map((key) => `${env}: missing ${key} (usada em ${compose})`);
}

export async function validateEnvExamples(files: readonly string[] = exampleFiles): Promise<string[]> {
  const results = await Promise.all(files.map(validateEnvExampleFile));
  return results.flat();
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  const errors = [...await validateEnvExamples(), ...await validateComposeExample()];

  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exit(1);
  }

  console.log(`Validated ${exampleFiles.length} environment example files.`);
}
