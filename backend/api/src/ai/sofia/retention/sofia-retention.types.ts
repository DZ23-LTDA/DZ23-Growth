import type { AiMemorySensitivity } from '../../memory/index.js';

export type SofiaRetentionRule = {
  sensitivity: AiMemorySensitivity;
  retentionDays: number;
};

export type SofiaRetentionPolicy = {
  defaultRules: Readonly<Record<AiMemorySensitivity, SofiaRetentionRule>>;
};

export const sofiaRetentionPolicy: SofiaRetentionPolicy = {
  defaultRules: {
    public: {
      sensitivity: 'public',
      retentionDays: 365,
    },
    internal: {
      sensitivity: 'internal',
      retentionDays: 365,
    },
    confidential: {
      sensitivity: 'confidential',
      retentionDays: 180,
    },
    restricted: {
      sensitivity: 'restricted',
      retentionDays: 90,
    },
  },
};

export function retentionDaysForSensitivity(sensitivity: AiMemorySensitivity = 'internal'): number {
  return sofiaRetentionPolicy.defaultRules[sensitivity].retentionDays;
}
