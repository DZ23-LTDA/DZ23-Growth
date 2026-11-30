export type StorageModule = 'documents' | 'avatars' | 'logos' | 'contracts' | 'attachments';

export type UploadPolicy = {
  module: StorageModule;
  maxSizeBytes: number;
  allowedMimeTypes: readonly string[];
  allowedExtensionsByMime: Readonly<Record<string, readonly string[]>>;
  requireExtension: boolean;
};

const documentMimeTypes = {
  'application/pdf': ['pdf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'text/csv': ['csv'],
} as const;

const imageMimeTypes = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
} as const;

export const uploadPolicies: Readonly<Record<StorageModule, UploadPolicy>> = {
  documents: {
    module: 'documents',
    maxSizeBytes: 25 * 1024 * 1024,
    allowedMimeTypes: Object.keys(documentMimeTypes),
    allowedExtensionsByMime: documentMimeTypes,
    requireExtension: true,
  },
  avatars: {
    module: 'avatars',
    maxSizeBytes: 2 * 1024 * 1024,
    allowedMimeTypes: Object.keys(imageMimeTypes),
    allowedExtensionsByMime: imageMimeTypes,
    requireExtension: true,
  },
  logos: {
    module: 'logos',
    maxSizeBytes: 2 * 1024 * 1024,
    allowedMimeTypes: Object.keys(imageMimeTypes),
    allowedExtensionsByMime: imageMimeTypes,
    requireExtension: true,
  },
  contracts: {
    module: 'contracts',
    maxSizeBytes: 25 * 1024 * 1024,
    allowedMimeTypes: ['application/pdf'],
    allowedExtensionsByMime: {
      'application/pdf': ['pdf'],
    },
    requireExtension: true,
  },
  attachments: {
    module: 'attachments',
    maxSizeBytes: 15 * 1024 * 1024,
    allowedMimeTypes: [
      'application/pdf',
      ...Object.keys(imageMimeTypes),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/csv',
    ],
    allowedExtensionsByMime: {
      'application/pdf': ['pdf'],
      ...imageMimeTypes,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
      'text/csv': ['csv'],
    },
    requireExtension: true,
  },
};

export const dangerousExtensions = new Set(['exe', 'bat', 'cmd', 'sh', 'php', 'js', 'html', 'svg']);
export const dangerousMimeTypes = new Set(['application/x-msdownload']);

export function getUploadPolicy(module: StorageModule): UploadPolicy {
  return uploadPolicies[module];
}
