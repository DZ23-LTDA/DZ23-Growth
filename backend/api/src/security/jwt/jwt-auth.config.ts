import type { ConfigService } from '../../config/config.service.js';
import type { JwtAuthConfig } from './jwt-auth.types.js';

export function createJwtAuthConfig(config: ConfigService): JwtAuthConfig {
  return {
    issuer: config.get('JWT_ISSUER'),
    audience: config.get('JWT_AUDIENCE'),
    allowedAlgorithms: config.get('JWT_ALLOWED_ALGORITHMS'),
    clockToleranceSeconds: config.get('JWT_CLOCK_TOLERANCE_SECONDS'),
    secret: config.get('JWT_SECRET'),
  };
}
