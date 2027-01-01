import { emptySettings, loadEnv } from './env.js';

import type { AppEnv } from './env.js';

export class ConfigService {
  private constructor(private readonly values: AppEnv, /** Definidas e vazias: valeu o padrão, e app.ts avisa no log. */ readonly emptySettings: readonly string[]) {}

  static fromEnv(source?: NodeJS.ProcessEnv): ConfigService {
    return new ConfigService(loadEnv(source), emptySettings(source));
  }

  get env(): AppEnv {
    return this.values;
  }

  get<K extends keyof AppEnv>(key: K): AppEnv[K] {
    return this.values[key];
  }
}
