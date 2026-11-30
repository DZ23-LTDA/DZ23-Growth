import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CredentialsService, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { InMemoryBillingRepository, SeedBillingPlansUseCase } from '../api/src/billing/index.js';
import { InMemoryBillingProvisioningRepository } from '../api/src/billing/provisioning/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import {
  SEED_EMPRESAS,
  assertLocalDatabaseUrl,
  loadOrCreateCredentialFile,
  runSeedEmpresasTesteCommand,
  seedTestCompanies,
} from '../scripts/seed-empresas-teste.js';
import { validEnv } from './helpers/env.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-seed-'));
  tempDirs.push(dir);
  return join(dir, 'usuarios-teste.local');
}

describe('seed das empresas de teste (F0-C3)', () => {
  it('gera uma senha forte por usuário uma única vez e reaproveita o arquivo', () => {
    const path = tempFile();
    const first = loadOrCreateCredentialFile(path);
    const second = loadOrCreateCredentialFile(path);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(Object.keys(first.file.usuarios).sort()).toEqual(['dono-a', 'dono-b', 'operador-a']);
    for (const user of Object.values(first.file.usuarios)) {
      expect(user.senha.length).toBeGreaterThanOrEqual(32);
    }
    expect(second.file.usuarios).toEqual(first.file.usuarios);
    expect(JSON.parse(readFileSync(path, 'utf8')).usuarios['dono-a'].senha).toBe(first.file.usuarios['dono-a']!.senha);
  });

  it('cria A (dono + operador) e B (dono) e é idempotente na segunda execução', async () => {
    const provisioning = new InMemoryBillingProvisioningRepository();
    const credentialRepository = new InMemoryCredentialRepository();
    const credentials = new CredentialsService(credentialRepository);
    const billing = new InMemoryBillingRepository({ plans: [] });
    await new SeedBillingPlansUseCase(billing, ConfigService.fromEnv(validEnv()).env).execute();
    const { file } = loadOrCreateCredentialFile(tempFile());
    const passwords = Object.fromEntries(Object.entries(file.usuarios).map(([key, value]) => [key, value.senha]));

    const first = await seedTestCompanies({ provisioning, credentials, billing, passwords });
    const second = await seedTestCompanies({ provisioning, credentials, billing, passwords });

    expect(first.companies.map((company) => company.name)).toEqual(['Empresa A Teste', 'Empresa B Teste']);
    expect(first.companies.every((company) => company.tenantCreated && company.companyCreated && company.subscription.created)).toBe(true);
    expect(first.companies.flatMap((company) => company.users.map((user) => user.password))).toEqual(['created', 'created', 'created']);

    expect(second.companies.some((company) => company.tenantCreated || company.companyCreated || company.subscription.created)).toBe(false);
    expect(second.companies.flatMap((company) => company.users.map((user) => [user.userCreated, user.password]))).toEqual([
      [false, 'unchanged'],
      [false, 'unchanged'],
      [false, 'unchanged'],
    ]);

    expect(provisioning.tenantMemberships.size).toBe(3);
    expect(provisioning.companyMemberships.size).toBe(3);
    const roles = [...provisioning.companyMemberships.values()].map((membership) => membership.role).sort();
    expect(roles).toEqual(['company_owner', 'company_owner', 'operator']);

    const tenantA = await provisioning.findTenantBySlug('e2e-empresa-a');
    const tenantB = await provisioning.findTenantBySlug('e2e-empresa-b');
    expect(tenantA?.id).toBeDefined();
    expect(tenantA?.id).not.toBe(tenantB?.id);
  });

  it('F0-D6e: assinatura de seed com período vencido (ou começado há mais de um ano) renova a partir de agora', async () => {
    const provisioning = new InMemoryBillingProvisioningRepository();
    const credentials = new CredentialsService(new InMemoryCredentialRepository());
    const billing = new InMemoryBillingRepository({ plans: [] });
    await new SeedBillingPlansUseCase(billing, ConfigService.fromEnv(validEnv()).env).execute();
    const { file } = loadOrCreateCredentialFile(tempFile());
    const passwords = Object.fromEntries(Object.entries(file.usuarios).map(([key, value]) => [key, value.senha]));
    await seedTestCompanies({ provisioning, credentials, billing, passwords });
    const tenantA = (await provisioning.findTenantBySlug('e2e-empresa-a'))!;
    const companyA = (await provisioning.findCompanyBySlug(tenantA.id, 'e2e-empresa-a'))!;
    const current = (await billing.getActiveSubscription({ tenantId: tenantA.id, companyId: companyA.id }))!;
    const twoYearsAgo = new Date(Date.now() - 2 * 365 * 24 * 60 * 60 * 1000);
    await billing.saveSubscription({ ...current, currentPeriodStart: twoYearsAgo.toISOString(), currentPeriodEnd: new Date(twoYearsAgo.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString() });

    await seedTestCompanies({ provisioning, credentials, billing, passwords });

    const renewed = (await billing.getActiveSubscription({ tenantId: tenantA.id, companyId: companyA.id }))!;
    // F0-D6f (DeepSeek D6e): renova a mesma assinatura (não cria outra).
    expect(renewed.id).toBe(current.id);
    expect(Date.parse(renewed.currentPeriodEnd!)).toBeGreaterThan(Date.now() + 300 * 24 * 60 * 60 * 1000);
    expect(Date.parse(renewed.currentPeriodStart!)).toBeGreaterThan(Date.now() - 60_000);
  });

  it('troca o hash só quando a senha do arquivo não confere', async () => {
    const provisioning = new InMemoryBillingProvisioningRepository();
    const credentials = new CredentialsService(new InMemoryCredentialRepository());
    const billing = new InMemoryBillingRepository({ plans: [] });
    await new SeedBillingPlansUseCase(billing, ConfigService.fromEnv(validEnv()).env).execute();
    const { file } = loadOrCreateCredentialFile(tempFile());
    const passwords = Object.fromEntries(Object.entries(file.usuarios).map(([key, value]) => [key, value.senha]));

    await seedTestCompanies({ provisioning, credentials, billing, passwords });
    const rotated = await seedTestCompanies({
      provisioning,
      credentials,
      billing,
      passwords: { ...passwords, 'dono-b': `${passwords['dono-b']}-nova` },
    });

    expect(rotated.companies[1]?.users[0]).toMatchObject({ key: 'dono-b', password: 'rotated' });
    expect(rotated.companies[0]?.users.map((user) => user.password)).toEqual(['unchanged', 'unchanged']);
  });

  it('só cria e-mails e slugs operacionais de teste', () => {
    for (const company of SEED_EMPRESAS) {
      expect(company.tenantSlug).toMatch(/^e2e-/u);
      expect(company.companySlug).toMatch(/^e2e-/u);
      for (const user of company.users) expect(user.email).toMatch(/^e2e\+[a-z0-9-]+@dz23\.com\.br$/u);
    }
  });
});

describe('travas do seed de empresas de teste', () => {
  it('aceita só banco no próprio computador', () => {
    for (const url of ['postgres://u@127.0.0.1:55433/dz23', 'postgres://u@localhost:55433/dz23', 'postgres://u@[::1]:5432/dz23']) {
      expect(() => assertLocalDatabaseUrl(url)).not.toThrow();
    }
    for (const url of ['postgres://u@db.gwxejzommonyqdrbwaxr.supabase.co:5432/postgres', 'postgres://u@203.0.113.10:5432/dz23', 'postgres://u@10.0.0.5/dz23', 'nao-e-url', '']) {
      expect(() => assertLocalDatabaseUrl(url)).toThrowError(/SEED_EMPRESAS_DATABASE_NOT_LOCAL/u);
    }
  });

  it('recusa rodar quando o DATABASE_URL não é local, mesmo fora de produção', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-seed-'));
    tempDirs.push(dir);
    const code = await runSeedEmpresasTesteCommand({
      NODE_ENV: 'development',
      SEED_EMPRESAS_CREDENCIAIS: join(dir, 'u.local'),
      DATABASE_URL: 'postgres://u:placeholder@db.exemplo-remoto.com:5432/dz23',
    });
    expect(code).toBe(1);
  });

  it('arquivo de senhas corrompido não expõe trecho do conteúdo no erro', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dz23-seed-'));
    tempDirs.push(dir);
    const path = join(dir, 'u.local');
    writeFileSync(path, 'segredo-que-nao-pode-vazar-123', 'utf8');
    expect(() => loadOrCreateCredentialFile(path)).toThrowError(/^SEED_EMPRESAS_CREDENCIAIS_INVALID$/u);
    try { loadOrCreateCredentialFile(path); } catch (error) {
      expect(String((error as Error).message)).not.toContain('segredo');
    }
  });
});
