import { hkdfSync } from 'node:crypto';

import { z } from 'zod';

import { BRANCH_SUBTYPES, BUSINESS_BRANCHES, BUSINESS_SUBTYPES } from '../../../../shared/src/business-branch.js';
import { formatCnpj, normalizeCnpj } from '../../../../shared/src/cnpj.js';

import type { BusinessBranch, BusinessSubtype } from '../../../../shared/src/business-branch.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { BusinessTypeId } from '../../operational-onboarding/business-niche-packages.js';

/**
 * F2-H1 (F1-N): "Adicionar empresa" no mesmo login.
 *
 * A empresa nasce no INQUILINO da sessão (nunca em outro), com os 8 perfis prontos
 * (`provision_company_access_presets`), quem pediu como dono (papel `company_owner`, perfil "dono"),
 * configurações, workspace e plano operacional — tudo numa transação, com o evento `company.create`
 * gravado na empresa nova na mesma transação.
 *
 * Quem pode: só dono ou administrador do inquilino (papel do vínculo com o inquilino, não o perfil
 * de acesso de uma empresa: criar empresa não é dado de uma empresa). O limite de empresas do plano
 * (DEC-67) não bloqueia nesta fase (D18): só registra quantas empresas o inquilino passou a ter.
 *
 * Idempotência: a chave vira o `slug` da empresa (hash de inquilino + pessoa + chave). O índice único
 * `uq_companies_tenant_slug` garante uma empresa só, inclusive com pedidos simultâneos.
 */
export const ADDITIONAL_COMPANY_ROLES = Object.freeze(['tenant_owner', 'tenant_admin', 'platform_owner'] as const);

export function canCreateAdditionalCompany(tenantRole: string | null | undefined): boolean {
  return typeof tenantRole === 'string' && (ADDITIONAL_COMPANY_ROLES as readonly string[]).includes(tenantRole);
}

/** 403 `COMPANY_CREATE_FORBIDDEN` para quem não é dono nem administrador do inquilino. */
export function assertCanCreateAdditionalCompany(tenantRole: string | null | undefined): void {
  if (canCreateAdditionalCompany(tenantRole)) return;
  throw new AdditionalCompanyError(
    'COMPANY_CREATE_FORBIDDEN',
    'Só o dono ou um administrador da conta pode adicionar empresa. Peça a ele para criar e convidar você.',
    403,
  );
}

/**
 * Slug determinístico da empresa criada por esta chave (a mesma pessoa, no mesmo inquilino).
 * Derivação HKDF-SHA-256 com rótulo próprio (separação de domínio): é identificador opaco de
 * idempotência, não hash de senha — nada aqui é segredo nem precisa resistir a força bruta.
 */
export function additionalCompanySlug(tenantId: string, userId: string, idempotencyKey: string): string {
  const material = Buffer.from(`${tenantId}\u0000${userId}\u0000${idempotencyKey}`, 'utf8');
  const digest = Buffer.from(hkdfSync('sha256', material, 'dz23:additional-company-slug:v2', '', 12)).toString('hex');
  return `empresa-${digest}`;
}

/** `businessType` do plano operacional que sai do ramo (o mesmo mapa do cadastro inicial). */
export function businessTypeForBranch(branch: BusinessBranch | null): BusinessTypeId {
  if (branch === 'servicos') return 'servicos';
  if (branch === 'comercio' || branch === 'industria') return 'comercio';
  return 'servicos_e_comercio';
}

const optionalText = (max: number) => z.string().trim().max(max).optional()
  .transform((value) => (value ? value : undefined));

export const createAdditionalCompanySchema = z.object({
  legalName: z.string().trim().min(2).max(240),
  tradeName: optionalText(240),
  cnpj: optionalText(32),
  businessBranch: z.enum(BUSINESS_BRANCHES).optional(),
  businessSubtype: z.enum(BUSINESS_SUBTYPES).optional(),
  branchSource: z.enum(['cnae', 'manual']).optional(),
  phone: optionalText(40),
  address: optionalText(500),
  postalCode: z.string().trim().regex(/^\d{8}$/u).optional(),
  city: optionalText(240),
  state: optionalText(240),
  municipalityCode: z.string().trim().regex(/^\d{7}$/u).optional(),
  cnae: optionalText(240),
  legalNature: optionalText(240),
  registrationStatus: optionalText(240),
  idempotencyKey: z.string().trim().min(8).max(200),
}).strict().superRefine((body, context) => {
  if (body.businessSubtype && (!body.businessBranch
    || !(BRANCH_SUBTYPES[body.businessBranch] as readonly string[]).includes(body.businessSubtype))) {
    context.addIssue({ code: 'custom', path: ['businessSubtype'], message: 'O subtipo precisa ser do ramo escolhido.' });
  }
});

export type CreateAdditionalCompanyBody = z.infer<typeof createAdditionalCompanySchema>;

export type AdditionalCompanyDetails = {
  phone?: string;
  address?: string;
  postalCode?: string;
  city?: string;
  state?: string;
  municipalityCode?: string;
  cnae?: string;
  legalNature?: string;
  registrationStatus?: string;
};

