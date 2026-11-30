import { randomUUID } from 'node:crypto';

import { sanitizeFilename } from './filename.js';

const safeSegmentPattern = /^[a-zA-Z0-9_-]+$/;

export type ObjectKeyInput = {
  tenantId: string;
  companyId: string;
  module: string;
  filename: string;
  date?: Date;
  uuid?: string;
};

export class ObjectKeyBuilder {
  build(input: ObjectKeyInput): string {
    const tenantId = this.safeSegment('tenantId', input.tenantId);
    const companyId = this.safeSegment('companyId', input.companyId);
    const module = this.safeSegment('module', input.module);
    const date = input.date ?? new Date();
    const year = String(date.getUTCFullYear());
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const id = input.uuid ?? randomUUID();
    const filename = sanitizeFilename(input.filename);

    return `tenants/${tenantId}/companies/${companyId}/${module}/${year}/${month}/${id}-${filename}`;
  }

  private safeSegment(name: string, value: string): string {
    const segment = value.trim();

    if (!safeSegmentPattern.test(segment)) {
      throw new Error(`${name} must contain only letters, numbers, underscores or hyphens.`);
    }

    return segment;
  }
}
