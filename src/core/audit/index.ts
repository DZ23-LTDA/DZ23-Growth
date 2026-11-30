export interface AuditEvent {
  actor: string;
  action: string;
  target?: string;
  meta?: Record<string, unknown>;
  at: string;
}

const auditBuffer: AuditEvent[] = [];

export function logEvent(event: Omit<AuditEvent, "at">): void {
  auditBuffer.push({ ...event, at: new Date().toISOString() });
  if (auditBuffer.length > 200) auditBuffer.splice(0, auditBuffer.length - 200);
}

export function getAuditBuffer(): readonly AuditEvent[] {
  return auditBuffer.slice();
}
