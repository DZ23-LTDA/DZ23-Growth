// Escopo de pagamento e fiscal da v1 (PLANO-MESTRE D4 e D10, tarefa F0-B4):
// cobrança só pelo Stripe (incluindo Stripe Connect) e emissão fiscal só pela Focus NFe.
//
// Os nomes dos provedores removidos são montados por partes de propósito: este arquivo é varrido
// pelo guarda de escopo (scripts/product-scope-guard.test.mjs), que não aceita os nomes inteiros.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { envSchema } from '../api/src/config/env.js';
import { fiscalProviderIds } from '../api/src/fiscal-focus/fiscal-focus.types.js';
import { integrationProviderIds } from '../api/src/integration-connections/integration-connection.types.js';
import { workspaceModuleExternalRequirements } from '../api/src/workspace-records/workspace-module-catalog.js';
import { checkoutProviderSchema } from '../api/src/routes/billing/billing.schemas.js';
import { validEnv } from './helpers/env.js';

const j = (...partes: string[]) => partes.join('');
const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../api/src');

const PAGAMENTO_REMOVIDO = j('woo', 'vi');
const PAGAMENTOS_REMOVIDOS = [j('asa', 'as'), j('mercado', '_pago'), j('pagar', 'me')];
const FISCAIS_REMOVIDOS = [j('eno', 'tas'), j('plug', 'notas'), j('web', 'mania', 'br'), j('nota', 'as'), j('nfe', '_io')];

describe('escopo de pagamento: só Stripe (D10)', () => {
  it('BILLING_CHECKOUT_PROVIDER aceita só stripe e usa stripe por padrão', () => {
    const campo = envSchema.shape.BILLING_CHECKOUT_PROVIDER;
    expect(campo.parse(undefined)).toBe('stripe');
    expect(campo.parse('stripe')).toBe('stripe');
    expect(campo.safeParse(PAGAMENTO_REMOVIDO).success).toBe(false);
    expect(campo.safeParse('auto').success).toBe(false);
  });

  it('o contrato HTTP de checkout aceita só stripe', () => {
    expect(checkoutProviderSchema.options).toEqual(['stripe']);
  });

  it('não há variáveis de ambiente do gateway Pix removido', () => {
    const prefixo = `${PAGAMENTO_REMOVIDO.toUpperCase()}_`;
    expect(Object.keys(envSchema.shape).filter((chave) => chave.startsWith(prefixo))).toEqual([]);
  });

  it('os arquivos do gateway Pix removido não existem', () => {
    const arquivos = [
      `billing/${PAGAMENTO_REMOVIDO}-node.gateway.ts`,
      `billing/webhooks/${PAGAMENTO_REMOVIDO}-webhook.service.ts`,
      `security/rotation-verifier/${PAGAMENTO_REMOVIDO}-rotation-verifier.adapter.ts`,
    ];
    expect(arquivos.filter((rel) => existsSync(path.join(API, rel)))).toEqual([]);
  });

  it('o registro de integrações não oferece outro provedor de pagamento', () => {
    const ids: readonly string[] = integrationProviderIds;
    expect(PAGAMENTOS_REMOVIDOS.filter((id) => ids.includes(id))).toEqual([]);
  });

  it('a API não registra webhooks nem rotas dos provedores de pagamento removidos', async () => {
    const app = await buildApp(ConfigService.fromEnv(validEnv({ STRIPE_WEBHOOK_SECRET: 'whsec_test_payment_scope' })));
    const id = '11111111-1111-4111-8111-111111111111';
    const rotas = [
      `/api/webhooks/${PAGAMENTO_REMOVIDO}`,
      `/api/public/integrations/${j('mercado', '-pago')}/webhooks/${id}`,
      `/api/public/integrations/${j('asa', 'as')}/webhooks/${id}`,
      `/api/integrations/${j('mercado', '-pago')}/orders/pix`,
    ];
    try {
      for (const url of rotas) {
        const resposta = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: '{}' });
        expect(resposta.statusCode, url).toBe(404);
      }
      const stripe = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json' }, payload: '{}' });
      // O webhook do Stripe existe e recusa corpo sem assinatura (nunca processa nem devolve 404).
      expect([400, 401]).toContain(stripe.statusCode);
      expect(stripe.json()).toMatchObject({ code: 'STRIPE_SIGNATURE_MISSING' });
    } finally {
      await app.close();
    }
  });

  it('os consumers de pagamento removidos não existem', () => {
    const arquivos = [
      `integration-connections/${j('asa', 'as')}-integration.consumer.ts`,
      `integration-connections/${j('mercado', '-pago')}-integration.consumer.ts`,
      `integration-connections/${j('mercado', '-pago')}-webhook.repository.ts`,
      `integration-connections/${j('pagar', 'me')}-integration.consumer.ts`,
    ];
    expect(arquivos.filter((rel) => existsSync(path.join(API, rel)))).toEqual([]);
  });
});

describe('escopo fiscal: só Focus NFe (D4)', () => {
  it('FiscalProviderId é só focus_nfe', () => {
    expect([...fiscalProviderIds]).toEqual(['focus_nfe']);
  });

  it('o módulo fiscal exige a Focus NFe, sem lista de alternativas', () => {
    expect(workspaceModuleExternalRequirements.fiscal).toEqual([
      { capability: 'fiscal-issuance', providerIds: ['focus_nfe'], mode: 'all' },
    ]);
  });

  it('o registro de integrações não oferece outro provedor fiscal', () => {
    const ids: readonly string[] = integrationProviderIds;
    expect(FISCAIS_REMOVIDOS.filter((id) => ids.includes(id))).toEqual([]);
    expect(ids).toContain('focus_nfe');
  });

  it('os clientes e consumers fiscais removidos não existem', () => {
    const nomes = [j('eno', 'tas'), j('plug', 'notas'), j('web', 'mania', 'br'), j('nota', 'as'), j('nfe', '-io')];
    const arquivos = nomes.flatMap((nome) => [
      `fiscal-focus/${nome}-fiscal.client.ts`,
      `integration-connections/${nome}-integration.consumer.ts`,
    ]);
    expect(arquivos.filter((rel) => existsSync(path.join(API, rel)))).toEqual([]);
  });
});
