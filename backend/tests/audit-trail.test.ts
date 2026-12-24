import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  AUDIT_MASKED_KEY_FRAGMENTS,
  AUDIT_PERSONAL_DATA,
  AUDIT_REDACTED,
  AuditTrailError,
  AuditTrailService,
  computeAuditChanges,
  isMaskedAuditKey,
  isPersonalDataAuditKey,
  maskPersonalDocuments,
  redactAuditValue,
} from '../api/src/audit-trail/index.js';
import { runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { loadEnv } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';

import type { FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow, AuditTrailRepository } from '../api/src/audit-trail/index.js';

/*
 * F1-D1: trilha de auditoria única. Aqui, sem banco: o diff guarda só o que mudou, a máscara
 * nunca deixa senha/token/segredo passar e o serviço monta a linha com o escopo da requisição.
 * O banco real (só inserção, isolamento por empresa) está em audit-trail-immutability.integration.test.ts.
 */
const salt = 'sal-de-teste-da-auditoria-com-32-caracteres-ou-mais';

class MemoryRepository implements AuditTrailRepository {
  readonly rows: AuditTrailInsertRow[] = [];
  async insert(row: AuditTrailInsertRow): Promise<void> { this.rows.push(row); }
  async listByRecord(): Promise<never[]> { return []; }
}

function fakeRequest(overrides: Partial<Record<string, unknown>> = {}): FastifyRequest {
  return {
    id: 'req-123',
    ip: '203.0.113.7',
    authenticated: true,
    actor: { id: 'user-a', role: 'manager', tenantId: 'tenant-a', companyId: 'company-a', companyIds: ['company-a'] },
    membershipContext: {
      actorId: 'user-a', tenantId: 'tenant-a', companyId: 'company-a', tenantRole: 'operator', companyRole: 'company_admin',
      status: 'active', allowedCompanyIds: ['company-a'], roles: ['operator', 'company_admin'],
    },
    ...overrides,
  } as unknown as FastifyRequest;
}

function service(repository = new MemoryRepository(), options: Partial<ConstructorParameters<typeof AuditTrailService>[0]> = {}) {
  return new AuditTrailService({ repository, ipSalt: salt, nodeEnv: 'test', ...options });
}

describe('diff da auditoria (F1-D1)', () => {
  it('guarda só os campos que mudaram, como [antes, depois]', () => {
    const changes = computeAuditChanges(
      { name: 'Cliente A', email: 'a@exemplo.test', limit: 100, tags: ['x'], address: { city: 'Recife' } },
      { name: 'Cliente A', email: 'novo@exemplo.test', limit: 100, tags: ['x'], address: { city: 'Olinda' }, phone: '81 9999-0000' },
    );
    // F1-FIX5: e-mail, endereço e telefone são dado pessoal — fica registrado que mudaram, sem o valor.
    expect(changes).toEqual({
      email: ['[dado pessoal]', '[dado pessoal]'],
      address: ['[dado pessoal]', '[dado pessoal]'],
      phone: ['[dado pessoal]', '[dado pessoal]'],
    });
  });

  it('criação e exclusão: um lado vira null; nada mudou vira objeto vazio; sem antes nem depois, null', () => {
    expect(computeAuditChanges(undefined, { name: 'Novo' })).toEqual({ name: [null, 'Novo'] });
    expect(computeAuditChanges({ name: 'Velho' }, undefined)).toEqual({ name: ['Velho', null] });
    expect(computeAuditChanges({ name: 'Igual', n: 1 }, { n: 1, name: 'Igual' })).toEqual({});
    expect(computeAuditChanges(undefined, undefined)).toBeNull();
  });

  it('senha alterada aparece como alterada, mas os dois valores saem como [oculto]', () => {
    const changes = computeAuditChanges({ password: 'velha-123', name: 'A' }, { password: 'nova-456', name: 'A' });
    expect(changes).toEqual({ password: [AUDIT_REDACTED, AUDIT_REDACTED] });
    expect(JSON.stringify(changes)).not.toMatch(/velha-123|nova-456/u);
  });
});

describe('máscara de campos sensíveis (F1-D1)', () => {
  it('a lista de campos mascarados cobre senha, token, segredo, certificado e cartão', () => {
    for (const fragment of ['password', 'senha', 'token', 'secret', 'certificate', 'pfx', 'cvv', 'card']) {
      expect(AUDIT_MASKED_KEY_FRAGMENTS).toContain(fragment);
    }
  });

  it.each(AUDIT_MASKED_KEY_FRAGMENTS.map((fragment) => [fragment]))('a chave com "%s" sai como [oculto]', (fragment) => {
    expect(redactAuditValue({ [fragment]: 'valor-secreto' })).toEqual({ [fragment]: AUDIT_REDACTED });
  });

  it('casa a chave sem diferenciar caixa, separador ou posição (camelCase, snake_case, prefixo)', () => {
    for (const key of ['Password', 'newPassword', 'senha_atual', 'accessToken', 'refresh-token', 'API_SECRET', 'clientSecret',
      'certificatePfx', 'certificado_pfx', 'cardNumber', 'card_cvv', 'apiKey', 'api_key', 'privateKey']) {
      expect(isMaskedAuditKey(key), key).toBe(true);
    }
    for (const key of ['name', 'email', 'amount', 'description', 'costCenterId', 'document']) {
      expect(isMaskedAuditKey(key), key).toBe(false);
    }
  });

  it('FIX1: mascara authorization, cookie, set-cookie e a chave exatamente "key"', () => {
    for (const key of ['authorization', 'Authorization', 'proxy-authorization', 'cookie', 'Cookie', 'set-cookie', 'Set-Cookie', 'key', 'KEY']) {
      expect(isMaskedAuditKey(key), key).toBe(true);
    }
    expect(redactAuditValue({ headers: { authorization: 'Bearer abc', cookie: 'dz23_rt=x', 'set-cookie': ['a=b'] }, key: 'sk-123' }))
      .toEqual({ headers: { authorization: AUDIT_REDACTED, cookie: AUDIT_REDACTED, 'set-cookie': AUDIT_REDACTED }, key: AUDIT_REDACTED });
    // "key" só exato: chaves que apenas contêm "key" seguem legíveis (idempotencyKey, keyId, monkey).
    for (const key of ['idempotencyKey', 'keyId', 'monkey', 'keyboard']) {
      expect(isMaskedAuditKey(key), key).toBe(false);
    }
  });

  it('mascara em qualquer profundidade (objeto e lista) e troca o valor inteiro, mesmo objeto', () => {
    const input = {
      name: 'Integração',
      settings: { apiToken: 'tok-1', nested: [{ secret: 's-1', label: 'ok' }] },
      certificate: { pfx: 'base64...', password: 'p' },
    };
    expect(redactAuditValue(input)).toEqual({
      name: 'Integração',
      settings: { apiToken: AUDIT_REDACTED, nested: [{ secret: AUDIT_REDACTED, label: 'ok' }] },
      certificate: AUDIT_REDACTED,
    });
    // Não altera a entrada.
    expect(input.settings.apiToken).toBe('tok-1');
  });

  it('mascara CPF no resumo (com e sem pontuação); CNPJ de empresa fica', () => {
    expect(maskPersonalDocuments('Cliente 123.456.789-09 alterado')).toBe('Cliente ***.456.789-** alterado');
    // F1-FIX7 item 1: 11 dígitos colados podem ser celular sem DDI; viram "[dado pessoal]" inteiro.
    expect(maskPersonalDocuments('CPF 12345678909 salvo')).toBe(`CPF ${AUDIT_PERSONAL_DATA} salvo`);
    expect(maskPersonalDocuments('Empresa 12.345.678/0001-95')).toBe('Empresa 12.345.678/0001-95');
    expect(maskPersonalDocuments('CNPJ 12345678000195')).toBe('CNPJ 12345678000195');
  });
});

describe('AuditTrailService.record (F1-D1)', () => {
  it('monta a linha com o escopo da requisição, o ator, o diff mascarado e o hash do IP', async () => {
    const repository = new MemoryRepository();
    await service(repository).record(fakeRequest(), {
      action: 'record.update',
      resource: 'customers',
      recordId: 'cust-1',
      summary: 'Cliente 123.456.789-09 atualizado',
      before: { name: 'A', password: 'velha' },
      after: { name: 'B', password: 'nova' },
    });

    expect(repository.rows).toHaveLength(1);
    const row = repository.rows[0]!;
    expect(row).toMatchObject({
      tenantId: 'tenant-a',
      companyId: 'company-a',
      actorId: 'user-a',
      actorKind: 'user',
      action: 'record.update',
      resource: 'customers',
      recordId: 'cust-1',
      summary: 'Cliente ***.456.789-** atualizado',
      changes: { name: ['A', 'B'], password: [AUDIT_REDACTED, AUDIT_REDACTED] },
      requestId: 'req-123',
      ipHash: createHmac('sha256', salt).update('203.0.113.7').digest('hex'),
    });
    expect(JSON.stringify(row)).not.toMatch(/velha|nova|203\.0\.113\.7|123\.456\.789-09/u);
  });

  it('contador vira actor_kind contador; sem autenticação, system; o evento pode declarar agent', async () => {
    const repository = new MemoryRepository();
    const audit = service(repository);
    const accountant = fakeRequest({
      membershipContext: {
        actorId: 'user-a', tenantId: 'tenant-a', companyId: 'company-a', tenantRole: 'operator', companyRole: 'accountant',
        status: 'active', allowedCompanyIds: ['company-a'], roles: ['operator', 'accountant'],
      },
    });
    await audit.record(accountant, { action: 'record.view', resource: 'invoices', summary: 'ok' });
    await audit.record(fakeRequest({ actor: { id: 'svc', role: 'system', tenantId: 'tenant-a', companyId: 'company-a' } }), { action: 'job.run', resource: 'scheduler', summary: 'ok' });
    await audit.record(fakeRequest(), { action: 'sofia.suggest', resource: 'customers', summary: 'ok', actorKind: 'agent' });
    expect(repository.rows.map((row) => row.actorKind)).toEqual(['contador', 'system', 'agent']);
  });

  it('SEG-K3-4: o que vem por uma conexão leva a origem, sem trocar a pessoa; o que vem da tela continua com os mesmos campos', async () => {
    const repository = new MemoryRepository();
    const audit = service(repository);
    const via = { connectionId: '00000000-0000-4000-8000-0000000000c1', clientName: 'Assistente SINTETICO', functionKey: 'vendas.criar', operationId: null };
    const event = { action: 'record.create', resource: 'customers', summary: 'ok' };
    await runWithAuditOrigin(async (mark) => {
      await audit.record(fakeRequest(), event);
      mark(via);
      await Promise.resolve();
      await audit.record(fakeRequest(), event);
    });
    await audit.record(fakeRequest(), event);
    expect(repository.rows.map((row) => row.via)).toEqual([undefined, via, undefined]);
    expect(repository.rows.map((row) => [row.actorId, row.actorKind])).toEqual(Array.from({ length: 3 }, () => ['user-a', 'user']));
    expect(Object.keys(repository.rows[0]!)).not.toContain('via');
  });

  it('sem IP grava ip_hash nulo; sem registro, record_id nulo', async () => {
    const repository = new MemoryRepository();
    await service(repository).record(fakeRequest({ ip: undefined }), { action: 'settings.update', resource: 'company_settings', summary: 'ok' });
    expect(repository.rows[0]).toMatchObject({ ipHash: null, recordId: null, changes: null });
  });

  it('falha fechado sem inquilino/empresa (nada é gravado fora de escopo)', async () => {
    const repository = new MemoryRepository();
    const request = fakeRequest({ membershipContext: undefined, actor: { id: 'user-a', role: 'manager' } });
    await expect(service(repository).record(request, { action: 'record.update', resource: 'customers', summary: 'x' }))
      .rejects.toMatchObject({ code: 'AUDIT_SCOPE_REQUIRED' });
    expect(repository.rows).toEqual([]);
  });

  it('recusa ação ou recurso fora do formato e resumo vazio', async () => {
    const audit = service();
    for (const event of [
      { action: 'Record Update', resource: 'customers', summary: 'x' },
      { action: 'record.update', resource: 'clientes; DROP', summary: 'x' },
      { action: 'record.update', resource: 'customers', summary: '   ' },
    ]) {
      await expect(audit.record(fakeRequest(), event)).rejects.toBeInstanceOf(AuditTrailError);
    }
  });

  it('resumo sem quebra de linha e com no máximo 500 caracteres', async () => {
    const repository = new MemoryRepository();
    await service(repository).record(fakeRequest(), { action: 'record.update', resource: 'customers', summary: `linha1\nlinha2\t${'x'.repeat(600)}` });
    const summary = repository.rows[0]!.summary;
    expect(summary).not.toMatch(/[\r\n\t]/u);
    expect(summary.length).toBeLessThanOrEqual(500);
    expect(summary.startsWith('linha1 linha2 ')).toBe(true);
  });

  it('em produção o sal do IP é obrigatório (AUDIT_IP_SALT)', () => {
    const repository = new MemoryRepository();
    expect(() => new AuditTrailService({ repository, nodeEnv: 'production' })).toThrow(/AUDIT_IP_SALT_REQUIRED/u);
    expect(() => new AuditTrailService({ repository, nodeEnv: 'production', ipSalt: 'curto' })).toThrow(/AUDIT_IP_SALT_REQUIRED/u);
    expect(() => new AuditTrailService({ repository, nodeEnv: 'production', ipSalt: salt })).not.toThrow();
    expect(() => new AuditTrailService({ repository, nodeEnv: 'development' })).not.toThrow();
  });
});

describe('AUDIT_IP_SALT no ambiente (F1-D1)', () => {
  it('é opcional no esquema e, quando vem, tem pelo menos 32 caracteres', () => {
    expect(loadEnv(validEnv()).AUDIT_IP_SALT).toBeUndefined();
    expect(loadEnv(validEnv({ AUDIT_IP_SALT: '' })).AUDIT_IP_SALT).toBeUndefined();
    expect(loadEnv(validEnv({ AUDIT_IP_SALT: salt })).AUDIT_IP_SALT).toBe(salt);
    expect(() => loadEnv(validEnv({ AUDIT_IP_SALT: 'curto' }))).toThrow();
  });
});

describe('F1-FIX5: dado pessoal na trilha (registra QUE mudou, nunca o valor)', () => {
  it('campos de dado pessoal saem como ["[dado pessoal]","[dado pessoal]"]; negócio segue legível', () => {
    const changes = computeAuditChanges(
      { name: 'Cliente A', email: 'a@exemplo.test', telefone: '81 3333-0000', amount: 100, status: 'aberto' },
      {
        name: 'Cliente B', email: 'b@exemplo.test', telefone: '81 3333-1111', phone: '81 9999-0000', whatsapp: '81 9888-0000',
        cpf: '123.456.789-09', cnpj: '12.345.678/0001-95', rg: '1234567', documento: '9999', document: '8888',
        address: { street: 'Rua A' }, endereco: 'Rua B', cep: '50000-000', logradouro: 'Rua C', numero: '10', complemento: 'apto 1',
        bairro: 'Boa Vista', birthDate: '1990-01-01', dataNascimento: '1990-01-01', observacoes: 'cliente difícil', notes: 'nota', obs: 'x',
        amount: 250, status: 'pago', dueDate: '2026-12-10', ownerId: 'user-1', title: 'Venda 1',
      },
    );
    const personal = [AUDIT_PERSONAL_DATA, AUDIT_PERSONAL_DATA];
    for (const key of ['email', 'telefone', 'phone', 'whatsapp', 'cpf', 'cnpj', 'rg', 'documento', 'document', 'address', 'endereco',
      'cep', 'logradouro', 'numero', 'complemento', 'bairro', 'birthDate', 'dataNascimento', 'observacoes', 'notes', 'obs']) {
      expect(changes?.[key], key).toEqual(personal);
    }
    expect(changes).toMatchObject({
      name: ['Cliente A', 'Cliente B'],
      amount: [100, 250],
      status: ['aberto', 'pago'],
      dueDate: [null, '2026-12-10'],
      ownerId: [null, 'user-1'],
      title: [null, 'Venda 1'],
    });
    expect(JSON.stringify(changes)).not.toMatch(/exemplo\.test|3333|9999|9888|123\.456|12\.345|Rua|50000|Boa Vista|1990|difícil|apto/u);
  });

  it('casa a chave por fragmento (camelCase, snake_case) e as curtas só exatas', () => {
    for (const key of ['customerEmail', 'email_contato', 'phoneNumber', 'telefoneComercial', 'celular', 'cpfCnpj', 'billingAddress',
      'enderecoEntrega', 'birth_date', 'dataDeNascimento', 'observacao', 'internalNotes', 'rg', 'cep', 'zipCode', 'postalCode', 'uf', 'city', 'cidade']) {
      expect(isPersonalDataAuditKey(key), key).toBe(true);
    }
    // Negócio: valor, situação, vencimento, responsável, título, nome e chaves que só contêm sílabas parecidas.
    for (const key of ['name', 'title', 'amount', 'status', 'dueDate', 'ownerId', 'acceptedAt', 'charge', 'margin', 'organizationId',
      'documentType', 'numeroNota', 'invoiceNumber', 'description', 'costCenterId', 'bankAccountId', 'direction']) {
      expect(isPersonalDataAuditKey(key), key).toBe(false);
    }
  });

  it('em qualquer profundidade: objeto de negócio com e-mail dentro mascara só o e-mail', () => {
    expect(redactAuditValue({ items: [{ product: 'Caneta', buyer: { name: 'Ana', email: 'ana@exemplo.test', password: 'p' } }] }))
      .toEqual({ items: [{ product: 'Caneta', buyer: { name: 'Ana', email: AUDIT_PERSONAL_DATA, password: AUDIT_REDACTED } }] });
  });
});
