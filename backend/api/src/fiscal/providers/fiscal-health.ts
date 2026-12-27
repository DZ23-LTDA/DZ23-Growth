/**
 * F4-D5 (padrão F3-F1, adendo DEC-69): cartões de saúde fiscais na tela de integrações.
 *
 *   - "Emissor do DZ23" — sempre;
 *   - "Focus NFe (ponte)" (F4-FOCUS-PONTE) — `desligado` enquanto a Focus não estiver escolhida em nenhum estabelecimento
 *     ativo (padrão); escolhida (para todos os modelos ou só alguns), verificada como o emissor. Os textos dizem que a Focus
 *     pode servir de ponte para os modelos que ela emite.
 *
 * Estado honesto (`nao_configurado` / `ok` / `degradado` / `falha`), com o AMBIENTE (simulação, homologação, produção) e a
 * VALIDADE DO CERTIFICADO A1 (metadados da D6). A verificação é só o `healthCheck` do adaptador: nunca emite, nunca
 * consulta nota nem dado de cliente, nunca gera custo. Sem credencial, não toca na rede.
 *
 * Junção (`integrations/health/index.ts`): uma linha por cartão em `PROVIDER_HEALTH_FACTORIES`. O conjunto de provedores
 * vem de `bindFiscalProviderRuntime` (ligado na subida); sem ele, os cartões dizem "Pronto, aguardando credencial".
 */
import { boundFiscalProviderRuntime } from './runtime.js';

import type {
  ProviderHealthDeps,
  ProviderHealthEntry,
  ProviderHealthEntryFactory,
  ProviderHealthScope,
  ProviderMode,
} from '../../integrations/health/registry.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';
import type { FiscalEnvironment, FiscalProviderId, ProviderContext } from './fiscal-provider.port.js';
import type { FiscalProviderRuntime } from './runtime.js';
import { focusReserveEnabled } from './routing-sources.js';

const DAY_MS = 86_400_000;
/** A partir de quantos dias para vencer o cartão avisa (o primeiro alerta da D6). */
export const CERTIFICATE_WARNING_DAYS = 30;

export const FISCAL_ISSUER_HEALTH_ID = 'fiscal-open-notas-br';
export const FOCUS_RESERVE_HEALTH_ID = 'fiscal-focus-nfe-reserva';

const ENVIRONMENT_LABEL: Readonly<Record<FiscalEnvironment, string>> = Object.freeze({
  simulacao: 'simulação (sem valor fiscal)',
  homologacao: 'homologação (sem valor fiscal)',
  producao: 'produção',
});

type RuntimeOf = () => FiscalProviderRuntime | null;

function brDate(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split('-');
  return `${day}/${month}/${year}`;
}

async function connectionState(deps: ProviderHealthDeps, runtime: FiscalProviderRuntime, scope: ProviderHealthScope, providerId: FiscalProviderId): Promise<boolean> {
  // Só o estado (sem decifrar) quando o registro da F3 fornece as conexões; senão, pela credencial.
  if (deps.connections) return (await deps.connections.find(scope, providerId))?.status === 'connected';
  return (await runtime.connections.credential(scope, providerId)) !== null;
}

function notConfigured(now: Date, message: string): ProviderHealth {
  return { status: 'nao_configurado', checkedAt: now.toISOString(), latencyMs: null, message };
}

/**
 * F4-FIX-O3: o cartão lê o banco da empresa (conexão, estabelecimentos, perfil, certificado). Leitura que falha (banco fora,
 * app de teste sem Postgres) NUNCA derruba a rota de integrações: o modo cai no lado seguro (sem confirmar a conexão;
 * reserva desligada) e a verificação vira `degradado` com texto genérico, sem o erro técnico e sem chamar o provedor.
 */
const READ_FAILED_MESSAGE = 'Não foi possível ler a configuração fiscal desta empresa agora. Verifique de novo em alguns minutos.';

class FiscalHealthReadError extends Error {
  constructor() {
    super('FISCAL_HEALTH_READ_FAILED');
    this.name = 'FiscalHealthReadError';
  }
}

/** Leitura do banco no cartão: qualquer falha vira `FiscalHealthReadError` (sem a mensagem de origem). */
async function read<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch {
    throw new FiscalHealthReadError();
  }
}

