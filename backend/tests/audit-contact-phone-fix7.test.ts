import { describe, expect, it } from 'vitest';

import {
  AUDIT_PERSONAL_DATA,
  AuditTrailService,
  computeAuditChanges,
  isPersonalDataAuditKey,
  maskPersonalDocuments,
  redactAuditValue,
} from '../api/src/audit-trail/index.js';

import type { FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow, AuditTrailRepository } from '../api/src/audit-trail/index.js';

/*
 * F1-FIX7 item 1: celular de 11 dígitos sem DDI (DDD + 9 + 8 dígitos) caía na máscara de CPF
 * (`***.999.990-**`) e deixava 6 dígitos do número à vista.
 * - Chave de contato (telefone, celular, whatsapp, customer, contact*, contato*): valor inteiro
 *   vira "[dado pessoal]".
 * - Texto livre: 11 dígitos colados são ambíguos (CPF ou celular) e viram "[dado pessoal]" inteiro.
 *   CPF pontuado (`123.456.789-09`) não é ambíguo e segue com a máscara própria.
 */
const celular = '11999999990';

class MemoryRepository implements AuditTrailRepository {
  readonly rows: AuditTrailInsertRow[] = [];
  async insert(row: AuditTrailInsertRow): Promise<void> { this.rows.push(row); }
  async listByRecord(): Promise<never[]> { return []; }
}

function fakeRequest(): FastifyRequest {
  return {
    id: 'req-fix7',
    ip: '203.0.113.7',
    authenticated: true,
    actor: { id: 'user-a', role: 'operator', tenantId: 'tenant-a', companyId: 'company-a' },
    membershipContext: {
      actorId: 'user-a', tenantId: 'tenant-a', companyId: 'company-a', tenantRole: 'operator', companyRole: 'operator',
      status: 'active', allowedCompanyIds: ['company-a'], roles: ['operator'],
    },
  } as unknown as FastifyRequest;
}

describe('F1-FIX7: celular de 11 dígitos sem DDI na trilha', () => {
  it.each(['telefone', 'celular', 'whatsapp', 'customer', 'contact', 'contactId', 'contactPhone', 'contacts', 'contato', 'contatoPrincipal'])(
    'a chave de contato "%s" é dado pessoal',
    (key) => {
      expect(isPersonalDataAuditKey(key)).toBe(true);
    },
  );

  it('valor sob chave de contato vira "[dado pessoal]" inteiro, mesmo objeto', () => {
    expect(redactAuditValue({
      telefone: celular,
      celular,
      whatsapp: celular,
      customer: celular,
      contact: { name: 'Carlos', phone: celular },
      contato: 'Ana Souza',
      title: 'Pedido 10',
    })).toEqual({
      telefone: AUDIT_PERSONAL_DATA,
      celular: AUDIT_PERSONAL_DATA,
      whatsapp: AUDIT_PERSONAL_DATA,
      customer: AUDIT_PERSONAL_DATA,
      contact: AUDIT_PERSONAL_DATA,
      contato: AUDIT_PERSONAL_DATA,
      title: 'Pedido 10',
    });
  });

  it('diff de chave de contato registra só que mudou', () => {
    expect(computeAuditChanges({ contact: { name: 'Carlos' } }, { contact: { name: 'Carla' } }))
      .toEqual({ contact: [AUDIT_PERSONAL_DATA, AUDIT_PERSONAL_DATA] });
  });

  it('11 dígitos colados no texto livre viram "[dado pessoal]" inteiro (não sobra parte do número)', () => {
    expect(maskPersonalDocuments(`Cliente ligou do ${celular} hoje`)).toBe(`Cliente ligou do ${AUDIT_PERSONAL_DATA} hoje`);
    expect(maskPersonalDocuments('CPF 12345678909 salvo')).toBe(`CPF ${AUDIT_PERSONAL_DATA} salvo`);
  });

  it('CPF pontuado segue com a máscara própria; CNPJ e números curtos ficam', () => {
    expect(maskPersonalDocuments('CPF 123.456.789-09')).toBe('CPF ***.456.789-**');
    expect(maskPersonalDocuments('CNPJ 12345678000195')).toBe('CNPJ 12345678000195');
    expect(maskPersonalDocuments('Pedido 123456')).toBe('Pedido 123456');
  });

  it('o resumo gravado pelo serviço não guarda nenhum pedaço do celular', async () => {
    const repository = new MemoryRepository();
    await new AuditTrailService({ repository, ipSalt: 'sal-de-teste-da-auditoria-com-32-caracteres-ou-mais', nodeEnv: 'test' }).record(fakeRequest(), {
      action: 'record.update',
      resource: 'customers',
      recordId: 'cust-1',
      summary: `Contato ${celular} atualizado`,
      before: { contact: celular },
      after: { contact: '11988887777' },
    });
    const row = repository.rows[0]!;
    expect(row.summary).toBe(`Contato ${AUDIT_PERSONAL_DATA} atualizado`);
    expect(JSON.stringify(row)).not.toMatch(/999|998|888|777/u);
  });
});
