import { loadEnv } from './env.js';

import type { AppEnv } from './env.js';

export class ConfigService {
  private constructor(private readonly values: AppEnv) {}

  static fromEnv(source?: NodeJS.ProcessEnv): ConfigService {
    return new ConfigService(loadEnv(source));
  }

  get env(): AppEnv {
    return this.values;
  }

  get<K extends keyof AppEnv>(key: K): AppEnv[K] {
    return this.values[key];
  }
}
