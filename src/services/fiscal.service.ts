import { api } from "@/lib/api";
import { normalizeCnpj } from "../../backend/shared/src/cnpj";
import type { CompanySettingsDto } from "@/services/company-settings.service";
import type { Sale } from "@/stores/posStore";
import type { Client, Product } from "@/types/sofia";
import type {
  CancelFiscalDocumentInput,
  FiscalDocument,
  FiscalDocumentPresentation,
  FiscalReadiness,
  IssueFiscalDocumentInput,
} from "@/types/fiscal";

type ApiEnvelope<T> = {
  data?: T;
  success?: boolean;
};

export interface FiscalPayloadIssue {
  field: string;
  message: string;
}

export type FocusSalePayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; issues: FiscalPayloadIssue[] };

export type FocusServicePayloadInput = {
  issuedAt: string;
  simpleNational: boolean;
  specialTaxRegime?: "1" | "2" | "3" | "4" | "5" | "6";
  provider: { cnpj: string; municipalRegistration: string; municipalityCode: string };
  customer: { name: string; document: string; email?: string; phone?: string; street: string; number: string; complement?: string; district: string; city: string; municipalityCode: string; state: string; postalCode: string };
  service: { description: string; amount: number; taxRate: number; serviceListItem: string; municipalTaxCode: string; cnae?: string; issWithheld: boolean };
};

export type FocusTransportPayloadInput = {
  type: "cte" | "mdfe";
  reference: string;
  company: { cnpj?: string; name: string };
  issuer: { stateRegistration: string; municipalityCode: string; city: string; state: string };
  route: { originCode: string; originCity: string; originState: string; destinationCode: string; destinationCity: string; destinationState: string };
  cargo: { description: string; value: number; weightKg: number; documentKeys: string[] };
  vehicle?: { plate: string; renavam: string; state: string; rntrc: string };
  cte?: { cfop: string; serviceValue: number; amountReceivable: number; icmsCst: string };
};

function unwrap<T>(payload: T | ApiEnvelope<T>): T {
  if (payload && typeof payload === "object" && "data" in payload) {
    return (payload as ApiEnvelope<T>).data as T;
  }
  return payload as T;
}

function idempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

function documentPath(id: string, suffix = "") {
  return `/api/fiscal/documents/${encodeURIComponent(id)}${suffix}`;
}

export const fiscalService = {
  async getReadiness() {
    return unwrap<FiscalReadiness>(
      await api.get("/api/fiscal/readiness", { skipGlobalErrorHandler: true }),
    );
  },

  async uploadCertificate(input: {
    filename: string;
    certificateBase64: string;
    password: string;
  }) {
    return unwrap<{ connected: boolean; providerStatus: string; providerHttpStatus: number }>(
      await api.post("/api/fiscal/certificate", input, {
        retry: false,
        skipGlobalErrorHandler: true,
      }),
    );
  },

  async importReceivedInvoice(accessKey: string) {
    return unwrap<{
      accessKey: string;
      created: number;
      updated: number;
      products: Array<{ id: string; sku: string; name: string }>;
      replayed: boolean;
    }>(
      await api.post("/api/fiscal/imports/received-nfe", { accessKey }, {
        retry: false,
        skipGlobalErrorHandler: true,
      }),
    );
  },

  async listDocuments() {
    return unwrap<FiscalDocument[]>(
      await api.get("/api/fiscal/documents", { skipGlobalErrorHandler: true }),
    );
  },

  async getDocument(id: string) {
    return unwrap<FiscalDocument>(await api.get(documentPath(id)));
  },

  async issueDocument(input: IssueFiscalDocumentInput) {
    return unwrap<FiscalDocument>(
      await api.post("/api/fiscal/documents", input, {
        idempotencyKey: idempotencyKey(`fiscal_issue_${input.reference}`),
        retry: 1,
      }),
    );
  },

  async cancelDocument(id: string, input: CancelFiscalDocumentInput) {
    return unwrap<FiscalDocument>(
      await api.post(documentPath(id, "/cancel"), input, {
        idempotencyKey: idempotencyKey(`fiscal_cancel_${id}`),
        retry: 1,
      }),
    );
  },

  async refreshDocument(id: string) {
    return unwrap<FiscalDocument>(
      await api.post(documentPath(id, "/refresh"), undefined, {
        idempotencyKey: idempotencyKey(`fiscal_refresh_${id}`),
        retry: 1,
      }),
    );
  },

  async downloadArtifact(id: string, kind: "danfe" | "xml") {
    return api.get<Blob>(documentPath(id, `/artifacts/${kind}`), {
      responseType: "blob",
      retry: 1,
      skipGlobalErrorHandler: true,
    });
  },

  presentation(document: FiscalDocument): FiscalDocumentPresentation {
    const response = primaryProviderResponse(document.providerResponse);
    return {
      number: stringField(response, "numero", "numero_rps"),
      series: stringField(response, "serie"),
      accessKey: stringField(response, "chave_nfe", "chave"),
      protocol: stringField(response, "protocolo"),
      customer: nestedStringField(response, ["destinatario", "nome"])
        ?? nestedStringField(response, ["tomador", "razao_social"]),
      total: numberField(response, "valor_total", "valor_servicos"),
      xmlUrl: safeProviderUrl(
        response,
        "caminho_xml_nota_fiscal",
        "caminho_xml",
        "url_xml",
      ),
      danfeUrl: safeProviderUrl(
        response,
        "caminho_danfe",
        "caminho_pdf",
        "url_danfe",
      ),
    };
  },
};

