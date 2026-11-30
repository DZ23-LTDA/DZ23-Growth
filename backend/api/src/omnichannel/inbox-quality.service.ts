export type InboxQualitySample = {
  channel: string; queueId: string; teamId?: string; agentId?: string; resolvedBy?: 'human' | 'sofia';
  createdAt: Date; firstRespondedAt?: Date; resolvedAt?: Date; slaBreached?: boolean; reopened?: boolean; transferred?: boolean;
  survey?: { kind: 'csat' | 'nps'; score: number; submittedAt: Date };
};

export type InboxQualityReport = {
  volume: number; resolved: number; firstResponseAverageMinutes?: number; resolutionAverageMinutes?: number;
  slaBreaches: number; reopened: number; transferred: number; csatAverage?: number; nps?: number;
  byChannel: Record<string, { volume: number; resolved: number; sofiaResolved: number }>;
};

export class InboxQualityService {
  report(samples: readonly InboxQualitySample[]): InboxQualityReport {
    const firstResponse = samples.flatMap((value) => value.firstRespondedAt ? [minutes(value.createdAt, value.firstRespondedAt)] : []);
    const resolution = samples.flatMap((value) => value.resolvedAt ? [minutes(value.createdAt, value.resolvedAt)] : []);
    const csat = samples.flatMap((value) => value.survey?.kind === 'csat' && validSurvey(value.survey) ? [value.survey.score] : []);
    const nps = samples.flatMap((value) => value.survey?.kind === 'nps' && validSurvey(value.survey) ? [value.survey.score] : []);
    const byChannel: InboxQualityReport['byChannel'] = {};
    for (const value of samples) {
      const bucket = byChannel[value.channel] ??= { volume: 0, resolved: 0, sofiaResolved: 0 };
      bucket.volume++;
      if (value.resolvedAt) bucket.resolved++;
      if (value.resolvedAt && value.resolvedBy === 'sofia') bucket.sofiaResolved++;
    }
    return { volume: samples.length, resolved: resolution.length,
      ...(firstResponse.length ? { firstResponseAverageMinutes: average(firstResponse) } : {}),
      ...(resolution.length ? { resolutionAverageMinutes: average(resolution) } : {}),
      slaBreaches: samples.filter((value) => value.slaBreached).length,
      reopened: samples.filter((value) => value.reopened).length, transferred: samples.filter((value) => value.transferred).length,
      ...(csat.length ? { csatAverage: average(csat) } : {}), ...(nps.length ? { nps: calculateNps(nps) } : {}), byChannel };
  }
}

function minutes(start: Date, end: Date) { return Math.max(0, (end.getTime() - start.getTime()) / 60_000); }
function average(values: readonly number[]) { return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length * 100) / 100; }
function validSurvey(survey: NonNullable<InboxQualitySample['survey']>) { return survey.kind === 'csat' ? survey.score >= 1 && survey.score <= 5 : survey.score >= 0 && survey.score <= 10; }
function calculateNps(values: readonly number[]) {
  const promoters = values.filter((score) => score >= 9).length;
  const detractors = values.filter((score) => score <= 6).length;
  return Math.round(((promoters - detractors) / values.length) * 100);
}
