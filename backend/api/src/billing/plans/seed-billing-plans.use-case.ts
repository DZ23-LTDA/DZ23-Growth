import { createBillingPlanFeatures, createBillingPlansFromEnv } from './billing-plan.catalog.js';

import type { AppEnv } from '../../config/env.js';
import type { BillingRepository } from '../repositories/index.js';

export type SeedBillingPlansResult = {
  plansUpserted: number;
  featuresUpserted: number;
  planCodes: string[];
};

export class SeedBillingPlansUseCase {
  constructor(
    private readonly repository: BillingRepository,
    private readonly env: AppEnv,
  ) {}

  async execute(): Promise<SeedBillingPlansResult> {
    let plansUpserted = 0;
    let featuresUpserted = 0;
    const planCodes: string[] = [];

    for (const plan of createBillingPlansFromEnv(this.env)) {
      const savedPlan = await this.repository.upsertPlan(plan);
      plansUpserted += 1;
      planCodes.push(savedPlan.code);

      for (const feature of createBillingPlanFeatures(savedPlan)) {
        await this.repository.upsertPlanFeature(feature);
        featuresUpserted += 1;
      }
    }

    return {
      plansUpserted,
      featuresUpserted,
      planCodes,
    };
  }
}