export function buildFocusSalePayload(input: {
  sale: Sale;
  products: Product[];
  company: CompanySettingsDto;
  customer?: Client;
  type: "nfe" | "nfce";
}): FocusSalePayloadResult {
  const issues: FiscalPayloadIssue[] = [];
  const cnpj = normalizeCnpj(input.company.cnpj ?? "") ?? "";
  if (!cnpj) {
    issues.push({ field: "company.cnpj", message: "Cadastre um CNPJ válido nas configurações da empresa." });
  }

  const items = input.sale.items.map((saleItem, index) => {
    const product = input.products.find((candidate) => candidate.id === saleItem.productId);
    const fields = product?.skillFields ?? {};
    const ncm = digits(fields.ncm);
    const cfop = digits(fields.cfop);
    const csosn = digits(fields.csosn ?? fields.cst);
    if (!product) {
      issues.push({ field: `items.${index}.product`, message: `O produto "${saleItem.name}" não foi encontrado no catálogo.` });
    }
    if (ncm.length !== 8) {
      issues.push({ field: `items.${index}.ncm`, message: `Informe o NCM de 8 dígitos do produto "${saleItem.name}".` });
    }
    if (cfop.length !== 4) {
      issues.push({ field: `items.${index}.cfop`, message: `Informe o CFOP de 4 dígitos do produto "${saleItem.name}".` });
    }
    if (!csosn) {
      issues.push({ field: `items.${index}.csosn`, message: `Informe CST/CSOSN do produto "${saleItem.name}".` });
    }
    const gross = saleItem.unitPrice * saleItem.quantity;
    return {
      numero_item: index + 1,
      codigo_produto: product?.sku || saleItem.productId,
      descricao: saleItem.name,
      codigo_ncm: ncm,
      cfop,
      unidade_comercial: fields.unidade || "UN",
      quantidade_comercial: saleItem.quantity,
      valor_unitario_comercial: saleItem.unitPrice,
      valor_bruto: Number(gross.toFixed(2)),
      valor_desconto: Number((saleItem.discount ?? 0).toFixed(2)),
      icms_origem: Number(fields.origem ?? 0),
      icms_situacao_tributaria: csosn,
    };
  });

  const rawCustomerDocument = (input.customer?.document ?? "").trim();
  const customerDocument = taxDocument(rawCustomerDocument);
  if (input.type === "nfe" && !customerDocument) {
    issues.push({ field: "customer.document", message: "NF-e exige CPF ou CNPJ válido do destinatário." });
  } else if (rawCustomerDocument && !customerDocument) {
    issues.push({ field: "customer.document", message: "O CPF ou CNPJ do cliente está incompleto ou inválido. Corrija no cadastro do cliente ou tire o documento." });
  }
  const customerFields = input.customer?.skillFields ?? {};
  const customerStreet = firstText(customerFields, "logradouro", "street");
  const customerNumber = firstText(customerFields, "numero", "number");
  const customerDistrict = firstText(customerFields, "bairro", "district");
  const customerMunicipalityCode = digits(firstText(customerFields, "codigoMunicipio", "codigo_municipio", "municipalityCode"));
  const customerState = firstText(customerFields, "uf", "state").toUpperCase();
  const customerPostalCode = digits(firstText(customerFields, "cep", "postalCode"));
  const customerCity = firstText(customerFields, "cidade", "city") || input.customer?.city?.split("/")[0]?.trim() || "";
  if (input.type === "nfe") {
    if (!customerStreet || !customerNumber || !customerDistrict) issues.push({ field: "customer.address", message: "NF-e exige logradouro, número e bairro do destinatário." });
    if (customerMunicipalityCode.length !== 7 || !customerCity) issues.push({ field: "customer.municipality", message: "Informe cidade e código IBGE de 7 dígitos do destinatário." });
    if (!/^[A-Z]{2}$/u.test(customerState)) issues.push({ field: "customer.state", message: "Informe a UF do destinatário com duas letras." });
    if (customerPostalCode.length !== 8) issues.push({ field: "customer.postalCode", message: "Informe o CEP de 8 dígitos do destinatário." });
  }

  if (issues.length) return { ok: false, issues };
  return {
    ok: true,
    payload: {
      natureza_operacao: "Venda de mercadoria",
      data_emissao: input.sale.createdAt,
      tipo_documento: 1,
      finalidade_emissao: 1,
      consumidor_final: 1,
      presenca_comprador: 1,
      cnpj_emitente: cnpj,
      ...(input.customer && customerDocument
        ? {
            nome_destinatario: input.customer.name,
            [customerDocument.kind === "cnpj" ? "cnpj_destinatario" : "cpf_destinatario"]: customerDocument.value,
            ...(input.customer.email ? { email_destinatario: input.customer.email } : {}),
            ...(customerStreet ? { logradouro_destinatario: customerStreet } : {}),
            ...(customerNumber ? { numero_endereco_destinatario: customerNumber } : {}),
            ...(firstText(customerFields, "complemento", "complement") ? { complemento_destinatario: firstText(customerFields, "complemento", "complement") } : {}),
            ...(customerDistrict ? { bairro_destinatario: customerDistrict } : {}),
            ...(customerMunicipalityCode ? { codigo_municipio_destinatario: Number(customerMunicipalityCode) } : {}),
            ...(customerCity ? { municipio_destinatario: customerCity } : {}),
            ...(customerState ? { uf_destinatario: customerState } : {}),
            ...(customerPostalCode ? { cep_destinatario: customerPostalCode } : {}),
          }
        : {}),
      items,
      formas_pagamento: input.sale.payments.map((payment) => ({
        forma_pagamento: paymentMethod(payment.method),
        valor_pagamento: payment.amount,
      })),
      valor_total: input.sale.total,
      informacoes_adicionais_contribuinte: input.sale.observations,
    },
  };
}