/** O que o repositório grava (já validado e normalizado pelo caso de uso). */
export type AdditionalCompanyWrite = {
  tenantId: string;
  ownerUserId: string;
  slug: string;
  name: string;
  legalName: string;
  tradeName: string | null;
  /** CNPJ com máscara (00.000.000/0000-00) ou null. */
  cnpj: string | null;
  /** CNPJ normalizado (14 posições) para a checagem de duplicado, ou null. */
  cnpjKey: string | null;
  businessBranch: BusinessBranch | null;
  businessSubtype: BusinessSubtype | null;
  branchSource: 'cnae' | 'manual' | null;
  businessType: BusinessTypeId;
  details: AdditionalCompanyDetails;
};

export type AdditionalCompanyCreated = { companyId: string; companiesInTenant: number };

/**
 * Gancho chamado DENTRO da transação que criou a empresa (escopo da empresa nova), depois de tudo
 * gravado e antes do COMMIT. Se lançar, nada fica gravado. Sem transação (repositório em memória),
 * roda antes de aplicar a mudança.
 */
export type AdditionalCompanyCreatedHook = (created: AdditionalCompanyCreated, transaction?: DatabaseTransaction) => Promise<void>;

export interface AdditionalCompanyRepository {
  /**
   * Cria (ou devolve, se o `slug` da chave já existe no inquilino) a empresa. Lança
   * `AdditionalCompanyError('COMPANY_CNPJ_DUPLICATE')` quando outro registro do inquilino tem o CNPJ.
   */
  create(input: AdditionalCompanyWrite, onCreated: AdditionalCompanyCreatedHook): Promise<{ companyId: string; created: boolean; companiesInTenant: number }>;
}

export class AdditionalCompanyError extends Error {
  readonly expose = true;

  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'AdditionalCompanyError';
  }
}

export type AdditionalCompanyActor = {
  userId: string;
  tenantId: string;
  tenantRole: string | null | undefined;
  /** Empresa da sessão de onde o pedido saiu (vai para o evento). */
  sessionCompanyId: string | null;
};

export type CreateAdditionalCompanyDependencies = {
  repository: AdditionalCompanyRepository;
  /** Grava o evento na transação da criação (o handler decide como). */
  audit: (event: AuditEvent, transaction?: DatabaseTransaction) => Promise<void>;
  /** Registro do uso (DEC-67 não bloqueia nesta fase). */
  logUsage?: (usage: { tenantId: string; companyId: string; companiesInTenant: number }) => void;
};

export async function createAdditionalCompany(
  dependencies: CreateAdditionalCompanyDependencies,
  actor: AdditionalCompanyActor,
  body: CreateAdditionalCompanyBody,
): Promise<{ companyId: string; created: boolean }> {
  assertCanCreateAdditionalCompany(actor.tenantRole);
  let cnpjKey: string | null = null;
  if (body.cnpj) {
    cnpjKey = normalizeCnpj(body.cnpj);
    if (!cnpjKey) {
      throw new AdditionalCompanyError(
        'COMPANY_CNPJ_INVALID',
        'CNPJ inválido. Confira os 14 caracteres e os dois dígitos finais, ou deixe em branco se ainda não tem CNPJ.',
        400,
      );
    }
  }
  const businessBranch = body.businessBranch ?? null;
  const name = body.tradeName ?? body.legalName;
  const details: AdditionalCompanyDetails = {};
  for (const key of ['phone', 'address', 'postalCode', 'city', 'state', 'municipalityCode', 'cnae', 'legalNature', 'registrationStatus'] as const) {
    const value = body[key];
    if (value) details[key] = value;
  }
  const write: AdditionalCompanyWrite = {
    tenantId: actor.tenantId,
    ownerUserId: actor.userId,
    slug: additionalCompanySlug(actor.tenantId, actor.userId, body.idempotencyKey),
    name,
    legalName: body.legalName,
    tradeName: body.tradeName ?? null,
    cnpj: cnpjKey ? formatCnpj(cnpjKey) : null,
    cnpjKey,
    businessBranch,
    businessSubtype: body.businessSubtype ?? null,
    branchSource: businessBranch ? (body.branchSource ?? 'manual') : null,
    businessType: businessTypeForBranch(businessBranch),
    details,
  };

  const result = await dependencies.repository.create(write, async (created, transaction) => {
    await dependencies.audit({
      action: 'company.create',
      resource: 'company',
      recordId: created.companyId,
      summary: `Adicionou a empresa ${name} no mesmo login`,
      scope: { tenantId: actor.tenantId, companyId: created.companyId },
      after: {
        name,
        legalName: write.legalName,
        ...(write.cnpj ? { cnpj: write.cnpj } : {}),
        ...(businessBranch ? { businessBranch } : {}),
        ownerUserId: actor.userId,
        createdFromCompanyId: actor.sessionCompanyId,
        // DEC-67/D18: o limite do plano não bloqueia; fica registrado quantas empresas o inquilino tem.
        companiesInTenant: created.companiesInTenant,
      },
    }, transaction);
  });
  if (result.created) {
    dependencies.logUsage?.({ tenantId: actor.tenantId, companyId: result.companyId, companiesInTenant: result.companiesInTenant });
  }
  return { companyId: result.companyId, created: result.created };
}
