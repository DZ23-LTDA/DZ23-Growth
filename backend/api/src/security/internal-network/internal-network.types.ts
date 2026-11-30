export type TrustedProxyConfig = {
  trustProxyHeaders: boolean;
  trustedProxyCidrs: string[];
};

export type InternalNetworkPolicyConfig = TrustedProxyConfig & {
  environment: 'development' | 'test' | 'production';
  allowedIps: string[];
  allowedCidrs: string[];
  explicitAllowlistConfigured: boolean;
};

export type InternalNetworkSource = {
  ip: string;
  remoteIp: string;
  trustedProxy: boolean;
  forwardedForUsed: boolean;
};

export type InternalNetworkErrorCode =
  | 'INTERNAL_NETWORK_FORBIDDEN'
  | 'INTERNAL_NETWORK_INVALID_IP'
  | 'INTERNAL_NETWORK_UNTRUSTED_PROXY';

export type InternalNetworkValidationResult = {
  valid: boolean;
  source?: InternalNetworkSource;
  errorCode?: InternalNetworkErrorCode;
};