export function extractNfeAccessKey(value: string): string | undefined {
  const direct = value.replace(/\D/gu, "");
  if (direct.length === 44) return direct;
  return value.match(/(?:^|\D)(\d{44})(?:\D|$)/u)?.[1];
}

export function buildFocusTransportPayload(input: FocusTransportPayloadInput): FocusSalePayloadResult {
  const issues: FiscalPayloadIssue[] = [];
  const cnpj = normalizeCnpj(input.company.cnpj ?? "") ?? "";
  const originCode = digits(input.route.originCode);
  const destinationCode = digits(input.route.destinationCode);
  const issuerMunicipalityCode = digits(input.issuer.municipalityCode);
  const keys = input.cargo.documentKeys.map(digits).filter(Boolean);
  const require = (valid: boolean, field: string, message: string) => { if (!valid) issues.push({ field, message }); };
  require(Boolean(cnpj), "company.cnpj", "Cadastre um CNPJ válido para a transportadora.");
  require(Boolean(input.company.name.trim()), "company.name", "Informe a razão social da transportadora.");
  require(Boolean(input.issuer.stateRegistration.trim()), "issuer.stateRegistration", "Informe a inscrição estadual da transportadora.");
  require(issuerMunicipalityCode.length === 7, "issuer.municipalityCode", "Informe o código IBGE de 7 dígitos da transportadora.");
  require(originCode.length === 7 && Boolean(input.route.originCity.trim()), "route.origin", "Informe município, código IBGE e UF de origem.");
  require(destinationCode.length === 7 && Boolean(input.route.destinationCity.trim()), "route.destination", "Informe município, código IBGE e UF de destino.");
  require(/^[A-Z]{2}$/u.test(input.route.originState.toUpperCase()), "route.originState", "Informe a UF de origem com duas letras.");
  require(/^[A-Z]{2}$/u.test(input.route.destinationState.toUpperCase()), "route.destinationState", "Informe a UF de destino com duas letras.");
  require(input.cargo.value > 0 && Number.isFinite(input.cargo.value), "cargo.value", "Informe o valor total da carga.");
  require(input.cargo.weightKg > 0 && Number.isFinite(input.cargo.weightKg), "cargo.weightKg", "Informe o peso da carga em kg.");
  require(Boolean(input.cargo.description.trim()), "cargo.description", "Informe o produto predominante.");
  require(keys.length > 0 && keys.every((key) => key.length === 44), "cargo.documentKeys", `Informe ao menos uma chave de ${input.type === "cte" ? "NF-e" : "CT-e/NF-e"} com 44 dígitos.`);

  if (input.type === "cte") {
    require(digits(input.cte?.cfop).length === 4, "cte.cfop", "Informe o CFOP de 4 dígitos.");
    require((input.cte?.serviceValue ?? 0) > 0, "cte.serviceValue", "Informe o valor total do frete.");
    require(Boolean(input.cte?.icmsCst), "cte.icmsCst", "Informe a situação tributária do ICMS.");
  } else {
    require(Boolean(input.vehicle?.plate.trim()), "vehicle.plate", "Informe a placa do veículo de tração.");
    require(Boolean(input.vehicle?.renavam.trim()), "vehicle.renavam", "Informe o RENAVAM do veículo de tração.");
    require(Boolean(input.vehicle?.rntrc.trim()), "vehicle.rntrc", "Informe o RNTRC da transportadora.");
  }
  if (issues.length) return { ok: false, issues };

  const commonIssuer = {
    cnpj_emitente: cnpj,
    inscricao_estadual_emitente: input.issuer.stateRegistration.trim(),
    nome_emitente: input.company.name.trim(),
    codigo_municipio_emitente: Number(issuerMunicipalityCode),
    municipio_emitente: input.issuer.city.trim(),
    uf_emitente: input.issuer.state.toUpperCase(),
  };
  if (input.type === "cte") {
    return { ok: true, payload: {
      cfop: Number(digits(input.cte?.cfop)), natureza_operacao: "Prestação de serviço de transporte", data_emissao: new Date().toISOString(), tipo_documento: 0,
      codigo_municipio_envio: Number(originCode), municipio_envio: input.route.originCity.trim(), uf_envio: input.route.originState.toUpperCase(), modal: "01", tipo_servico: 0,
      codigo_municipio_inicio: Number(originCode), municipio_inicio: input.route.originCity.trim(), uf_inicio: input.route.originState.toUpperCase(),
      codigo_municipio_fim: Number(destinationCode), municipio_fim: input.route.destinationCity.trim(), uf_fim: input.route.destinationState.toUpperCase(),
      retirar_mercadoria: 1, detalhes_retirar: "Entrega no endereço do destinatário", indicador_inscricao_estadual_tomador: 1, tomador: 0,
      ...commonIssuer, valor_total: input.cte?.serviceValue, valor_receber: input.cte?.amountReceivable, icms_situacao_tributaria: input.cte?.icmsCst,
      valor_total_carga: input.cargo.value, produto_predominante: input.cargo.description.trim(), quantidades: [{ codigo_unidade_medida: "01", tipo_medida: "PESO BRUTO", quantidade: input.cargo.weightKg }],
      nfes: keys.map((chave_nfe) => ({ chave_nfe })),
    } };
  }
  return { ok: true, payload: {
    emitente: 1, tipo_transporte: 1, data_emissao: new Date().toISOString(), modal: "01", uf_inicio: input.route.originState.toUpperCase(), uf_fim: input.route.destinationState.toUpperCase(),
    municipios_carregamento: [{ codigo: Number(originCode), nome: input.route.originCity.trim() }],
    municipios_descarregamento: [{ codigo: Number(destinationCode), nome: input.route.destinationCity.trim(), conhecimentos_transporte: keys.map((chave_cte) => ({ chave_cte })) }],
    ...commonIssuer, veiculo_tracao: { placa: input.vehicle?.plate.replace(/[^A-Za-z0-9]/gu, "").toUpperCase(), renavam: digits(input.vehicle?.renavam), uf: input.vehicle?.state.toUpperCase(), rntrc: digits(input.vehicle?.rntrc) },
    valor_total_carga: input.cargo.value, peso_bruto_carga: input.cargo.weightKg, tipo_carga: "05", descricao_produto: input.cargo.description.trim(),
  } };
}

