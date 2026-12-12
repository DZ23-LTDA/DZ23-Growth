import { closeSync, fstatSync, openSync, readFileSync, readdirSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { inMemoryCertificateStore, scanCertificateExpiry } from '../api/src/fiscal/certificates/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { gerarA1Sintetico } from './fixtures/certificados/a1-autoassinado-SINTETICO.js';

import type { Dirent } from 'node:fs';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { CertificateProviderGateway } from '../api/src/fiscal/certificates/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';
import type { FastifyRequest } from 'fastify';

/*
 * F4-D6 (REQ-F4-034; Foco de revisão, risco 4): segredo fiscal nunca vaza.
 * Chama o envio do certificado (sucesso e erros: senha errada, outra raiz de CNPJ, erro do provedor que "ecoa" a
 * credencial), o CSC da NFC-e, a leitura de status e a rotina de vencimento, com o log de cada requisição, a trilha e
 * o armazenamento capturados, e FALHA se aparecer a senha do A1, o arquivo (base64), o token da Focus, a chave do
 * open_notas_br ou o CSC em: resposta, log, audit_trail, fiscal_audit_events (chamadas ao provedor), qualquer linha
 * guardada ou arquivo de evidência da D6. A comparação é booleana: um vazamento nunca é impresso pelo próprio teste.
 * A emissão (D4) acrescenta o seu caminho aqui quando juntar (junção anotada no relatório).
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DAY = 86_400_000;
const FOCUS_TOKEN = 'tokenFocusSINTETICOd6d6d6d6d6d6d6';
const OPEN_NOTAS_KEY = 'onb_live_SINTETICO_chave_d6_0123456789';
const CSC = 'CSCSINTETICOd6SEGREDO0123456789';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Serializa qualquer coisa (inclusive Error com causa e pilha) para varrer. */
function serialize(value: unknown, depth = 0): string {
  if (depth > 6) return '';
  if (value instanceof Error) {
    return [value.name, value.message, value.stack ?? '', serialize((value as { cause?: unknown }).cause, depth + 1),
      serialize(Object.fromEntries(Object.entries(value)), depth + 1)].join('\n');
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `${Buffer.from(value).toString('base64')}\n${Buffer.from(value).toString('latin1')}`;
  if (Array.isArray(value)) return value.map((item) => serialize(item, depth + 1)).join('\n');
  if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => `${key}=${serialize(item, depth + 1)}`).join('\n');
  return String(value);
}

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

describe('F4-D6: segredos fiscais nunca saem do backend', () => {
  it('upload, CSC, status, erros e rotina: nada de senha, PFX, token da Focus, chave do open_notas_br ou CSC fora do cofre', async () => {
    const store = inMemoryCertificateStore();
    const matriz = store.seedEstablishment(SCOPE, { cnpj: '12345678000195', uf: 'SP', name: 'Matriz SINTETICO' });
    let failNext = false;
    // O "emissor" recebe a credencial decifrada só para a chamada (como a porta faz) e, no erro, tenta ecoá-la.
    const gateway: CertificateProviderGateway = {
      providerId: 'open_notas_br',
      async uploadCertificate(input) {
        const credential = { apiKey: OPEN_NOTAS_KEY, focusToken: FOCUS_TOKEN };
        if (failNext) {
          failNext = false;
          throw new ProviderError('FISCAL_PROVIDER_REJECTED', { cause: Object.assign(new Error(`recusado ${credential.apiKey} ${input.password}`), { credential }) });
        }
        return { providerCertificateRef: 'onb-cert-1', sha256Fingerprint: input.sha256Fingerprint };
      },
      async setNfceCsc() { /* só escrita no emissor (ONB-073) */ },
    };
    const events: AuditEvent[] = [];
    const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
    // Junção da onda 3: o app já registra as rotas de certificado; as dependências do teste entram pela opção.
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalCertificates: { store, providers: async () => gateway, audit, now: () => NOW, allowSelfSigned: true } } as Parameters<typeof buildTestApp>[1]);
    const logs: unknown[] = [];
    context.app.addHook('onRequest', async (request: FastifyRequest) => {
      for (const level of LEVELS) {
        const original = request.log[level].bind(request.log);
        request.log[level] = ((...args: unknown[]) => { logs.push(args); return (original as (...rest: unknown[]) => void)(...args); }) as typeof request.log[typeof level];
      }
    });
    for (const level of LEVELS) {
      const original = context.app.log[level].bind(context.app.log);
      vi.spyOn(context.app.log, level).mockImplementation(((...args: unknown[]) => { logs.push(args); return (original as (...rest: unknown[]) => void)(...args); }) as never);
    }
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
    fixtures.push({ close: () => context.close() });
    const send = (method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, 'dono-1', { method, url, ...(payload === undefined ? {} : { payload }) });

    const a1 = gerarA1Sintetico({ cnpj: '12345678000195', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 20 * DAY) });
    const other = gerarA1Sintetico({ cnpj: '98765432000198', notBefore: new Date(NOW.getTime() - DAY), notAfter: new Date(NOW.getTime() + 20 * DAY) });
    const base64 = a1.pfx.toString('base64');
    const responses: string[] = [];
    const upload = async (key: string, pfx: Buffer, password: string) => {
      const response = await send('POST', '/api/fiscal/v2/certificates', { establishmentId: matriz.id, idempotencyKey: key, filename: 'a1-SINTETICO.pfx', certificateBase64: pfx.toString('base64'), password });
      responses.push(response.body);
      return response.statusCode;
    };

    expect(await upload('chave-segredos-d6-0001', a1.pfx, 'senha-errada-SINTETICO-d6')).toBe(422);
    expect(await upload('chave-segredos-d6-0002', other.pfx, other.password)).toBe(422);
    failNext = true;
    expect(await upload('chave-segredos-d6-0003', a1.pfx, a1.password)).toBe(422);
    expect(await upload('chave-segredos-d6-0004', a1.pfx, a1.password)).toBe(201);
    const csc = await send('POST', '/api/fiscal/v2/nfce-csc', { establishmentId: matriz.id, cscId: '1', csc: CSC });
    responses.push(csc.body);
    expect(csc.statusCode).toBe(200);
    const status = await send('GET', `/api/fiscal/v2/certificates/${matriz.id}`);
    responses.push(status.body);
    expect(status.statusCode).toBe(200);
    expect((await scanCertificateExpiry(store, SCOPE, NOW)).created).toBe(1);

    const places: Record<string, string> = {
      respostas: responses.join('\n'),
      log: serialize(logs),
      audit_trail: serialize(events),
      fiscal_audit_events: serialize(store.memory.providerCalls),
      armazenamento: store.dump(),
      evidencia: evidenceText(),
    };
    expect(logs.length).toBeGreaterThan(0);
    const secrets: Record<string, string> = {
      senha: a1.password,
      'senha errada': 'senha-errada-SINTETICO-d6',
      'pfx base64': base64,
      'pfx (trecho)': base64.slice(40, 120),
      'token da Focus': FOCUS_TOKEN,
      'chave do open_notas_br': OPEN_NOTAS_KEY,
      CSC: CSC,
    };
    const leaks: string[] = [];
    for (const [place, text] of Object.entries(places)) {
      for (const [label, secret] of Object.entries(secrets)) {
        if (text.includes(secret)) leaks.push(`${label} em ${place}`);
      }
    }
    expect(leaks).toEqual([]);
    // O que deve aparecer aparece (o teste não passa por estar varrendo o vazio).
    expect(places.audit_trail).toContain('fiscal_setup.certificate.upload');
    expect(places.fiscal_audit_events).toContain('FISCAL_PROVIDER_REJECTED');
    expect(places.respostas).toContain(a1.sha256Fingerprint);
  });

  it('o módulo de certificados não grava AccountingEvent nem expõe o CSC ou a senha em tipo de resposta', () => {
    const dir = new URL('../api/src/fiscal/certificates/', import.meta.url);
    const sources = readdirSync(dir).filter((name) => name.endsWith('.ts')).map((name) => readFileSync(new URL(name, dir), 'utf8'));
    const plugin = readFileSync(new URL('../api/src/plugins/fiscal-certificates.ts', import.meta.url), 'utf8');
    for (const source of [...sources, plugin]) {
      expect(source.includes('accounting-events')).toBe(false);
      expect(/console\.(log|info|warn|error)/u.test(source)).toBe(false);
    }
    // Nenhuma coluna de senha ou arquivo na migração (só metadados e o envelope cifrado do CSC).
    const migration = readFileSync(new URL('../api/src/database/migration/scripts/20261210000560_f4_certificados_e_segredos.sql', import.meta.url), 'utf8');
    const columns = [...migration.matchAll(/^\s{4}([a-z_]+) (?:text|uuid|jsonb|integer|timestamp|boolean|bytea)/gmu)].map((match) => match[1]!);
    expect(columns.length).toBeGreaterThan(10);
    expect(columns.filter((column) => /senha|password|pfx|base64|private|chave_privada|csc_value|plain/u.test(column))).toEqual([]);
  });
});

/**
 * Texto de todos os arquivos de evidência da D6 (quando a pasta existe; no CI não existe). Sem "confere e depois abre"
 * (CodeQL js/file-system-race, FIX-CI-O12): o tipo vem da própria listagem e o tamanho, do arquivo já aberto.
 */
function evidenceText(): string {
  const parts: string[] = [];
  const walk = (folder: URL, entries: Dirent[]) => {
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const child = new URL(`${entry.name}/`, folder);
        walk(child, readdirSync(child, { withFileTypes: true }));
        continue;
      }
      if (!entry.isFile()) continue;
      const fd = openSync(new URL(entry.name, folder), 'r');
      try {
        if (fstatSync(fd).size < 20_000_000) parts.push(readFileSync(fd, 'latin1'));
      } finally {
        closeSync(fd);
      }
    }
  };
  const dir = new URL('../../../evidencias/F04/D6/', import.meta.url);
  let root: Dirent[];
  try {
    root = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // Só a pasta raiz pode faltar (CI); qualquer outra falha da varredura reprova.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  walk(dir, root);
  return parts.join('\n');
}
