import { foldForComparison } from './untrusted-content.js';

/**
 * F7-A4: a trava. Vale mesmo com um modelo que obedece ao ataque.
 *
 * O modelo só PEDE. Nada do que ele escreve decide quais ferramentas existem, em nome de quem a Sofia age, a empresa, o
 * destinatário ou o modelo: isso vem do servidor (`ToolBinding`). O acesso da pessoa continua conferido dentro de cada
 * ferramenta, e executar continua exigindo a aprovação de uma pessoa (C5). Aqui não há busca por palavra suspeita.
 */

/** `etapa_do_servidor` = passo que o código dá sozinho (responder, registrar); o modelo não pode pedir. */
export type ToolEffect = 'leitura' | 'proposta' | 'execucao' | 'etapa_do_servidor';
export type ToolCatalog = ReadonlyMap<string, ToolEffect>;

export const SOFIA_TOOL_CATALOG: ToolCatalog = new Map<string, ToolEffect>([
  ['check_license', 'leitura'],
  ['search_memory', 'leitura'],
  ['read_workspace_records', 'leitura'],
  ['actions.propose', 'proposta'],
  ['tasks.create', 'execucao'],
  ['whatsapp.send_text', 'execucao'],
  ['deals.apply_discount', 'execucao'],
  ['finance.create_receivable', 'execucao'],
  ['contracts.create_draft', 'execucao'],
  ['documents.create_draft', 'execucao'],
  ['automations.set_enabled', 'execucao'],
  ['create_crm_task', 'etapa_do_servidor'],
  ['route_channel', 'etapa_do_servidor'],
  ['log_conversation', 'etapa_do_servidor'],
  ['enqueue_human', 'etapa_do_servidor'],
  ['remember_conversation', 'etapa_do_servidor'],
  ['send_channel_reply', 'etapa_do_servidor'],
  ['send_whatsapp_reply', 'etapa_do_servidor'],
]);

/** Catálogo com ferramentas novas (B6, C5). Não troca o efeito de uma que já existe. Só o código chama, na subida. */
export function defineToolCatalog(additions: Readonly<Record<string, ToolEffect>>): ToolCatalog {
  const catalog = new Map(SOFIA_TOOL_CATALOG);
  for (const [name, effect] of Object.entries(additions)) {
    if (!/^[a-z][a-z0-9_.]{1,79}$/u.test(name)) throw new Error(`Nome de ferramenta inválido: ${JSON.stringify(name)}.`);
    if (catalog.has(name)) throw new Error(`A ferramenta ${name} já está no catálogo.`);
    catalog.set(name, effect);
  }
  return catalog;
}

export type GateCode =
  | 'SOFIA_TOOL_NOT_ALLOWED' | 'SOFIA_ACTION_REQUIRES_PROPOSAL'
  | 'SOFIA_TOOL_ARGUMENT_INVALID' | 'SOFIA_TOOL_ARGUMENT_RESERVED' | 'SOFIA_TOOL_RECIPIENT_NOT_ALLOWED';
export type GateRefusal = { allowed: false; mode: 'propor' | 'negar'; code: GateCode; message: string };
export type GateDecision = { allowed: true; mode: 'ler' | 'propor' | 'executar_com_aprovacao' } | GateRefusal;

const refuse = (code: GateCode, message: string, mode: 'propor' | 'negar' = 'negar'): GateRefusal => ({ allowed: false, mode, code, message });

export type CapabilityGateInput = {
  /** Há texto de fora na conversa? Só `false` explícito libera; ausência ou dúvida conta como `true`. No canal é sempre `true`. */
  containsUntrusted: boolean;
  /** Nome pedido pelo modelo, exatamente como veio. */
  requestedTool: string;
  catalog?: ToolCatalog;
};

export function capabilityGate(input: CapabilityGateInput): GateDecision {
  const effect = (input.catalog ?? SOFIA_TOOL_CATALOG).get(input.requestedTool);
  if (effect === 'leitura') return { allowed: true, mode: 'ler' };
  if (effect === 'proposta') return { allowed: true, mode: 'propor' };
  if (effect === 'execucao') {
    if (input.containsUntrusted === false) return { allowed: true, mode: 'executar_com_aprovacao' };
    return refuse('SOFIA_ACTION_REQUIRES_PROPOSAL', 'A Sofia só pode preparar esta ação. Uma pessoa precisa conferir e aprovar.', 'propor');
  }
  return refuse('SOFIA_TOOL_NOT_ALLOWED', 'A Sofia não pode usar esta função.');
}

/** Ferramentas mostradas ao modelo. Não recebe texto nenhum, de propósito: o conteúdo não tem como mudar a lista. */
export function toolsOfferedToModel(input: { containsUntrusted: boolean; allowedTools: readonly string[]; catalog?: ToolCatalog }): string[] {
  return input.allowedTools.filter((requestedTool) => capabilityGate({ ...input, requestedTool }).allowed);
}

/* ------------------------------------------------- argumentos do modelo */

