/**
 * F4-D6: erros do certificado A1 e dos segredos fiscais (CSC da NFC-e). Código estável + mensagem em pt-BR com a
 * próxima ação. NENHUM erro carrega a senha, o arquivo do certificado, o CSC, a chave do provedor nem a mensagem crua
 * do OpenSSL ou do provedor (podem trazer detalhe do arquivo): só o código e o texto fixo daqui.
 */
export type CertificateErrorCode =
  | 'CERTIFICATE_BODY_INVALID'
  | 'CERTIFICATE_FILE_INVALID'
  | 'CERTIFICATE_PASSWORD_INVALID'
  | 'CERTIFICATE_FORMAT_UNSUPPORTED'
  | 'CERTIFICATE_INVALID'
  | 'CERTIFICATE_CNPJ_NOT_FOUND'
  | 'CERTIFICATE_CNPJ_MISMATCH'
  | 'CERTIFICATE_EXPIRED'
  | 'CERTIFICATE_NOT_YET_VALID'
  | 'CERTIFICATE_CHAIN_INVALID'
  | 'CERTIFICATE_CHAIN_UNTRUSTED'
  | 'FISCAL_ESTABLISHMENT_NOT_FOUND'
  | 'FISCAL_ESTABLISHMENT_INACTIVE'
  | 'FISCAL_IDEMPOTENCY_CONFLICT'
  | 'FISCAL_PROVIDER_NOT_CONNECTED'
  | 'FISCAL_PROVIDER_CERTIFICATE_MISMATCH'
  | 'NFCE_CSC_INVALID'
  | 'CERTIFICATE_NOT_FOUND'
  | 'CERTIFICATE_REMOVAL_PENDING_DOCUMENTS'
  | 'CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED'
  | 'CERTIFICATE_REMOVAL_UNAVAILABLE'
  | 'CERTIFICATE_REMOVAL_NOT_CONFIRMED';

