import type { CompaniesService } from '../companies/index.js';
import type { CompanySettingsService } from '../companies/index.js';
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyInstance {
    companies: CompaniesService;
    companySettings: CompanySettingsService;
  }
}

export async function registerCompaniesPlugin(
  app: FastifyInstance,
  companies: CompaniesService,
  companySettings: CompanySettingsService,
): Promise<void> {
  app.decorate('companies', companies);
  app.decorate('companySettings', companySettings);
}
