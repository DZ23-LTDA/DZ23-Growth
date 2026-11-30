export type UsageCounter = {
  id: string;
  tenantId: string;
  companyId: string;
  featureKey: string;
  periodStart: string;
  periodEnd: string;
  quantity: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};