const ERRORS: Readonly<Record<CertificateErrorCode, { status: number; message: string }>> = Object.freeze({
  CERTIFICATE_BODY_INVALID: {
    status: 400,
    message: 'Pedido fora do formato. Envie o estabelecimento, a chave de envio, o arquivo .pfx/.p12 em base64 e a senha.',
  },
  CERTIFICATE_FILE_INVALID: {
    status: 400,
    message: 'O arquivo não é um certificado A1 (.pfx/.p12) válido de até 5 MB. Exporte o certificado de novo com a chave privada e envie.',
  },
  CERTIFICATE_PASSWORD_INVALID: {
    status: 422,
    message: 'A senha não abre este certificado. Confira a senha do arquivo .pfx/.p12 e tente de novo.',
  },
  CERTIFICATE_FORMAT_UNSUPPORTED: {
    status: 422,
    message: 'O certificado usa uma proteção antiga que o DZ23 não abre com segurança. Exporte de novo pelo programa da certificadora (AES) e envie.',
  },
  CERTIFICATE_INVALID: {
    status: 422,
    message: 'O certificado não pôde ser conferido (chave e certificado não combinam ou os dados do titular estão inconsistentes). Peça um novo arquivo à certificadora.',
  },
  CERTIFICATE_CNPJ_NOT_FOUND: {
    status: 422,
    message: 'Este certificado não é um e-CNPJ (não traz o CNPJ do titular). Envie o certificado A1 da empresa (e-CNPJ ICP-Brasil).',
  },
  CERTIFICATE_CNPJ_MISMATCH: {
    status: 422,
    message: 'O CNPJ do certificado é de outra empresa (a raiz do CNPJ não é a do estabelecimento). Nada foi enviado; envie o certificado A1 da própria empresa.',
  },
  CERTIFICATE_EXPIRED: {
    status: 422,
    message: 'Este certificado já venceu. Nada foi enviado; renove o certificado A1 com a certificadora e envie o novo.',
  },
  CERTIFICATE_NOT_YET_VALID: {
    status: 422,
    message: 'Este certificado ainda não começou a valer. Confira a data de início com a certificadora e envie de novo nessa data.',
  },
  CERTIFICATE_CHAIN_INVALID: {
    status: 422,
    message: 'A cadeia do certificado não confere (uma assinatura da certificadora não bate). Peça um novo arquivo à certificadora.',
  },
  CERTIFICATE_CHAIN_UNTRUSTED: {
    status: 422,
    message: 'Certificado autoassinado não vale para emitir nota. Envie o certificado A1 emitido por uma certificadora ICP-Brasil.',
  },
  FISCAL_ESTABLISHMENT_NOT_FOUND: {
    status: 404,
    message: 'Estabelecimento não encontrado nesta empresa. Confira a lista em Configurações fiscais.',
  },
  FISCAL_ESTABLISHMENT_INACTIVE: {
    status: 409,
    message: 'Este estabelecimento está desativado. Reative-o em Configurações fiscais antes de enviar o certificado ou o CSC.',
  },
  FISCAL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outro certificado. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  FISCAL_PROVIDER_NOT_CONNECTED: {
    status: 409,
    message: 'O emissor de notas desta empresa não está pronto agora. Nada foi guardado. Veja a situação em Configurações fiscais, em Emissor e ambiente, e envie o certificado de novo depois.',
  },
  FISCAL_PROVIDER_CERTIFICATE_MISMATCH: {
    status: 502,
    message: 'O emissor fiscal registrou um certificado diferente do enviado. Nada foi guardado no DZ23; envie de novo e, se repetir, avise o suporte.',
  },
  NFCE_CSC_INVALID: {
    status: 400,
    message: 'CSC fora do formato. Informe o identificador (até 6 dígitos) e o código (16 a 36 letras e números) como aparecem no portal da SEFAZ.',
  },
  // F4-H2 (I5): remoção do certificado.
  CERTIFICATE_NOT_FOUND: {
    status: 404,
    message: 'Este estabelecimento não tem certificado A1 ativo para remover. Atualize a tela.',
  },
  CERTIFICATE_REMOVAL_PENDING_DOCUMENTS: {
    status: 409,
    message: 'Há nota deste estabelecimento ainda em envio ou com situação incerta no emissor. Nada foi removido; aguarde a consulta terminar '
      + '(veja em Notas fiscais) e remova de novo.',
  },
  CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED: {
    status: 409,
    message: 'A emissão automática está ligada neste estabelecimento. Nada foi removido; desligue a emissão automática em Configurações fiscais e remova de novo.',
  },
  CERTIFICATE_REMOVAL_UNAVAILABLE: {
    status: 409,
    message: 'O emissor conectado ainda não permite apagar o certificado pelo DZ23. Nada foi removido; o certificado continua valendo. '
      + 'Para trocar, envie o certificado novo (ele passa a valer no lugar do atual).',
  },
  CERTIFICATE_REMOVAL_NOT_CONFIRMED: {
    status: 502,
    // F4-FIX-O8 (item 7): a intenção já foi gravada; a remoção fica pendente e a emissão do estabelecimento, bloqueada.
    message: 'O emissor fiscal não confirmou que apagou o certificado. A remoção ficou pendente e a emissão deste estabelecimento fica bloqueada '
      + 'até concluir: remova de novo (ou envie outro certificado) e, se repetir, avise o suporte.',
  },
});

export class CertificateError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: CertificateErrorCode, readonly details?: Record<string, unknown>) {
    super(ERRORS[code].message);
    this.name = 'CertificateError';
    this.statusCode = ERRORS[code].status;
  }
}

export const CERTIFICATE_ERROR_CODES = Object.keys(ERRORS) as CertificateErrorCode[];

export function certificateErrorStatus(code: CertificateErrorCode): number {
  return ERRORS[code].status;
}
