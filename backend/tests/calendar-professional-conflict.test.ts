import { describe, expect, it } from 'vitest';

import { calendarAppointmentsConflict } from '../api/src/routes/workspace-records/workspace-records.handlers.js';
import { validateWorkspaceDomainRecord } from '../api/src/workspace-records/workspace-records.validation.js';

const base = {
  title: 'Corte masculino',
  professional: 'Lucas',
  professionalId: 'member-lucas',
  startAt: '2026-07-29T12:00:00.000Z',
  durationMin: 30,
  status: 'agendado',
  type: 'servico',
  origin: 'manual',
};

describe('calendar professional availability', () => {
  it('validates a bounded, identified appointment', () => {
    expect(validateWorkspaceDomainRecord('calendar', base, 'create')).toEqual(base);
    expect(() => validateWorkspaceDomainRecord('calendar', { ...base, professionalId: undefined }, 'create')).toThrow();
  });

  it('rejects overlap but permits adjacent, canceled and other-professional slots', () => {
    const existing = { ...base, id: 'appointment-1' };
    expect(calendarAppointmentsConflict({ ...base, startAt: '2026-07-29T12:15:00.000Z' }, existing)).toBe(true);
    expect(calendarAppointmentsConflict({ ...base, startAt: '2026-07-29T12:30:00.000Z' }, existing)).toBe(false);
    expect(calendarAppointmentsConflict({ ...base, startAt: '2026-07-29T12:15:00.000Z', status: 'cancelado' }, existing)).toBe(false);
    expect(calendarAppointmentsConflict({ ...base, startAt: '2026-07-29T12:15:00.000Z', status: 'faltou' }, existing)).toBe(false);
    expect(calendarAppointmentsConflict({ ...base, startAt: '2026-07-29T12:15:00.000Z', professionalId: 'member-ana' }, existing)).toBe(false);
  });
});
