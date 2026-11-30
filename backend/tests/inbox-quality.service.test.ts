import { describe, expect, it } from 'vitest';
import { InboxQualityService } from '../api/src/omnichannel/index.js';

const date = (minute: number) => new Date(`2026-09-09T09:${String(minute).padStart(2, '0')}:00Z`);
describe('canonical Inbox quality reporting', () => {
  it('derives operational, channel, human/Sofia, CSAT and NPS metrics from real samples', () => {
    const report = new InboxQualityService().report([
      { channel: 'web_chat', queueId: 'q1', createdAt: date(0), firstRespondedAt: date(2), resolvedAt: date(10), resolvedBy: 'sofia', survey: { kind: 'csat', score: 5, submittedAt: date(11) } },
      { channel: 'web_chat', queueId: 'q1', createdAt: date(0), firstRespondedAt: date(4), resolvedAt: date(20), resolvedBy: 'human', reopened: true, transferred: true, slaBreached: true, survey: { kind: 'csat', score: 3, submittedAt: date(21) } },
      { channel: 'evolution', queueId: 'q2', createdAt: date(0), survey: { kind: 'nps', score: 10, submittedAt: date(5) } },
      { channel: 'evolution', queueId: 'q2', createdAt: date(0), survey: { kind: 'nps', score: 4, submittedAt: date(5) } },
    ]);
    expect(report).toMatchObject({ volume: 4, resolved: 2, firstResponseAverageMinutes: 3, resolutionAverageMinutes: 15,
      slaBreaches: 1, reopened: 1, transferred: 1, csatAverage: 4, nps: 0,
      byChannel: { web_chat: { volume: 2, resolved: 2, sofiaResolved: 1 }, evolution: { volume: 2, resolved: 0, sofiaResolved: 0 } } });
  });

  it('does not invent survey or timing metrics when no evidence exists', () => {
    expect(new InboxQualityService().report([{ channel: 'evolution', queueId: 'q1', createdAt: date(0) }]))
      .toEqual({ volume: 1, resolved: 0, slaBreaches: 0, reopened: 0, transferred: 0, byChannel: { evolution: { volume: 1, resolved: 0, sofiaResolved: 0 } } });
  });

  it('ignores invalid survey scores rather than distorting quality metrics', () => {
    const report = new InboxQualityService().report([{ channel: 'evolution', queueId: 'q1', createdAt: date(0), survey: { kind: 'nps', score: 99, submittedAt: date(1) } }]);
    expect(report).not.toHaveProperty('nps');
  });
});
