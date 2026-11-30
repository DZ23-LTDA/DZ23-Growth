import { AgentExecutionError } from './agent-execution.errors.js';

import type { AgentToolDefinition } from './agent-tool.types.js';

export class AgentToolRegistry {
  private readonly definitions = new Map<string, AgentToolDefinition>();

  register<TInput, TOutput>(definition: AgentToolDefinition<TInput, TOutput>): void {
    if (this.definitions.has(definition.name)) {
      throw new Error(`Duplicate agent tool: ${definition.name}`);
    }
    this.definitions.set(definition.name, definition as AgentToolDefinition);
  }

  get(name: string): AgentToolDefinition {
    const definition = this.definitions.get(name);
    if (!definition) {
      throw new AgentExecutionError('AGENT_TOOL_UNKNOWN', 'A ferramenta solicitada não existe.', 404);
    }
    return definition;
  }

  list(): Array<Omit<AgentToolDefinition, 'inputSchema' | 'outputSchema' | 'execute' | 'explain'>> {
    return [...this.definitions.values()].map(({ inputSchema: _input, outputSchema: _output, execute: _execute, explain: _explain, ...publicDefinition }) => publicDefinition);
  }
}
