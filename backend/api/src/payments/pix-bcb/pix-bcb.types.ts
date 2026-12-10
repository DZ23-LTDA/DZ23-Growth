/**
 * F3-E2: tipos do corpo da API Pix do Banco Central (versão 2.10.0,
 * https://github.com/bacen/pix-api/blob/2.10.0/openapi.yaml) usados pelo adaptador `pix_bcb` e pelo
 * simulador local. Só os campos que o DZ23 envia ou lê; nomes iguais aos da especificação.
 *
 * Valores monetários da API são texto `\d{1,10}\.\d{2}` (reais); o DZ23 converte de/para centavos
 * inteiros sem passar por float.
 */

/** Configuração da conexão por empresa (cifrada em `integration_connections`, provedor `pix_bcb`). */
export interface PixBcbConnectionConfig {
  /** Raiz da API Pix do PSP (sem o `/v2`), só https. Ex.: `https://pix.psp.com.br`. */
  baseUrl: string;
  /** Endpoint OAuth2 do PSP; padrão `{baseUrl}/oauth/token`. */
  tokenUrl?: string;
  clientId: string;
  clientSecret: string;
  /** Certificado do cliente (mTLS) emitido pelo PSP, em PFX/P12. */
  certificatePfx: Buffer;
  certificatePassphrase: string | null;
  /** Chave Pix recebedora da empresa (DICT). */
  pixKey: string;
  /** Nome e cidade do recebedor no BR Code (normalizados para ASCII maiúsculo, 25 e 15 caracteres). */
  merchantName: string;
  merchantCity: string;
  /** Conta do recebedor exigida pela cobrança do Pix Automático (`/cobr`). */
  receiverAccount?: PixReceiverAccount;
}

export interface PixReceiverAccount {
  conta: string;
  tipoConta: 'CORRENTE' | 'POUPANCA' | 'PAGAMENTO';
  agencia?: string;
}

export type PixCobStatus = 'ATIVA' | 'CONCLUIDA' | 'REMOVIDA_PELO_USUARIO_RECEBEDOR' | 'REMOVIDA_PELO_PSP';
export type PixCobRStatus = 'CRIADA' | 'ATIVA' | 'CONCLUIDA' | 'EXPIRADA' | 'REJEITADA' | 'CANCELADA';
export type PixRecStatus = 'CRIADA' | 'APROVADA' | 'REJEITADA' | 'EXPIRADA' | 'CANCELADA';
export type PixSolicRecStatus = 'CRIADA' | 'ENVIADA' | 'RECEBIDA' | 'REJEITADA' | 'ACEITA' | 'EXPIRADA' | 'CANCELADA';
export type PixPeriodicidade = 'SEMANAL' | 'MENSAL' | 'TRIMESTRAL' | 'SEMESTRAL' | 'ANUAL';

export type PixDevedor =
  | { cpf: string; nome: string; email?: string; logradouro?: string; cidade?: string; uf?: string; cep?: string }
  | { cnpj: string; nome: string; email?: string; logradouro?: string; cidade?: string; uf?: string; cep?: string };

/** Multa: 1 = valor fixo, 2 = percentual. */
export interface PixMulta { modalidade: 1 | 2; valorPerc: string }
/** Juros: 3 = percentual ao mês (dias corridos); o DZ23 só usa este. */
export interface PixJuros { modalidade: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8; valorPerc: string }
/** Desconto: 1 = valor fixo até a(s) data(s) informada(s). */
export interface PixDesconto { modalidade: 1; descontoDataFixa: Array<{ data: string; valorPerc: string }> }

export interface PixCobvValor {
  original: string;
  multa?: PixMulta;
  juros?: PixJuros;
  desconto?: PixDesconto;
}

/** Corpo de `PUT /v2/cob/{txid}` (CobSolicitada). */
export interface PixCobRequest {
  calendario: { expiracao: number };
  devedor?: PixDevedor;
  valor: { original: string };
  chave: string;
  solicitacaoPagador?: string;
}

/** Corpo de `PUT /v2/cobv/{txid}` (CobVSolicitada). */
export interface PixCobvRequest {
  calendario: { dataDeVencimento: string; validadeAposVencimento: number };
  devedor: PixDevedor;
  valor: PixCobvValor;
  chave: string;
  solicitacaoPagador?: string;
}

/** Pix recebido (lista `pix` da cobrança e do webhook). */
export interface PixRecebido {
  endToEndId: string;
  txid?: string;
  valor: string;
  horario: string;
  infoPagador?: string;
}

/** Resposta de `cob`/`cobv` (CobGerada / CobVCompleta), só o que o DZ23 lê. */
export interface PixCobResponse {
  txid: string;
  status: PixCobStatus;
  calendario: { criacao?: string; expiracao?: number; dataDeVencimento?: string; validadeAposVencimento?: number };
  valor: { original: string };
  pixCopiaECola?: string;
  loc?: { id?: number; location?: string };
  pix?: PixRecebido[];
}

/** Corpo de `POST /v2/rec` (RecSolicitada) — recorrência do Pix Automático. */
export interface PixRecRequest {
  vinculo: { objeto?: string; contrato: string; devedor: { cpf: string; nome: string } | { cnpj: string; nome: string } };
  calendario: { dataInicial: string; dataFinal?: string; periodicidade: PixPeriodicidade };
  valor?: { valorRec?: string; valorMinimoRecebedor?: string };
  politicaRetentativa: 'NAO_PERMITE' | 'PERMITE_3R_7D';
  loc?: number;
}

export interface PixRecResponse {
  idRec: string;
  status: PixRecStatus;
  loc?: { id?: number; location?: string; idRec?: string };
}

/** Corpo de `POST /v2/solicrec` (SolicRecSolicitada) — Jornada 1. */
export interface PixSolicRecRequest {
  idRec: string;
  calendario: { dataExpiracaoSolicitacao: string };
  destinatario: { conta: string; ispbParticipante: string; agencia?: string } & ({ cpf: string } | { cnpj: string });
}

export interface PixSolicRecResponse {
  idSolicRec: string;
  status: PixSolicRecStatus;
}

/** Corpo de `PUT /v2/cobr/{txid}` (CobRSolicitada) — cobrança da recorrência. */
export interface PixCobRRequest {
  idRec: string;
  calendario: { dataDeVencimento: string };
  valor: { original: string };
  ajusteDiaUtil: boolean;
  recebedor: PixReceiverAccount;
  infoAdicional?: string;
}

export interface PixCobRResponse {
  idRec: string;
  txid: string;
  status: PixCobRStatus;
  calendario: { dataDeVencimento: string; criacao?: string };
  valor: { original: string };
  pix?: PixRecebido[];
}

/** Erro da API Pix (RFC 7807 + `violacoes`). */
export interface PixApiProblem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  violacoes?: Array<{ razao?: string; propriedade?: string; valor?: string }>;
}

/** Corpos dos webhooks (callbacks `{webhookUrl}/pix`, `/rec` e `/cobr`). */
export interface PixWebhookPixBody { pix: PixRecebido[] }
export interface PixWebhookRecBody { recs: Array<{ idRec: string; status: PixRecStatus; atualizacao: Array<{ status: PixRecStatus; data: string }> }> }
export interface PixWebhookCobRBody {
  cobsr: Array<{ idRec: string; txid: string; status: PixCobRStatus; atualizacao: Array<{ status: PixCobRStatus; data: string }>; pix?: PixRecebido[] }>;
}