/** Leitura protegida para o modo: falha devolve o valor seguro, nunca lança. */
async function orFallback<T>(resolve: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await resolve();
  } catch {
    return fallback;
  }
}

function readFailed(now: Date, label: string): ProviderHealth {
  return { status: 'degradado', checkedAt: now.toISOString(), latencyMs: null, message: `${label}: ${READ_FAILED_MESSAGE}` };
}

async function checkProvider(runtime: FiscalProviderRuntime, scope: ProviderHealthScope, providerId: FiscalProviderId, label: string): Promise<ProviderHealth> {
  const now = runtime.clock.now();
  const client = runtime.registry.get(providerId);
  if (!client) return notConfigured(now, `${label} desligado neste servidor.`);
  let credential: Awaited<ReturnType<FiscalProviderRuntime['connections']['credential']>>;
  let head: Awaited<ReturnType<FiscalProviderRuntime['establishments']['list']>>[number] | null;
  let environment: FiscalEnvironment;
  const simulator = runtime.registry.isSimulator(providerId);
  try {
    credential = await read(() => runtime.connections.credential(scope, providerId));
    if (!credential) return notConfigured(now, `${label}: pronto, aguardando a credencial da empresa.`);
    const establishments = (await read(() => runtime.establishments.list(scope))).filter((item) => item.active);
    head = establishments.find((item) => item.isHeadOffice) ?? establishments[0] ?? null;
    const current = head;
    environment = simulator
      ? 'simulacao'
      : (current ? (await read(() => runtime.profiles.current(scope, current.id)))?.emissionEnvironment : undefined) ?? 'homologacao';
  } catch (error) {
    if (error instanceof FiscalHealthReadError) return readFailed(now, label);
    throw error;
  }
  const context: ProviderContext = {
    tenantId: scope.tenantId, companyId: scope.companyId, ...(head ? { establishmentId: head.id } : {}),
    emitterCnpj: head?.cnpj ?? '', environment, credential,
  };
  // Só a verificação do adaptador: sem emissão, sem consulta de nota, sem custo.
  const health = await client.healthCheck(context);
  const parts = [health.message.trim(), `Ambiente: ${ENVIRONMENT_LABEL[environment]}.`];
  let status = health.status;
  let certificate: Awaited<ReturnType<NonNullable<FiscalProviderRuntime['certificates']>['soonest']>>;
  try {
    certificate = runtime.certificates ? await read(() => runtime.certificates!.soonest(scope)) : null;
  } catch {
    // O provedor respondeu, mas a validade do A1 não pôde ser lida: não esconde, não inventa.
    return { ...health, status: status === 'ok' ? 'degradado' : status, message: [...parts, `Validade do certificado A1: ${READ_FAILED_MESSAGE}`].filter(Boolean).join(' ') };
  }
  if (!certificate) {
    parts.push('Nenhum certificado A1 enviado.');
    if (!simulator && status === 'ok') status = 'degradado';
  } else {
    const days = Math.floor((Date.parse(certificate.notAfter) - now.getTime()) / DAY_MS);
    if (days < 0) {
      parts.push(`Certificado A1 vencido em ${brDate(certificate.notAfter)}.`);
      if (!simulator && status === 'ok') status = 'degradado';
    } else {
      parts.push(`Certificado A1 vence em ${brDate(certificate.notAfter)} (${days} ${days === 1 ? 'dia' : 'dias'}).`);
      if (!simulator && status === 'ok' && days <= CERTIFICATE_WARNING_DAYS) status = 'degradado';
    }
  }
  return { ...health, status, message: parts.filter(Boolean).join(' ') };
}

function nextActionFor(mode: ProviderMode, health: ProviderHealth | null, label: string): string | null {
  if (health?.status === 'degradado' && health.message.includes(READ_FAILED_MESSAGE)) {
    return 'Verifique de novo em alguns minutos; se continuar, avise o suporte do DZ23.';
  }
  if (mode === 'desligado') return `${label} desligado neste ambiente. Peça ao administrador para ligar o emissor quando for emitir notas.`;
  if (mode === 'sem_credencial') return label.startsWith('Focus') ? 'Pronto, aguardando credencial: conecte a Focus NFe em Integrações.'
    : 'O emissor desta empresa não está pronto agora. Veja a situação em Configurações fiscais, em Emissor e ambiente.';
  if (health?.status === 'falha') return 'Verifique de novo em alguns minutos; se continuar, revise a chave em Configurações fiscais ou fale com o emissor.';
  if (health && /certificado a1 (vencido|vence)|nenhum certificado/iu.test(health.message) && health.status === 'degradado') {
    return 'Envie o certificado A1 válido em Configurações fiscais.';
  }
  if (mode === 'simulador') return 'Simulador local, só para teste (sem valor fiscal): em produção o emissor real é ligado pelo administrador.';
  return null;
}

