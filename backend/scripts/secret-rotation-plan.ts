import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import {
  createOperationalSecretRuntimeInventory,
  createSecretRuntimeInventory,
  type SecretRuntimeInventoryResult,
} from './secret-runtime-inventory.js';
import { type SecretRotationScope } from './secret-rotation-check.js';

type RotationPlanScopeMetadata = {
  rotateIn: string;
  restart: string;
  validation: string;
};

export type SecretRotationPlanResult = {
  checkedAt: string;
  rotationGateOk: boolean;
  attestation: SecretRuntimeInventoryResult['attestation'];
  summary: {
    requiredScopes: number;
    missingAttestationScopes: number;
    requiredMissingEnvKeys: number;
  };
  scopes: Array<{
    scope: SecretRotationScope;
    description: string;
    rotateIn: string;
    restart: string;
    validation: string;
    status: 'attested' | 'pending-attestation';
    env: Array<{
      key: string;
      present: boolean;
      requiredForActiveRuntime: boolean;
    }>;
  }>;
  nextSteps: string[];
};

const rotationMetadata: Record<SecretRotationScope, RotationPlanScopeMetadata> = {
  core: {
    rotateIn: 'Coolify, Postgres dedicado, Redis dedicado, MinIO e configuracao interna da API',
    restart: 'API e clientes internos que usam o token interno',
    validation: 'production:check, db:migration:status, login, refresh, logout e /api/ready',
  },
  stripe: {
    rotateIn: 'Stripe Dashboard e endpoint de webhook Stripe',
    restart: 'API',
    validation: 'GET /api/billing/plans, checkout autenticado, webhook assinado aceito e assinatura invalida rejeitada',
  },
  'meta-whatsapp': {
    rotateIn: 'Meta Developers, WhatsApp Manager e token de system user',
    restart: 'API',
    validation: 'handshake Meta, POST assinado aceito, token invalido 403 e assinatura invalida 401',
  },
  evolution: {
    rotateIn: 'Evolution API admin e configuracao de webhook da instancia',
    restart: 'API e Evolution quando aplicavel',
    validation: 'status/test-message via backend e webhook Evolution com segredo correto',
  },
  'ai-providers': {
    rotateIn: 'Painel do DeepSeek e do Ollama Cloud',
    restart: 'API',
    validation: 'production:check e smoke Sofia texto',
  },
  oauth: {
    rotateIn: 'Google Cloud Console',
    restart: 'API',
    validation: 'validacao OAuth/callback controlada sem imprimir segredo',
  },
  email: {
    rotateIn: 'Resend ou provedor SMTP ativo',
    restart: 'API',
    validation: 'first-access email, reset request generico e sender domain verificado',
  },
  qdrant: {
    rotateIn: 'Qdrant dashboard quando auth estiver habilitado',
    restart: 'API',
    validation: '/api/ready aiMemory connected e smoke Sofia memory/RAG',
  },
  observability: {
    rotateIn: 'Grafana Cloud, Sentry e PostHog',
    restart: 'API e frontend conforme variavel consumida',
    validation: 'eventos/logs chegam aos destinos e nenhum secret aparece no bundle',
  },
  'web-push': {
    rotateIn: 'Geracao VAPID e Coolify runtime',
    restart: 'API e frontend quando push estiver habilitado',
    validation: 'push subscription smoke ou modulo push desabilitado',
  },
};

export function createSecretRotationPlan(
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
): SecretRotationPlanResult {
  return createSecretRotationPlanFromInventory(createSecretRuntimeInventory(env, now));
}

export function createSecretRotationPlanFromInventory(
  inventory: SecretRuntimeInventoryResult,
): SecretRotationPlanResult {
  const missingAttestations = new Set(inventory.attestation.missingScopes);
  const scopes = inventory.scopes
    .filter((scope) => scope.required)
    .map((scope) => {
      const metadata = rotationMetadata[scope.scope];

      return {
        scope: scope.scope,
        description: scope.description,
        rotateIn: metadata.rotateIn,
        restart: metadata.restart,
        validation: metadata.validation,
        status: missingAttestations.has(scope.scope) ? 'pending-attestation' as const : 'attested' as const,
        env: scope.env,
      };
    });

  return {
    checkedAt: inventory.checkedAt,
    rotationGateOk: inventory.rotationGateOk,
    attestation: inventory.attestation,
    summary: {
      requiredScopes: inventory.totals.requiredScopes,
      missingAttestationScopes: inventory.attestation.missingScopes.length,
      requiredMissingEnvKeys: inventory.totals.requiredMissingEnvKeys,
    },
    scopes,
    nextSteps: [
      'Rotate each listed scope in the provider dashboard or self-hosted service first.',
      'Update only the Coolify/runtime secret store after each provider-side rotation.',
      'Restart or redeploy only the services listed for the changed scope.',
      'Run the listed validation without printing secret values.',
      'Revoke old provider values before setting SECRET_ROTATION_ATTESTED_AT and SECRET_ROTATION_ATTESTED_SCOPES.',
    ],
  };
}

export async function createOperationalSecretRotationPlan(
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
  loadInventory: (
    env: NodeJS.ProcessEnv,
    now: Date,
  ) => Promise<SecretRuntimeInventoryResult> = createOperationalSecretRuntimeInventory,
): Promise<SecretRotationPlanResult> {
  return createSecretRotationPlanFromInventory(await loadInventory(env, now));
}

export function formatSecretRotationPlan(result: SecretRotationPlanResult): string {
  return JSON.stringify(result, null, 2);
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  createOperationalSecretRotationPlan().then((result) => {
    console.log(formatSecretRotationPlan(result));
  }).catch((error: unknown) => {
    console.error(JSON.stringify({
      rotationGateOk: false,
      code: error instanceof Error ? error.message : 'SECRET_ROTATION_PLAN_FAILED',
    }));
    process.exitCode = 1;
  });
}
