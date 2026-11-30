export { AnalyticsService, resolveDistinctId, type AnalyticsLogger } from './analytics.service.js';
export { createAnalytics, type AnalyticsSetup } from './analytics.factory.js';
export { NoopAnalyticsProvider } from './noop.provider.js';
export { PostHogAnalyticsProvider, looksLikeIngestionKey } from './posthog.provider.js';
export {
  ANALYTICS_TAXONOMY,
  analyticsEventDefinition,
  clientRequiredEvents,
  serverObservableEvents,
  type AnalyticsEventDefinition,
  type AnalyticsEventName,
  type AnalyticsFunnelStage,
  type AnalyticsObservability,
} from './analytics.taxonomy.js';
export type {
  AnalyticsDelivery,
  AnalyticsEvent,
  AnalyticsIdentity,
  AnalyticsProvider,
  AnalyticsPropertyValue,
} from './analytics.types.js';
