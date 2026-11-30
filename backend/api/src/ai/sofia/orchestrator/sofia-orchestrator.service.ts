import type {
  SofiaChannelProvider,
  SofiaChannelRoute,
  SofiaConversationDirection,
  SofiaConversationLog,
  SofiaConversationLogInput,
  SofiaHumanQueueInput,
  SofiaHumanQueueItem,
  SofiaManagedRouteInput,
  SofiaOrchestratorHealth,
  SofiaOrchestratorRepository,
} from './sofia-orchestrator.types.js';

export type SofiaOrchestratorServiceOptions = {
  routeCacheTtlMs?: number;
};

type RouteCacheEntry = {
  route: SofiaChannelRoute | undefined;
  expiresAt: number;
};

export class SofiaOrchestratorService {
  private repository: SofiaOrchestratorRepository | undefined;
  private readonly routeCache = new Map<string, RouteCacheEntry>();
  private readonly routeCacheTtlMs: number;

  constructor(
    private readonly repositoryFactory: { create(): Promise<SofiaOrchestratorRepository>; health(): Promise<SofiaOrchestratorHealth> },
    options: SofiaOrchestratorServiceOptions = {},
  ) {
    this.routeCacheTtlMs = options.routeCacheTtlMs ?? 60_000;
  }

  async resolveRoute(provider: SofiaChannelProvider, channelKey: string): Promise<SofiaChannelRoute | undefined> {
    const key = this.routeKey(provider, channelKey);
    const cached = this.routeCache.get(key);

    if (cached && cached.expiresAt > Date.now()) {
      return cached.route;
    }

    const route = await (await this.getRepository()).resolveRoute(provider, channelKey);
    this.routeCache.set(key, { route, expiresAt: Date.now() + this.routeCacheTtlMs });

    return route;
  }

  async resolveRouteForScope(provider: SofiaChannelProvider, channelKey: string, tenantId: string, companyId: string): Promise<SofiaChannelRoute | undefined> {
    return (await this.getRepository()).resolveRouteForScope(provider, channelKey, tenantId, companyId);
  }

  async saveManagedRoute(input: SofiaManagedRouteInput): Promise<SofiaChannelRoute> {
    const route = await (await this.getRepository()).saveManagedRoute(input);
    this.routeCache.delete(this.routeKey(input.provider, input.channelKey));
    return route;
  }

  async hasConversationLog(messageId: string, direction: SofiaConversationDirection | undefined, tenantId: string): Promise<boolean> {
    return (await this.getRepository()).hasConversationLog(messageId, direction, tenantId);
  }

  async logConversation(input: SofiaConversationLogInput): Promise<SofiaConversationLog> {
    return (await this.getRepository()).logConversation(input);
  }

  async enqueueHuman(input: SofiaHumanQueueInput): Promise<SofiaHumanQueueItem> {
    return (await this.getRepository()).enqueueHuman(input);
  }

  async health(): Promise<SofiaOrchestratorHealth> {
    return this.repository ? this.repository.health() : this.repositoryFactory.health();
  }

  async shutdown(): Promise<void> {
    await this.repository?.shutdown();
    this.repository = undefined;
    this.routeCache.clear();
  }

  private async getRepository(): Promise<SofiaOrchestratorRepository> {
    if (!this.repository) {
      this.repository = await this.repositoryFactory.create();
    }

    return this.repository;
  }

  private routeKey(provider: SofiaChannelProvider, channelKey: string): string {
    return `${provider}:${channelKey}`;
  }
}
