export type SeedStatus = {
  enabled: false;
  seeds: [];
};

export class SeedEngine {
  status(): SeedStatus {
    return {
      enabled: false,
      seeds: [],
    };
  }

  async run(): Promise<SeedStatus> {
    return this.status();
  }
}
