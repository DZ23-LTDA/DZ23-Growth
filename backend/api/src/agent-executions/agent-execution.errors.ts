export class AgentExecutionError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'AgentExecutionError';
  }
}

/** O registro que a ferramenta tocaria não existe, é de outra empresa ou está fora do alcance de quem pede: a mesma resposta. */
export const toolRecordNotFound = () => new AgentExecutionError('AGENT_TOOL_DEAL_NOT_FOUND', 'A oportunidade não foi encontrada nesta empresa.', 404);
