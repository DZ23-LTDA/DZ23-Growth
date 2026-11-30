export type BusinessUnitStatus = 'ACTIVE' | 'INACTIVE';

export type BusinessUnit = {
  id: string;
  tenantId: string;
  companyId: string;
  code: string;
  name: string;
  status: BusinessUnitStatus;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

export type BusinessUnitScope = { tenantId: string; companyId: string };

export type CreateBusinessUnitInput = BusinessUnitScope & {
  code: string;
  name: string;
  actorId: string;
};

export class BusinessUnitError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'BusinessUnitError';
  }
}