export function buildFocusServicePayload(input: FocusServicePayloadInput): FocusSalePayloadResult {
  const issues: FiscalPayloadIssue[] = [];
  const providerCnpj = normalizeCnpj(input.provider.cnpj ?? "") ?? "";
  const providerMunicipality = digits(input.provider.municipalityCode);
  const customerDocument = taxDocument(input.customer.document);
  const customerMunicipality = digits(input.customer.municipalityCode);
  const postalCode = digits(input.customer.postalCode);
  if (!providerCnpj) issues.push({ field: "provider.cnpj", message: "Informe um CNPJ válido do prestador (14 caracteres: números, ou letras e números)." });
  if (!input.provider.municipalRegistration.trim()) issues.push({ field: "provider.municipalRegistration", message: "Informe a inscrição municipal do prestador." });
  if (providerMunicipality.length !== 7) issues.push({ field: "provider.municipalityCode", message: "Informe o código IBGE de 7 dígitos do município do prestador." });
  if (!customerDocument) issues.push({ field: "customer.document", message: "Informe CPF ou CNPJ válido do tomador." });
  if (!input.customer.name.trim()) issues.push({ field: "customer.name", message: "Informe a razão social ou nome do tomador." });
  if (!input.customer.street.trim() || !input.customer.number.trim() || !input.customer.district.trim()) issues.push({ field: "customer.address", message: "Informe logradouro, número e bairro do tomador." });
  if (!input.customer.city.trim()) issues.push({ field: "customer.city", message: "Informe o município do tomador." });
  if (customerMunicipality.length !== 7) issues.push({ field: "customer.municipalityCode", message: "Informe o código IBGE de 7 dígitos do município do tomador." });
  if (!/^[A-Z]{2}$/u.test(input.customer.state.trim().toUpperCase())) issues.push({ field: "customer.state", message: "Informe a UF do tomador com duas letras." });
  if (postalCode.length !== 8) issues.push({ field: "customer.postalCode", message: "Informe o CEP de 8 dígitos do tomador." });
  if (!input.service.description.trim()) issues.push({ field: "service.description", message: "Descreva o serviço prestado." });
  if (!Number.isFinite(input.service.amount) || input.service.amount <= 0) issues.push({ field: "service.amount", message: "Informe um valor de serviço maior que zero." });
  if (!Number.isFinite(input.service.taxRate) || input.service.taxRate < 0 || input.service.taxRate > 100) issues.push({ field: "service.taxRate", message: "Informe uma alíquota entre 0 e 100%." });
  if (!input.service.serviceListItem.trim()) issues.push({ field: "service.serviceListItem", message: "Informe o item da lista de serviços municipal." });
  if (!input.service.municipalTaxCode.trim()) issues.push({ field: "service.municipalTaxCode", message: "Informe o código tributário municipal do serviço." });
  if (Number.isNaN(Date.parse(input.issuedAt))) issues.push({ field: "issuedAt", message: "Informe data e hora de emissão válidas." });
  if (issues.length || !customerDocument) return { ok: false, issues };
  return { ok: true, payload: {
    data_emissao: input.issuedAt,
    natureza_operacao: "1",
    optante_simples_nacional: input.simpleNational,
    ...(input.specialTaxRegime ? { regime_especial_tributacao: input.specialTaxRegime } : {}),
    prestador: { cnpj: providerCnpj, inscricao_municipal: input.provider.municipalRegistration.trim(), codigo_municipio: Number(providerMunicipality) },
    tomador: {
      [customerDocument.kind]: customerDocument.value,
      razao_social: input.customer.name.trim(),
      endereco: { logradouro: input.customer.street.trim(), numero: input.customer.number.trim(), ...(input.customer.complement?.trim() ? { complemento: input.customer.complement.trim() } : {}), bairro: input.customer.district.trim(), cidade: input.customer.city.trim(), codigo_municipio: Number(customerMunicipality), uf: input.customer.state.trim().toUpperCase(), cep: postalCode },
      ...(input.customer.phone ? { telefone: input.customer.phone.trim() } : {}),
      ...(input.customer.email ? { email: input.customer.email.trim().toLowerCase() } : {}),
    },
    servico: { discriminacao: input.service.description.trim(), valor_servicos: Number(input.service.amount.toFixed(2)), aliquota: input.service.taxRate, item_lista_servico: input.service.serviceListItem.trim(), codigo_tributario_municipio: input.service.municipalTaxCode.trim(), ...(input.service.cnae?.trim() ? { codigo_cnae: input.service.cnae.trim() } : {}), iss_retido: input.service.issWithheld },
  } };
}