/** Cartão do emissor principal. `runtimeOf` só para teste; o padrão é o conjunto ligado na subida. */
export function createFiscalIssuerHealthEntry(runtimeOf: RuntimeOf = boundFiscalProviderRuntime): ProviderHealthEntryFactory {
  const label = 'Emissor do DZ23';
  return (deps) => ({
    id: FISCAL_ISSUER_HEALTH_ID,
    name: label,
    group: 'financeiro',
    async mode(scope) {
      const runtime = runtimeOf();
      if (!runtime || runtime.registry.mode('open_notas_br') === 'desligado') return 'desligado';
      // Sem confirmar a conexão (leitura falhou), não diz que está conectado.
      if (!(await orFallback(() => connectionState(deps, runtime, scope, 'open_notas_br'), false))) return 'sem_credencial';
      return runtime.registry.mode('open_notas_br') === 'simulador' ? 'simulador' : 'real';
    },
    async check(scope) {
      const runtime = runtimeOf();
      if (!runtime) return notConfigured(new Date(), `${label}: pronto, aguardando a ligação do emissor neste servidor.`);
      return checkProvider(runtime, scope, 'open_notas_br', label);
    },
    nextAction: (mode, health) => nextActionFor(mode, health, label),
  } satisfies ProviderHealthEntry);
}

/** Cartão da Focus (ponte): `desligado` enquanto não estiver escolhida (padrão da DEC-69). */
export function createFocusReserveHealthEntry(runtimeOf: RuntimeOf = boundFiscalProviderRuntime): ProviderHealthEntryFactory {
  const label = 'Focus NFe (ponte)';
  const reserveOn = async (runtime: FiscalProviderRuntime, scope: ProviderHealthScope) => focusReserveEnabled(scope, runtime.establishments, runtime.profiles);
  return (deps) => ({
    id: FOCUS_RESERVE_HEALTH_ID,
    name: label,
    group: 'financeiro',
    async mode(scope) {
      const runtime = runtimeOf();
      if (!runtime || runtime.registry.mode('focus_nfe') === 'desligado') return 'desligado';
      // Leitura que falha: ponte desligada (o padrão da DEC-69), nunca "ligada" por engano.
      return orFallback<ProviderMode>(async () => {
        if (!(await reserveOn(runtime, scope))) return 'desligado';
        if (!(await connectionState(deps, runtime, scope, 'focus_nfe'))) return 'sem_credencial';
        return runtime.registry.mode('focus_nfe') === 'simulador' ? 'simulador' : 'real';
      }, 'desligado');
    },
    async check(scope) {
      const runtime = runtimeOf();
      let on = false;
      if (runtime) {
        try {
          on = await read(() => reserveOn(runtime, scope));
        } catch {
          return readFailed(runtime.clock.now(), label);
        }
      }
      if (!runtime || !on) {
        return notConfigured(runtime?.clock.now() ?? new Date(), 'Ponte desligada (padrão): as notas saem pelo emissor do DZ23. A Focus NFe pode servir de ponte para os modelos que ela emite (NF-e, NFC-e, NFS-e, CT-e, MDF-e, DC-e, NFCom e NFGás), escolhidos um a um. Nada a verificar.');
      }
      return checkProvider(runtime, scope, 'focus_nfe', label);
    },
    nextAction: (mode, health) => (mode === 'desligado'
      ? 'Ponte desligada (padrão). Se o emissor fiscal travar, o dono pode ligar a Focus NFe como ponte, por estabelecimento e por modelo, em Configurações fiscais, com confirmação; voltar ao emissor do DZ23 é só desligar.'
      : nextActionFor(mode, health, label)),
  } satisfies ProviderHealthEntry);
}

export const fiscalIssuerHealthEntry: ProviderHealthEntryFactory = createFiscalIssuerHealthEntry();
export const focusReserveHealthEntry: ProviderHealthEntryFactory = createFocusReserveHealthEntry();
