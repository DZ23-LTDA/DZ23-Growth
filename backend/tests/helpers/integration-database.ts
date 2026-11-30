import { describe } from 'vitest';

/*
 * F0-C4b item 1: portão comum das suítes de integração com Postgres real.
 *
 * - Todas as variáveis presentes: a suíte roda.
 * - Falta alguma e CI=true: FALHA ao carregar o arquivo (o job de integração do CI nunca passa
 *   "verde" por ter pulado tudo). A mensagem cita só o NOME da variável, nunca o valor.
 * - Falta alguma fora do CI: pula, como antes (máquina sem banco).
 *
 * Uma entrada { name, value } exige o valor exato (ex.: OPERATIONAL_ONBOARDING_DATABASE_ISOLATED=true).
 */
export type IntegrationDatabaseRequirement = string | { readonly name: string; readonly value: string };

type Environment = Readonly<Record<string, string | undefined>>;

export function integrationDatabaseMode(
  requirements: readonly IntegrationDatabaseRequirement[],
  env: Environment = process.env,
): 'run' | 'skip' {
  const missing = requirements
    .filter((requirement) => (typeof requirement === 'string'
      ? !env[requirement]?.trim()
      : env[requirement.name]?.trim() !== requirement.value))
    .map((requirement) => (typeof requirement === 'string' ? requirement : `${requirement.name}=${requirement.value}`));
  if (missing.length === 0) return 'run';
  if (isContinuousIntegration(env)) {
    throw new Error(
      `DZ23_INTEGRATION_DATABASE_REQUIRED: CI=true sem ${missing.join(', ')}. `
      + 'No CI a suíte de integração falha em vez de pular; rode-a no job postgres-integration.',
    );
  }
  return 'skip';
}

export function describeWithIntegrationDatabase(
  requirements: readonly IntegrationDatabaseRequirement[],
  env: Environment = process.env,
): typeof describe | typeof describe.skip {
  return integrationDatabaseMode(requirements, env) === 'run' ? describe : describe.skip;
}

function isContinuousIntegration(env: Environment): boolean {
  const value = env.CI?.trim().toLowerCase();
  return value === 'true' || value === '1';
}
