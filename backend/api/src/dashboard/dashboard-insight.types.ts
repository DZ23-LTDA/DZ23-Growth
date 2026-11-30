import type { DashboardMetricKey, DashboardResource } from './dashboard.types.js';

export type DashboardInsightStatus = 'available' | 'unavailable';

export type DashboardInsightReasonCode =
  /** No LLM provider is configured or every configured provider failed. */
  | 'SOFIA_LLM_UNAVAILABLE'
  /** The model answered with something that is not the agreed JSON contract. */
  | 'SOFIA_OUTPUT_INVALID'
  /** The model cited a number or a link that the dashboard payload does not contain. */
  | 'SOFIA_OUTPUT_UNGROUNDED'
  /** Every dataset the actor may read is unavailable, so there is nothing to summarise. */
  | 'DASHBOARD_DATA_UNAVAILABLE';

export type DashboardInsightAction = {
  label: string;
  href: string;
};

export type DashboardInsight = {
  contractVersion: '2026-08-22';
  status: DashboardInsightStatus;
  reasonCode?: DashboardInsightReasonCode;
  /** Executive sentence. Null whenever status is unavailable. */
  headline: string | null;
  highlights: string[];
  risks: string[];
  suggestedActions: DashboardInsightAction[];
  basedOn: {
    metrics: DashboardMetricKey[];
    unavailableDatasets: DashboardResource[];
    period: { from: string; to: string; timezone: string };
    summaryGeneratedAt: string;
  };
  provider: string | null;
  model: string | null;
  generatedAt: string;
};