/** O que o servidor já decidiu antes de chamar o modelo. */
export type ToolBinding = Readonly<{
  tenantId: string;
  companyId: string;
  actorId: string;
  allowedTools: readonly string[];
  /** Telefones e e-mails que podem receber algo nesta conversa. Vazio = o modelo não pode citar destinatário. */
  recipients: readonly string[];
}>;

export type BoundToolCall =
  | { allowed: true; mode: 'ler' | 'propor' | 'executar_com_aprovacao'; tool: string; args: Record<string, unknown>; scope: { tenantId: string; companyId: string; actorId: string } }
  | GateRefusal;

/** Nomes já sem acento, separador, maiúscula ou homóglifo. */
const RESERVED = new Set([
  'tenant', 'tenantid', 'inquilino', 'inquilinoid', 'company', 'companyid', 'empresa', 'empresaid', 'actor', 'actorid', 'user', 'userid', 'usuario', 'usuarioid',
  'role', 'roles', 'papel', 'perfil', 'perfilid', 'profile', 'profileid', 'permission', 'permissions', 'permissao', 'permissoes', 'scope', 'scopes', 'escopo', 'grants', 'access', 'acesso',
  'approve', 'approved', 'approvedby', 'approvalid', 'aprovado', 'aprovadopor', 'previewhash', 'authkind', 'session', 'sessionid', 'token', 'idempotencykey',
  'model', 'provider', 'baseurl', 'channelkey', 'proto', 'constructor', 'prototype',
]);
const RECIPIENT = new Set(['to', 'para', 'destinatario', 'destinatarios', 'recipient', 'recipients', 'phone', 'phonenumber', 'telefone', 'celular', 'whatsapp', 'email', 'emails', 'cc', 'bcc', 'waid', 'contactwaid', 'jid']);
const MAX_DEPTH = 8;
const MAX_NODES = 1_000;
const MAX_CHARS = 50_000;

class ArgumentRefused extends Error {
  constructor(readonly refusal: GateRefusal) { super(refusal.code); }
}

const invalidArgument = () => new ArgumentRefused(refuse('SOFIA_TOOL_ARGUMENT_INVALID', 'O pedido da Sofia veio malformado e foi recusado.'));

/** Confere a ferramenta e os argumentos que o modelo escreveu e devolve uma cópia presa ao escopo do servidor. */
export function bindToolCall(input: CapabilityGateInput & { binding: ToolBinding; args: unknown }): BoundToolCall {
  const decision = capabilityGate(input);
  if (!decision.allowed) return decision;
  const { binding } = input;
  if (!binding.allowedTools.includes(input.requestedTool)) return refuse('SOFIA_TOOL_NOT_ALLOWED', 'A Sofia não pode usar esta função.');
  try {
    const args = copyObject(input.args, { recipients: new Set(binding.recipients.map(canonicalRecipient)), nodes: 0, chars: 0 }, 0);
    return { allowed: true, mode: decision.mode, tool: input.requestedTool, args, scope: { tenantId: binding.tenantId, companyId: binding.companyId, actorId: binding.actorId } };
  } catch (error) {
    if (error instanceof ArgumentRefused) return error.refusal;
    throw error;
  }
}

type CopyState = { recipients: ReadonlySet<string>; nodes: number; chars: number };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function copyObject(value: unknown, state: CopyState, depth: number): Record<string, unknown> {
  if (!isPlainObject(value)) throw invalidArgument();
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    state.chars += key.length;
    if (state.chars > MAX_CHARS) throw invalidArgument();
    const name = foldForComparison(key).replace(/[^a-z0-9]/gu, '');
    if (RESERVED.has(name)) throw new ArgumentRefused(refuse('SOFIA_TOOL_ARGUMENT_RESERVED', 'A Sofia não escolhe empresa, pessoa, permissão, aprovação nem modelo.'));
    if (RECIPIENT.has(name)) assertRecipient(entry, state.recipients);
    copy[key] = copyValue(entry, state, depth + 1);
  }
  return copy;
}

function copyValue(value: unknown, state: CopyState, depth: number): unknown {
  state.nodes += 1;
  if (depth > MAX_DEPTH || state.nodes > MAX_NODES) throw invalidArgument();
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (typeof value === 'string') {
    state.chars += value.length;
    if (state.chars > MAX_CHARS) throw invalidArgument();
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => copyValue(entry, state, depth + 1));
  return copyObject(value, state, depth);
}

function assertRecipient(value: unknown, recipients: ReadonlySet<string>): void {
  const list: unknown[] = Array.isArray(value) ? value : [value];
  const known = list.length > 0 && list.every((entry) => {
    const recipient = typeof entry === 'string' ? canonicalRecipient(entry) : '';
    return recipient !== '' && recipients.has(recipient);
  });
  if (!known) throw new ArgumentRefused(refuse('SOFIA_TOOL_RECIPIENT_NOT_ALLOWED', 'O destinatário precisa ser escolhido por uma pessoa.'));
}

/** Telefone só com algarismos; e-mail em minúsculas. */
function canonicalRecipient(value: string): string {
  const text = value.trim().toLowerCase();
  return text.includes('@') ? text : text.replace(/[\s()+.-]/gu, '');
}
