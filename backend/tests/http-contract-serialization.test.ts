import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { FastifyInstance } from 'fastify';

/**
 * O que o handler devolve e o que sai no fio têm de ser a mesma coisa.
 *
 * Os esquemas de resposta do Fastify usam `additionalProperties: false`, e o
 * serializador remove em silêncio qualquer campo que o esquema não declare —
 * sem erro, sem aviso, sem falha de teste. Foi assim que `basis` sumiu: o
 * serviço calculava, o tipo declarava, a interface lia, e o esquema o
 * descartava. Nenhum teste percebeu, porque todos olhavam o objeto do serviço
 * ou o esquema, nunca os dois juntos.
 *
 * Este teste compara o objeto ANTES da serialização com o JSON que o cliente
 * recebe, e falha nomeando cada campo perdido no caminho.
 */

const secret = 'placeholder-jwt-secret-at-least-32-chars';

/** Todo caminho de chave de um objeto, para comparar antes e depois. */
function caminhos(valor: unknown, prefixo = '', vistos = new Set<unknown>()): Set<string> {
  const saida = new Set<string>();
  if (valor === null || typeof valor !== 'object') return saida;
  if (vistos.has(valor)) return saida;
  vistos.add(valor);

  if (Array.isArray(valor)) {
    // Índice ignorado: um array de dez itens não deve gerar dez caminhos
    // diferentes, e o primeiro item basta para descrever a forma.
    for (const item of valor.slice(0, 3)) {
      for (const caminho of caminhos(item, `${prefixo}[]`, vistos)) saida.add(caminho);
    }
    return saida;
  }

  for (const [chave, dentro] of Object.entries(valor as Record<string, unknown>)) {
    if (dentro === undefined) continue;
    const caminho = prefixo ? `${prefixo}.${chave}` : chave;
    saida.add(caminho);
    for (const filho of caminhos(dentro, caminho, vistos)) saida.add(filho);
  }
  return saida;
}

/** Registra o objeto antes de serializar e o payload depois, por requisição. */
function observarSerializacao(app: FastifyInstance): Map<string, { antes: unknown; depois: string }> {
  const registros = new Map<string, { antes: unknown; depois: string }>();
  app.addHook('preSerialization', async (request, _reply, payload) => {
    registros.set(request.id, { antes: payload, depois: '' });
    return payload;
  });
  app.addHook('onSend', async (request, _reply, payload) => {
    const registro = registros.get(request.id);
    if (registro && typeof payload === 'string') registro.depois = payload;
    return payload;
  });
  return registros;
}

async function token(payload: Partial<JwtClaimsPayload> = {}): Promise<string> {
  const agora = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }], ...payload,
  }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject('manager-1').setIssuedAt(agora).setExpirationTime(agora + 3_600)
    .sign(new TextEncoder().encode(secret));
}

const ROTAS = [
  '/api/dashboard/summary?companyId=company-1&timezone=America/Sao_Paulo',
  '/api/dashboard/insight?companyId=company-1&timezone=America/Sao_Paulo',
  '/api/contacts?companyId=company-1',
  '/api/tasks?companyId=company-1',
  '/api/finance?companyId=company-1',
  '/api/companies',
  '/api/auth/me',
  '/api/license/features',
  '/api/license/limits',
  '/api/observability/incidents?companyId=company-1',
  '/api/observability/sofia?companyId=company-1',
  '/api/billing/plans',
  '/api/license/status',
  '/api/branding',
  '/api/auth/sessions',
  '/api/auth/draft-key',
  '/api/auth/own-api-keys',
  '/api/auth/security-events',
  '/api/automation/rules?companyId=company-1',
  '/api/automation/templates?companyId=company-1',
  '/api/automation/events?companyId=company-1',
  '/api/developer/api-keys?companyId=company-1',
  '/api/developer/webhooks?companyId=company-1',
  '/api/agent-tools/registry',
  '/api/products?companyId=company-1',
  '/api/deals?companyId=company-1',
  '/api/calendar?companyId=company-1',
  '/api/whatsapp?companyId=company-1',
  '/api/automations?companyId=company-1',
  '/api/contracts?companyId=company-1',
  '/api/documents?companyId=company-1',
  '/api/users?companyId=company-1',
  '/api/workspace/modules?companyId=company-1',
];

/** Rotas que de fato chegaram a serializar uma resposta de sucesso. */
const comparadas: string[] = [];

describe('contrato HTTP: nada some entre o handler e o cliente', () => {
  it.each(ROTAS)('%s entrega todos os campos que o handler produziu', async (rota) => {
    const contexto = await buildTestApp();
    const registros = observarSerializacao(contexto.app);
    try {
      const resposta = await contexto.app.inject({
        method: 'GET', url: rota, headers: { authorization: `Bearer ${await token()}` },
      });

      // Rotas que negam ou não existem neste ambiente não têm o que comparar.
      if (resposta.statusCode >= 400) return;
      comparadas.push(rota);

      const registro = [...registros.values()].at(-1);
      expect(registro, 'nenhuma serialização observada').toBeDefined();

      const antes = caminhos(registro!.antes);
      const depois = caminhos(JSON.parse(registro!.depois));
      const perdidos = [...antes].filter((caminho) => !depois.has(caminho));

      expect(perdidos, `campos removidos pelo esquema em ${rota}`).toEqual([]);
    } finally {
      await contexto.close();
    }
  });

  it('comparou rotas de verdade, para um teste vazio não passar por vacuidade', () => {
    // Sem esta guarda, um ambiente em que tudo devolve 4xx faria a suíte inteira
    // passar sem ter olhado uma única resposta.
    console.log(`rotas serializadas e comparadas: ${comparadas.length} de ${ROTAS.length}`);
    console.log(comparadas.map((r) => `  ${r}`).join('\n'));
    expect(comparadas.length).toBeGreaterThanOrEqual(6);
  });
});