function digits(value?: string): string {
  return (value ?? "").replace(/\D/g, "");
}

/**
 * F1-FIX2: documento do cliente/tomador para a Focus NFe. CNPJ pela regra única do backend
 * (numérico ou alfanumérico, letras preservadas em maiúsculas); CPF só com dígitos e nunca com letras.
 */
function taxDocument(value?: string): { kind: "cpf" | "cnpj"; value: string } | null {
  const raw = (value ?? "").trim();
  const cnpj = normalizeCnpj(raw);
  if (cnpj) return { kind: "cnpj", value: cnpj };
  if (/[A-Za-z]/u.test(raw)) return null;
  const cpf = digits(raw);
  return cpf.length === 11 ? { kind: "cpf", value: cpf } : null;
}

function firstText(value: Record<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    const candidate = value[key]?.trim();
    if (candidate) return candidate;
  }
  return "";
}

function paymentMethod(method: Sale["payments"][number]["method"]): string {
  const map: Record<Sale["payments"][number]["method"], string> = {
    dinheiro: "01",
    credito: "03",
    debito: "04",
    pix: "17",
    vale: "10",
    voucher: "99",
    fiado: "05",
    crediario: "05",
    link: "99",
  };
  return map[method] ?? "99";
}

function stringField(value: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
    if (typeof candidate === "number") return String(candidate);
  }
  return undefined;
}

function numberField(value: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === "string") {
      const parsed = Number(candidate.replace(",", "."));
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function nestedStringField(value: Record<string, unknown>, path: [string, string]): string | undefined {
  const parent = value[path[0]];
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return undefined;
  return stringField(parent as Record<string, unknown>, path[1]);
}

function primaryProviderResponse(value: Record<string, unknown>): Record<string, unknown> {
  const documents = value.documents;
  const first = Array.isArray(documents) ? documents[0] : undefined;
  return first && typeof first === "object" && !Array.isArray(first)
    ? { ...value, ...(first as Record<string, unknown>) }
    : value;
}

function safeProviderUrl(value: Record<string, unknown>, ...keys: string[]): string | undefined {
  const candidate = stringField(value, ...keys);
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:"
      && (
        host === "focusnfe.com.br"
        || host.endsWith(".focusnfe.com.br")
      )
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}
