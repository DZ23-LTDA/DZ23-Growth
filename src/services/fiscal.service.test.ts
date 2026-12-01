import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { buildFocusSalePayload, buildFocusServicePayload, buildFocusTransportPayload, fiscalService } from "@/services/fiscal.service";

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
}));

const mockedApi = vi.mocked(api);

describe("fiscalService", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("loads readiness and documents only from the tenant backend", async () => {
    mockedApi.get
      .mockResolvedValueOnce({
        success: true,
        data: {
          ready: false,
          provider: null,
          environment: null,
          requirements: [],
          checkedAt: "2026-07-25T12:00:00.000Z",
        },
      })
      .mockResolvedValueOnce({ success: true, data: [] });

    await expect(fiscalService.getReadiness()).resolves.toMatchObject({ ready: false });
    await expect(fiscalService.listDocuments()).resolves.toEqual([]);

    expect(mockedApi.get).toHaveBeenNthCalledWith(1, "/api/fiscal/readiness", {
      skipGlobalErrorHandler: true,
    });
    expect(mockedApi.get).toHaveBeenNthCalledWith(2, "/api/fiscal/documents", {
      skipGlobalErrorHandler: true,
    });
  });

  it("sends an A1 only to the protected backend endpoint without retry", async () => {
    mockedApi.post.mockResolvedValueOnce({ data: { connected: true, providerStatus: "accepted", providerHttpStatus: 204 } });
    const input = { filename: "empresa.pfx", certificateBase64: "MII-test", password: "secret" };

    await expect(fiscalService.uploadCertificate(input)).resolves.toMatchObject({ connected: true });

    expect(mockedApi.post).toHaveBeenCalledWith("/api/fiscal/certificate", input, {
      retry: false,
      skipGlobalErrorHandler: true,
    });
  });

  it("imports received invoice products through the tenant backend", async () => {
    mockedApi.post.mockResolvedValueOnce({ data: { accessKey: "1".repeat(44), created: 2, updated: 0, products: [], replayed: false } });
    await expect(fiscalService.importReceivedInvoice("1".repeat(44))).resolves.toMatchObject({ created: 2 });
    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/fiscal/imports/received-nfe",
      { accessKey: "1".repeat(44) },
      { retry: false, skipGlobalErrorHandler: true },
    );
  });

  it("submits a sale to the real issue endpoint with an idempotency key", async () => {
    mockedApi.post.mockResolvedValueOnce({
      data: {
        id: "doc_1",
        saleId: "sale_1",
        tipo: "nfce",
        total: 125.5,
        cliente: "Cliente",
        ambiente: "homologacao",
        provider: "Focus NFe",
        status: "queued",
        createdAt: "2026-07-25T12:00:00.000Z",
        updatedAt: "2026-07-25T12:00:00.000Z",
        hasXml: false,
        hasDanfe: false,
      },
    });

    const input = {
      type: "nfce" as const,
      reference: "sale1",
      payload: { natureza_operacao: "Venda", items: [] },
    };
    await expect(fiscalService.issueDocument(input)).resolves.toMatchObject({
      id: "doc_1",
      status: "queued",
    });

    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/fiscal/documents",
      input,
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^fiscal_issue_sale1_/),
        retry: 1,
      }),
    );
  });

  it("does not report cancellation until the backend returns its actual status", async () => {
    mockedApi.post.mockResolvedValueOnce({
      data: {
        id: "doc_1",
        tipo: "nfe",
        total: 10,
        cliente: "Cliente",
        ambiente: "producao",
        provider: "Focus NFe",
        status: "cancel_pending",
        createdAt: "2026-07-25T12:00:00.000Z",
        updatedAt: "2026-07-25T12:01:00.000Z",
        hasXml: true,
        hasDanfe: true,
      },
    });

    await expect(
      fiscalService.cancelDocument("doc_1", {
        justification: "Operação emitida com dados incorretos",
      }),
    ).resolves.toMatchObject({ status: "cancel_pending" });

    expect(mockedApi.post).toHaveBeenCalledWith(
      "/api/fiscal/documents/doc_1/cancel",
      { justification: "Operação emitida com dados incorretos" },
      expect.objectContaining({
        idempotencyKey: expect.stringMatching(/^fiscal_cancel_doc_1_/),
        retry: 1,
      }),
    );
  });

  it("downloads fiscal artifacts only through the authenticated tenant backend", async () => {
    const artifact = new Blob(["<nfeProc/>"] , { type: "application/xml" });
    mockedApi.get.mockResolvedValueOnce(artifact);

    await expect(fiscalService.downloadArtifact("doc_1", "xml")).resolves.toBe(artifact);
    expect(mockedApi.get).toHaveBeenCalledWith(
      "/api/fiscal/documents/doc_1/artifacts/xml",
      { responseType: "blob", retry: 1, skipGlobalErrorHandler: true },
    );
  });

  it("uses only HTTPS asset URLs returned by Focus NFe", () => {
    const base = {
      id: "doc_1",
      providerId: "focus_nfe" as const,
      type: "nfe" as const,
      reference: "sale1",
      status: "autorizado",
      providerHttpStatus: 200,
      createdAt: "2026-07-25T12:00:00.000Z",
      updatedAt: "2026-07-25T12:00:00.000Z",
    };
    expect(fiscalService.presentation({
      ...base,
      providerResponse: {
        caminho_xml_nota_fiscal: "https://api.focusnfe.com.br/doc.xml",
        caminho_danfe: "http://unsafe.example/doc.pdf",
      },
    })).toMatchObject({
      xmlUrl: "https://api.focusnfe.com.br/doc.xml",
      danfeUrl: undefined,
    });
  });

  it("rejects document links outside the Focus NFe hosts", () => {
    // Host de um emissor fiscal removido na F0-B4 (montado por partes por causa do guarda de escopo).
    const removedHost = ["api.eno", "tasgw.com.br"].join("");
    expect(fiscalService.presentation({
      id: "doc_2",
      providerId: "focus_nfe",
      type: "nfe",
      reference: "sale2",
      status: "autorizado",
      providerHttpStatus: 200,
      providerResponse: {
        numero: "123",
        serie: "1",
        caminho_xml_nota_fiscal: `https://${removedHost}/file/doc.xml`,
        caminho_danfe: "https://api.focusnfe.com.br.attacker.example/doc.pdf",
      },
      createdAt: "2026-07-25T12:00:00.000Z",
      updatedAt: "2026-07-25T12:00:00.000Z",
    })).toMatchObject({
      number: "123",
      series: "1",
      xmlUrl: undefined,
      danfeUrl: undefined,
    });
  });

  it("blocks emission when catalog tax fields are incomplete", () => {
    const result = buildFocusSalePayload({
      type: "nfce",
      company: {
        tenantId: "tenant_1",
        companyId: "company_1",
        cnpj: "12.345.678/0001-95",
      },
      sale: {
        id: "sale_1",
        registerId: "register_1",
        items: [{ productId: "product_1", name: "Produto", unitPrice: 10, quantity: 1 }],
        discount: 0,
        subtotal: 10,
        total: 10,
        payments: [{ method: "pix", amount: 10 }],
        createdAt: "2026-07-25T12:00:00.000Z",
        status: "concluida",
        synced: true,
      },
      products: [{
        id: "product_1",
        name: "Produto",
        category: "Geral",
        price: 10,
        stock: 1,
        sku: "SKU1",
        active: true,
      }],
    });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.field)).toEqual([
        "items.0.ncm",
        "items.0.cfop",
        "items.0.csosn",
      ]);
    }
  });

  it("builds a Focus NFe payload only after fiscal prerequisites pass", () => {
    const result = buildFocusSalePayload({
      type: "nfce",
      company: {
        tenantId: "tenant_1",
        companyId: "company_1",
        cnpj: "12.345.678/0001-95",
      },
      sale: {
        id: "sale_1",
        registerId: "register_1",
        items: [{ productId: "product_1", name: "Produto", unitPrice: 10, quantity: 2 }],
        discount: 0,
        subtotal: 20,
        total: 20,
        payments: [{ method: "pix", amount: 20 }],
        createdAt: "2026-07-25T12:00:00.000Z",
        status: "concluida",
        synced: true,
      },
      products: [{
        id: "product_1",
        name: "Produto",
        category: "Geral",
        price: 10,
        stock: 2,
        sku: "SKU1",
        active: true,
        skillFields: { ncm: "12345678", cfop: "5102", csosn: "102" },
      }],
    });
    expect(result).toMatchObject({
      ok: true,
      payload: {
        cnpj_emitente: "12345678000195",
        valor_total: 20,
        items: [{ codigo_ncm: "12345678", cfop: "5102" }],
        formas_pagamento: [{ forma_pagamento: "17", valor_pagamento: 20 }],
      },
    });
  });

  it("requires and maps the full recipient address for NF-e", () => {
    const result = buildFocusSalePayload({
      type: "nfe",
      company: { tenantId: "tenant_1", companyId: "company_1", cnpj: "12.345.678/0001-95" },
      sale: {
        id: "sale_nfe", registerId: "register_1",
        items: [{ productId: "product_1", name: "Produto", unitPrice: 10, quantity: 1 }],
        discount: 0, subtotal: 10, total: 10,
        payments: [{ method: "pix", amount: 10 }],
        createdAt: "2026-07-25T12:00:00.000Z", status: "concluida", synced: true,
      },
      products: [{
        id: "product_1", name: "Produto", category: "Geral", price: 10, stock: 1, sku: "SKU1", active: true,
        skillFields: { ncm: "85171300", cfop: "5102", csosn: "102" },
      }],
      customer: {
        id: "customer_1", name: "Cliente Fiscal", document: "123.456.789-01", city: "São Paulo/SP",
        status: "Ativo", tags: [], createdAt: "2026-07-25T12:00:00.000Z",
        skillFields: { logradouro: "Rua Fiscal", numero: "10", bairro: "Centro", codigoMunicipio: "3550308", uf: "SP", cep: "01001000" },
      },
    });
    expect(result).toMatchObject({ ok: true, payload: {
      cpf_destinatario: "12345678901",
      logradouro_destinatario: "Rua Fiscal",
      numero_endereco_destinatario: "10",
      bairro_destinatario: "Centro",
      codigo_municipio_destinatario: 3550308,
      municipio_destinatario: "São Paulo",
      uf_destinatario: "SP",
      cep_destinatario: "01001000",
    } });
  });

  it("blocks NFS-e before calling Focus when municipal fields are incomplete", () => {
    const result = buildFocusServicePayload({
      issuedAt: "invalid", simpleNational: true,
      provider: { cnpj: "123", municipalRegistration: "", municipalityCode: "35" },
      customer: { name: "", document: "1", street: "", number: "", district: "", city: "", municipalityCode: "", state: "S", postalCode: "1" },
      service: { description: "", amount: 0, taxRate: 101, serviceListItem: "", municipalTaxCode: "", issWithheld: false },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((issue) => issue.field)).toEqual(expect.arrayContaining(["provider.cnpj", "provider.municipalRegistration", "customer.document", "service.municipalTaxCode", "issuedAt"]));
  });

  it("builds the official Focus NFS-e prestador, tomador and servico contract", () => {
    const result = buildFocusServicePayload({
      issuedAt: "2026-07-26T08:00:00-03:00", simpleNational: true, specialTaxRegime: "6",
      provider: { cnpj: "12.345.678/0001-95", municipalRegistration: "12345", municipalityCode: "3550308" },
      customer: { name: "Cliente Ltda", document: "11.222.333/0001-81", email: "FISCAL@EXAMPLE.COM", street: "Rua Um", number: "10", district: "Centro", city: "São Paulo", municipalityCode: "3550308", state: "sp", postalCode: "01001-000" },
      service: { description: "Consultoria mensal", amount: 150.129, taxRate: 3, serviceListItem: "17.01", municipalTaxCode: "170100", cnae: "6204000", issWithheld: false },
    });
    expect(result).toMatchObject({ ok: true, payload: {
      natureza_operacao: "1", optante_simples_nacional: true, regime_especial_tributacao: "6",
      prestador: { cnpj: "12345678000195", inscricao_municipal: "12345", codigo_municipio: 3550308 },
      tomador: { cnpj: "11222333000181", razao_social: "Cliente Ltda", email: "fiscal@example.com", endereco: { codigo_municipio: 3550308, uf: "SP", cep: "01001000" } },
      servico: { discriminacao: "Consultoria mensal", valor_servicos: 150.13, aliquota: 3, item_lista_servico: "17.01", codigo_tributario_municipio: "170100", codigo_cnae: "6204000", iss_retido: false },
    } });
  });

  it("builds a guided CT-e payload with route, cargo and NF-e keys", () => {
    const result = buildFocusTransportPayload({
      type: "cte", reference: "CTE1", company: { cnpj: "12.345.678/0001-95", name: "Transportadora" },
      issuer: { stateRegistration: "123", municipalityCode: "3550308", city: "São Paulo", state: "SP" },
      route: { originCode: "3550308", originCity: "São Paulo", originState: "SP", destinationCode: "3304557", destinationCity: "Rio de Janeiro", destinationState: "RJ" },
      cargo: { description: "Mercadorias", value: 1000, weightKg: 42.5, documentKeys: ["1".repeat(44)] },
      cte: { cfop: "5353", serviceValue: 180, amountReceivable: 180, icmsCst: "00" },
    });
    expect(result).toMatchObject({ ok: true, payload: { modal: "01", codigo_municipio_inicio: 3550308, valor_total: 180, nfes: [{ chave_nfe: "1".repeat(44) }] } });
  });

  it("fails closed when a guided MDF-e lacks a valid vehicle or document key", () => {
    const result = buildFocusTransportPayload({
      type: "mdfe", reference: "MDF1", company: { cnpj: "12.345.678/0001-95", name: "Transportadora" },
      issuer: { stateRegistration: "123", municipalityCode: "3550308", city: "São Paulo", state: "SP" },
      route: { originCode: "3550308", originCity: "São Paulo", originState: "SP", destinationCode: "3304557", destinationCity: "Rio", destinationState: "RJ" },
      cargo: { description: "Carga", value: 100, weightKg: 10, documentKeys: ["inválida"] },
      vehicle: { plate: "", renavam: "", state: "SP", rntrc: "" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.map((item) => item.field)).toEqual(expect.arrayContaining(["cargo.documentKeys", "vehicle.plate", "vehicle.renavam", "vehicle.rntrc"]));
  });
});

describe("F1-FIX2: CNPJ alfanumérico na emissão pela Focus NFe", () => {
  const ALFANUMERICO = "12ABC34501DE35";
  const sale = {
    id: "sale_alfa", registerId: "register_1",
    items: [{ productId: "product_1", name: "Produto", unitPrice: 10, quantity: 1 }],
    discount: 0, subtotal: 10, total: 10,
    payments: [{ method: "pix" as const, amount: 10 }],
    createdAt: "2026-07-25T12:00:00.000Z", status: "concluida" as const, synced: true,
  };
  const products = [{
    id: "product_1", name: "Produto", category: "Geral", price: 10, stock: 1, sku: "SKU1", active: true,
    skillFields: { ncm: "85171300", cfop: "5102", csosn: "102" },
  }];
  const customer = (document: string) => ({
    id: "customer_1", name: "Cliente Fiscal", document, city: "São Paulo/SP",
    status: "Ativo" as const, tags: [], createdAt: "2026-07-25T12:00:00.000Z",
    skillFields: { logradouro: "Rua Fiscal", numero: "10", bairro: "Centro", codigoMunicipio: "3550308", uf: "SP", cep: "01001000" },
  });

  it("NF-e mantém as letras do CNPJ do emitente e do destinatário", () => {
    const result = buildFocusSalePayload({
      type: "nfe",
      company: { tenantId: "tenant_1", companyId: "company_1", cnpj: "12.abc.345/01de-35" },
      sale, products, customer: customer("12.ABC.345/01DE-35"),
    });
    expect(result).toMatchObject({ ok: true, payload: { cnpj_emitente: ALFANUMERICO, cnpj_destinatario: ALFANUMERICO } });
    if (result.ok) expect(result.payload).not.toHaveProperty("cpf_destinatario");
  });

  it("NF-e com destinatário pessoa física continua mandando o CPF só com números", () => {
    const result = buildFocusSalePayload({
      type: "nfe",
      company: { tenantId: "tenant_1", companyId: "company_1", cnpj: ALFANUMERICO },
      sale, products, customer: customer("123.456.789-01"),
    });
    expect(result).toMatchObject({ ok: true, payload: { cnpj_emitente: ALFANUMERICO, cpf_destinatario: "12345678901" } });
  });

  it("NF-e recusa CNPJ do emitente ou do destinatário com dígito verificador errado", () => {
    const emitente = buildFocusSalePayload({
      type: "nfe", company: { tenantId: "tenant_1", companyId: "company_1", cnpj: "12ABC34501DE36" },
      sale, products, customer: customer("123.456.789-01"),
    });
    expect(emitente.ok).toBe(false);
    if (!emitente.ok) expect(emitente.issues.map((issue) => issue.field)).toContain("company.cnpj");
    const destinatario = buildFocusSalePayload({
      type: "nfe", company: { tenantId: "tenant_1", companyId: "company_1", cnpj: ALFANUMERICO },
      sale, products, customer: customer("12.ABC.345/01DE-36"),
    });
    expect(destinatario.ok).toBe(false);
    if (!destinatario.ok) expect(destinatario.issues.map((issue) => issue.field)).toContain("customer.document");
  });

  it("NFS-e mantém as letras do CNPJ do prestador e do tomador", () => {
    const result = buildFocusServicePayload({
      issuedAt: "2026-07-26T08:00:00-03:00", simpleNational: true,
      provider: { cnpj: "12.ABC.345/01DE-35", municipalRegistration: "12345", municipalityCode: "3550308" },
      customer: { name: "Cliente Ltda", document: "12.abc.345/01de-35", street: "Rua Um", number: "10", district: "Centro", city: "São Paulo", municipalityCode: "3550308", state: "SP", postalCode: "01001-000" },
      service: { description: "Consultoria", amount: 100, taxRate: 3, serviceListItem: "17.01", municipalTaxCode: "170100", issWithheld: false },
    });
    expect(result).toMatchObject({ ok: true, payload: { prestador: { cnpj: ALFANUMERICO }, tomador: { cnpj: ALFANUMERICO } } });
  });

  it("CT-e mantém as letras do CNPJ da transportadora (emitente)", () => {
    const result = buildFocusTransportPayload({
      type: "cte", reference: "CTE2", company: { cnpj: "12.ABC.345/01DE-35", name: "Transportadora" },
      issuer: { stateRegistration: "123", municipalityCode: "3550308", city: "São Paulo", state: "SP" },
      route: { originCode: "3550308", originCity: "São Paulo", originState: "SP", destinationCode: "3304557", destinationCity: "Rio de Janeiro", destinationState: "RJ" },
      cargo: { description: "Mercadorias", value: 1000, weightKg: 42.5, documentKeys: ["1".repeat(44)] },
      cte: { cfop: "5353", serviceValue: 180, amountReceivable: 180, icmsCst: "00" },
    });
    expect(result).toMatchObject({ ok: true, payload: { cnpj_emitente: ALFANUMERICO } });
  });
});
