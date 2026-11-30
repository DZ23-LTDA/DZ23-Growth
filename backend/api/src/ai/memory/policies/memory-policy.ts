import type { AiMemoryMetadata } from '../documents/ai-memory.types.js';

export type AiMemoryModule =
  | 'customers'
  | 'conversations'
  | 'documents'
  | 'contracts'
  | 'products'
  | 'services'
  | 'appointments'
  | 'financial'
  | 'support';

export type AiMemorySensitivity = 'public' | 'internal' | 'confidential' | 'restricted';

export type AiMemoryPolicy = {
  module: AiMemoryModule;
  defaultSensitivity: AiMemorySensitivity;
  requiresSourceObjectKey: boolean;
  requiresMetadataOrigin: boolean;
  redactContentBeforeIndex: boolean;
};

export type AiMemoryPolicyValidationInput = {
  module: string;
  sensitivity?: AiMemorySensitivity;
  allowRestricted?: boolean;
  metadata?: AiMemoryMetadata;
};

export type AiMemoryPolicyValidationResult =
  | {
    allowed: true;
    module: AiMemoryModule;
    sensitivity: AiMemorySensitivity;
    policy: AiMemoryPolicy;
  }
  | {
    allowed: false;
    code: 'AI_MEMORY_MODULE_NOT_ALLOWED' | 'AI_MEMORY_RESTRICTED_DENIED' | 'AI_MEMORY_METADATA_REQUIRED';
    reason: string;
  };

export const aiMemoryPolicies: Readonly<Record<AiMemoryModule, AiMemoryPolicy>> = {
  customers: {
    module: 'customers',
    defaultSensitivity: 'confidential',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
  conversations: {
    module: 'conversations',
    defaultSensitivity: 'confidential',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: true,
  },
  documents: {
    module: 'documents',
    defaultSensitivity: 'internal',
    requiresSourceObjectKey: true,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
  contracts: {
    module: 'contracts',
    defaultSensitivity: 'confidential',
    requiresSourceObjectKey: true,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
  products: {
    module: 'products',
    defaultSensitivity: 'internal',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
  services: {
    module: 'services',
    defaultSensitivity: 'internal',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
  appointments: {
    module: 'appointments',
    defaultSensitivity: 'confidential',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
  financial: {
    module: 'financial',
    defaultSensitivity: 'restricted',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: true,
    redactContentBeforeIndex: false,
  },
  support: {
    module: 'support',
    defaultSensitivity: 'internal',
    requiresSourceObjectKey: false,
    requiresMetadataOrigin: false,
    redactContentBeforeIndex: false,
  },
};

export function validateAiMemoryPolicy(input: AiMemoryPolicyValidationInput): AiMemoryPolicyValidationResult {
  if (!isAiMemoryModule(input.module)) {
    return {
      allowed: false,
      code: 'AI_MEMORY_MODULE_NOT_ALLOWED',
      reason: 'AI memory module is not allowed.',
    };
  }

  const policy = aiMemoryPolicies[input.module];
  const sensitivity = input.sensitivity ?? policy.defaultSensitivity;

  if (sensitivity === 'restricted' && input.allowRestricted !== true) {
    return {
      allowed: false,
      code: 'AI_MEMORY_RESTRICTED_DENIED',
      reason: 'Restricted AI memory requires explicit allow flag.',
    };
  }

  if (policy.requiresMetadataOrigin && !input.metadata?.origin) {
    return {
      allowed: false,
      code: 'AI_MEMORY_METADATA_REQUIRED',
      reason: 'AI memory module requires metadata origin.',
    };
  }

  if (policy.requiresSourceObjectKey && !input.metadata?.sourceObjectKey) {
    return {
      allowed: false,
      code: 'AI_MEMORY_METADATA_REQUIRED',
      reason: 'AI memory module requires sourceObjectKey.',
    };
  }

  return {
    allowed: true,
    module: input.module,
    sensitivity,
    policy,
  };
}

export function isAiMemoryModule(module: string): module is AiMemoryModule {
  return Object.hasOwn(aiMemoryPolicies, module);
}
