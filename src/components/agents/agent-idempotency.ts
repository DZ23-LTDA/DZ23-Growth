export function createAgentToolIdempotencyKey(agentId: string, toolName: string): string {
  const safeToolName = toolName.replace(/[^A-Za-z0-9:_-]/gu, "_");
  return `${agentId}:${safeToolName}:${crypto.randomUUID()}`;
}
