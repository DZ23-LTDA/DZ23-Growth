import type { ContractTemplate } from "@/types/contract-templates";

/**
 * Biblioteca oficial de modelos DZ23.
 * Bodies enxutos em PT-BR com variáveis {{chave}}. Ao instanciar, o editor
 * substitui as variáveis pelos valores fornecidos pelo usuário.
 *
 * Preparado para receber centenas de modelos — só acrescentar entradas aqui
 * (ou trocar por um provider que baixe da API mantendo o mesmo contrato).
 */

const T = (o: Omit<ContractTemplate, "updatedAt" | "author" | "visibility" | "official">): ContractTemplate => ({
  ...o,
  updatedAt: "2026-06-15T12:00:00.000Z",
  author: "DZ23 Legal",
  visibility: "publico",
  official: true,
});

const CLIENT_VARS = [
  { key: "cliente_nome",    label: "Nome do cliente",    type: "text" as const, required: true },
  { key: "cliente_documento", label: "CPF/CNPJ do cliente", type: "cpfcnpj" as const, required: true },
  { key: "cliente_endereco", label: "Endereço do cliente", type: "text" as const },
];

const COMPANY_VARS = [
  { key: "empresa_nome",    label: "Nome da empresa",    type: "text" as const, required: true },
  { key: "empresa_cnpj",    label: "CNPJ da empresa",    type: "cpfcnpj" as const, required: true },
];

export const CONTRACT_TEMPLATES: ContractTemplate[] = [
  // ===== Empresarial =====
  T({
    id: "emp-acordo-socios",
    category: "empresarial",
    title: "Acordo de Sócios",
    summary: "Define direitos e deveres dos sócios, quotas, deliberações e saída.",
    tags: ["sócios", "governança"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      { key: "socio_a", label: "Sócio A", type: "text", required: true },
      { key: "socio_b", label: "Sócio B", type: "text", required: true },
      { key: "percentual_a", label: "% Sócio A", type: "number", required: true, default: "50" },
      { key: "percentual_b", label: "% Sócio B", type: "number", required: true, default: "50" },
    ],
    sections: [
      { id: "s1", title: "Partes",        body: "São partes deste acordo: {{socio_a}} e {{socio_b}}, sócios da {{empresa_nome}} (CNPJ {{empresa_cnpj}})." },
      { id: "s2", title: "Participação",  body: "A participação societária será: {{socio_a}} {{percentual_a}}% e {{socio_b}} {{percentual_b}}%." },
      { id: "s3", title: "Deliberações",  body: "Deliberações ordinárias exigem maioria simples; matérias relevantes exigem 75%." },
      { id: "s4", title: "Saída",         body: "Em caso de saída, aplica-se direito de preferência aos demais sócios." },
    ],
  }),
  T({
    id: "emp-alteracao-contratual",
    category: "empresarial",
    title: "Alteração de Contrato Social",
    summary: "Modelo para alteração de capital, endereço ou objeto social.",
    tags: ["contrato social", "junta"],
    version: "1.0",
    variables: [...COMPANY_VARS, { key: "motivo", label: "Motivo da alteração", type: "text", required: true }],
    sections: [
      { id: "s1", title: "Objeto",       body: "Fica alterado o contrato social da {{empresa_nome}} (CNPJ {{empresa_cnpj}}) pelo seguinte motivo: {{motivo}}." },
      { id: "s2", title: "Consolidação", body: "As demais cláusulas permanecem inalteradas e o contrato é ora consolidado." },
    ],
  }),

  // ===== Trabalho =====
  T({
    id: "trab-clt",
    category: "trabalho",
    title: "Contrato de Trabalho CLT",
    summary: "Admissão em regime CLT com jornada e remuneração.",
    tags: ["CLT", "admissão"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      { key: "empregado_nome", label: "Nome do empregado", type: "text", required: true },
      { key: "cargo",   label: "Cargo",   type: "text", required: true },
      { key: "salario", label: "Salário", type: "currency", required: true },
      { key: "admissao", label: "Data de admissão", type: "date", required: true },
    ],
    sections: [
      { id: "s1", title: "Partes",       body: "Empregadora: {{empresa_nome}} (CNPJ {{empresa_cnpj}}). Empregado: {{empregado_nome}}." },
      { id: "s2", title: "Cargo",        body: "O empregado exercerá a função de {{cargo}} a partir de {{admissao}}." },
      { id: "s3", title: "Remuneração",  body: "Salário mensal de R$ {{salario}}, pagos até o 5º dia útil." },
      { id: "s4", title: "Jornada",      body: "Jornada de 44h semanais nos termos do art. 58 da CLT." },
    ],
  }),
  T({
    id: "trab-estagio",
    category: "trabalho",
    title: "Termo de Estágio",
    summary: "Contrato de estágio conforme Lei 11.788/2008.",
    tags: ["estágio", "educacional"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      { key: "estagiario_nome", label: "Nome do estagiário", type: "text", required: true },
      { key: "instituicao", label: "Instituição de ensino", type: "text", required: true },
      { key: "bolsa", label: "Bolsa mensal", type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto",   body: "Estágio de {{estagiario_nome}}, aluno da {{instituicao}}, na {{empresa_nome}}." },
      { id: "s2", title: "Jornada",  body: "Jornada de até 30h semanais, sem vínculo empregatício." },
      { id: "s3", title: "Bolsa",    body: "Bolsa-auxílio mensal de R$ {{bolsa}}, com auxílio-transporte." },
    ],
  }),
  T({
    id: "trab-pj",
    category: "trabalho",
    title: "Contrato PJ",
    summary: "Prestação de serviços autônomos por pessoa jurídica.",
    tags: ["PJ", "autônomo"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      { key: "prestador_pj",   label: "Prestador (PJ)", type: "text", required: true },
      { key: "prestador_cnpj", label: "CNPJ do prestador", type: "cpfcnpj", required: true },
      { key: "escopo", label: "Escopo dos serviços", type: "text", required: true },
      { key: "valor_mensal", label: "Valor mensal", type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Partes", body: "Contratante: {{empresa_nome}} (CNPJ {{empresa_cnpj}}). Contratada: {{prestador_pj}} (CNPJ {{prestador_cnpj}})." },
      { id: "s2", title: "Escopo", body: "{{escopo}}" },
      { id: "s3", title: "Remuneração", body: "R$ {{valor_mensal}} mensais mediante nota fiscal." },
      { id: "s4", title: "Inexistência de vínculo", body: "As partes reconhecem que não há vínculo empregatício." },
    ],
  }),

  // ===== Prestação de Serviços =====
  T({
    id: "srv-consultoria",
    category: "prestacao-servicos",
    title: "Consultoria Especializada",
    summary: "Serviços de consultoria por escopo ou horas.",
    tags: ["consultoria"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "escopo", label: "Escopo", type: "text", required: true },
      { key: "valor",  label: "Valor total", type: "currency", required: true },
      { key: "prazo",  label: "Prazo",  type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto",     body: "Consultoria a favor de {{cliente_nome}} ({{cliente_documento}}) no seguinte escopo: {{escopo}}." },
      { id: "s2", title: "Prazo",      body: "Execução em {{prazo}}." },
      { id: "s3", title: "Remuneração", body: "R$ {{valor}} conforme cronograma financeiro anexo." },
    ],
  }),
  T({
    id: "srv-freelancer",
    category: "prestacao-servicos",
    title: "Freelancer por Projeto",
    summary: "Trabalho pontual com entregáveis fixos.",
    tags: ["freelancer", "projeto"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "entregaveis", label: "Entregáveis", type: "text", required: true },
      { key: "valor", label: "Valor", type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto",       body: "Execução dos entregáveis: {{entregaveis}}, para {{cliente_nome}}." },
      { id: "s2", title: "Pagamento",    body: "Pagamento total de R$ {{valor}} contra entrega e aceite." },
      { id: "s3", title: "Propriedade",  body: "A propriedade intelectual dos entregáveis transfere-se com o pagamento integral." },
    ],
  }),

  // ===== Financeiro =====
  T({
    id: "fin-mutuo",
    category: "financeiro",
    title: "Contrato de Mútuo",
    summary: "Empréstimo de dinheiro com juros e prazo definidos.",
    tags: ["empréstimo", "mútuo"],
    version: "1.0",
    variables: [
      { key: "mutuante",  label: "Mutuante",  type: "text", required: true },
      { key: "mutuario",  label: "Mutuário",  type: "text", required: true },
      { key: "valor",     label: "Valor",     type: "currency", required: true },
      { key: "juros",     label: "Juros (% a.m.)", type: "number", required: true, default: "1" },
      { key: "vencimento", label: "Vencimento", type: "date", required: true },
    ],
    sections: [
      { id: "s1", title: "Partes", body: "{{mutuante}} (mutuante) empresta a {{mutuario}} (mutuário)." },
      { id: "s2", title: "Valor",  body: "Valor mutuado de R$ {{valor}}, com juros de {{juros}}% ao mês." },
      { id: "s3", title: "Vencimento", body: "Pagamento integral em {{vencimento}}." },
    ],
  }),
  T({
    id: "fin-confissao-divida",
    category: "financeiro",
    title: "Confissão de Dívida",
    summary: "Reconhecimento de dívida com plano de pagamento.",
    tags: ["dívida", "parcelamento"],
    version: "1.0",
    variables: [
      { key: "devedor",  label: "Devedor",  type: "text", required: true },
      { key: "credor",   label: "Credor",   type: "text", required: true },
      { key: "valor",    label: "Valor total", type: "currency", required: true },
      { key: "parcelas", label: "Nº de parcelas", type: "number", required: true, default: "12" },
    ],
    sections: [
      { id: "s1", title: "Confissão", body: "{{devedor}} confessa dever a {{credor}} o valor de R$ {{valor}}." },
      { id: "s2", title: "Pagamento", body: "Pagamento em {{parcelas}} parcelas mensais e sucessivas." },
    ],
  }),

  // ===== Imobiliário =====
  T({
    id: "imo-locacao-residencial",
    category: "imobiliario",
    title: "Locação Residencial",
    summary: "Locação de imóvel residencial por prazo determinado.",
    tags: ["locação", "residencial"],
    version: "1.0",
    variables: [
      { key: "locador",  label: "Locador",  type: "text", required: true },
      { key: "locatario", label: "Locatário", type: "text", required: true },
      { key: "imovel",   label: "Endereço do imóvel", type: "text", required: true },
      { key: "aluguel",  label: "Aluguel mensal", type: "currency", required: true },
      { key: "prazo_meses", label: "Prazo (meses)", type: "number", required: true, default: "30" },
    ],
    sections: [
      { id: "s1", title: "Objeto",  body: "Locação do imóvel situado em {{imovel}}, do locador {{locador}} para o locatário {{locatario}}." },
      { id: "s2", title: "Aluguel", body: "Aluguel mensal de R$ {{aluguel}}, com reajuste anual pelo IPCA." },
      { id: "s3", title: "Prazo",   body: "Vigência de {{prazo_meses}} meses." },
    ],
  }),
  T({
    id: "imo-compra-venda",
    category: "imobiliario",
    title: "Compromisso de Compra e Venda",
    summary: "Promessa de venda com sinal e escritura definitiva.",
    tags: ["compra", "venda"],
    version: "1.0",
    variables: [
      { key: "vendedor",  label: "Vendedor",  type: "text", required: true },
      { key: "comprador", label: "Comprador", type: "text", required: true },
      { key: "imovel",    label: "Imóvel",    type: "text", required: true },
      { key: "preco",     label: "Preço",     type: "currency", required: true },
      { key: "sinal",     label: "Sinal",     type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto", body: "Compromisso de venda do imóvel {{imovel}} de {{vendedor}} para {{comprador}} por R$ {{preco}}." },
      { id: "s2", title: "Sinal",  body: "Sinal e princípio de pagamento de R$ {{sinal}}, imputado no preço." },
    ],
  }),

  // ===== LGPD =====
  T({
    id: "lgpd-operador",
    category: "lgpd",
    title: "Termo de Operador (LGPD)",
    summary: "Regula tratamento de dados por operador terceirizado.",
    tags: ["LGPD", "operador"],
    version: "1.0",
    variables: [
      { key: "controlador", label: "Controlador", type: "text", required: true },
      { key: "operador",    label: "Operador",    type: "text", required: true },
      { key: "finalidade",  label: "Finalidade",  type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Papéis",       body: "{{controlador}} atua como controlador; {{operador}} como operador de dados." },
      { id: "s2", title: "Finalidade",   body: "Tratamento restrito à finalidade: {{finalidade}}." },
      { id: "s3", title: "Segurança",    body: "O operador adotará medidas técnicas e administrativas adequadas (art. 46, LGPD)." },
    ],
  }),
  T({
    id: "lgpd-consentimento",
    category: "lgpd",
    title: "Termo de Consentimento",
    summary: "Consentimento explícito para tratamento de dados.",
    tags: ["consentimento"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "finalidade", label: "Finalidade", type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Consentimento", body: "{{cliente_nome}} ({{cliente_documento}}) consente com o tratamento de seus dados para: {{finalidade}}." },
      { id: "s2", title: "Revogação",     body: "O consentimento pode ser revogado a qualquer momento." },
    ],
  }),

  // ===== RH =====
  T({
    id: "rh-codigo-conduta",
    category: "rh",
    title: "Código de Conduta",
    summary: "Regras internas de comportamento e ética.",
    tags: ["conduta", "ética"],
    version: "1.0",
    variables: [...COMPANY_VARS],
    sections: [
      { id: "s1", title: "Propósito", body: "Este código orienta a conduta dos colaboradores da {{empresa_nome}}." },
      { id: "s2", title: "Princípios", body: "Integridade, respeito, transparência e cumprimento da lei." },
    ],
  }),
  T({
    id: "rh-nda-interno",
    category: "rh",
    title: "Acordo de Confidencialidade Interno",
    summary: "Colaborador se compromete a proteger informações sensíveis.",
    tags: ["NDA", "confidencialidade"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      { key: "colaborador", label: "Colaborador", type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto", body: "{{colaborador}} compromete-se a manter sigilo sobre informações confidenciais da {{empresa_nome}}." },
      { id: "s2", title: "Prazo",  body: "A obrigação persiste por 5 anos após o término do contrato." },
    ],
  }),

  // ===== Jurídico =====
  T({
    id: "jur-honorarios",
    category: "juridico",
    title: "Honorários Advocatícios",
    summary: "Contratação de advogado por causa/consultivo.",
    tags: ["honorários", "advogado"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "advogado", label: "Advogado(a)", type: "text", required: true },
      { key: "oab",      label: "OAB",         type: "text", required: true },
      { key: "valor",    label: "Honorários",  type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Partes",     body: "Contratante: {{cliente_nome}}. Contratado(a): {{advogado}}, OAB {{oab}}." },
      { id: "s2", title: "Honorários", body: "R$ {{valor}}, pagos conforme cronograma anexo." },
    ],
  }),

  // ===== Procurações =====
  T({
    id: "proc-ad-negotia",
    category: "procuracoes",
    title: "Procuração Ad Negotia",
    summary: "Poderes gerais para gestão de negócios.",
    tags: ["procuração"],
    version: "1.0",
    variables: [
      { key: "outorgante",  label: "Outorgante",  type: "text", required: true },
      { key: "outorgado",   label: "Outorgado",   type: "text", required: true },
      { key: "poderes",     label: "Poderes específicos", type: "text" },
    ],
    sections: [
      { id: "s1", title: "Outorga", body: "{{outorgante}} outorga a {{outorgado}} os poderes: {{poderes}}." },
    ],
  }),

  // ===== Saúde =====
  T({
    id: "sau-consentimento",
    category: "saude",
    title: "Termo de Consentimento Livre e Esclarecido",
    summary: "Consentimento para procedimento clínico.",
    tags: ["TCLE", "clínica"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "procedimento", label: "Procedimento", type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto",    body: "{{cliente_nome}} ({{cliente_documento}}) consente com o procedimento: {{procedimento}}." },
      { id: "s2", title: "Riscos",    body: "Foram esclarecidos riscos, benefícios e alternativas." },
    ],
  }),

  // ===== Tecnologia =====
  T({
    id: "tec-saas",
    category: "tecnologia",
    title: "Assinatura SaaS",
    summary: "Contratação de software como serviço.",
    tags: ["SaaS", "software"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "produto", label: "Produto/Plano", type: "text", required: true },
      { key: "mensalidade", label: "Mensalidade", type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto",       body: "Assinatura do plano {{produto}} por {{cliente_nome}}." },
      { id: "s2", title: "Mensalidade",  body: "R$ {{mensalidade}} mensais, com renovação automática." },
      { id: "s3", title: "SLA",          body: "SLA de 99,5% mensal, medido em janela contínua." },
    ],
  }),
  T({
    id: "tec-nda",
    category: "tecnologia",
    title: "NDA — Acordo de Confidencialidade",
    summary: "Confidencialidade mútua entre partes técnicas.",
    tags: ["NDA"],
    version: "1.0",
    variables: [
      { key: "parte_a", label: "Parte A", type: "text", required: true },
      { key: "parte_b", label: "Parte B", type: "text", required: true },
      { key: "prazo_meses", label: "Prazo (meses)", type: "number", required: true, default: "24" },
    ],
    sections: [
      { id: "s1", title: "Objeto", body: "{{parte_a}} e {{parte_b}} trocarão informações confidenciais sob sigilo." },
      { id: "s2", title: "Prazo",  body: "A obrigação persiste por {{prazo_meses}} meses após o encerramento." },
    ],
  }),
  T({
    id: "tec-desenvolvimento",
    category: "tecnologia",
    title: "Desenvolvimento de Software",
    summary: "Contrato de desenvolvimento por escopo.",
    tags: ["dev", "software"],
    version: "1.0",
    variables: [
      ...CLIENT_VARS,
      { key: "escopo", label: "Escopo",  type: "text", required: true },
      { key: "prazo",  label: "Prazo",   type: "text", required: true },
      { key: "valor",  label: "Valor",   type: "currency", required: true },
    ],
    sections: [
      { id: "s1", title: "Escopo", body: "Desenvolvimento para {{cliente_nome}}: {{escopo}}." },
      { id: "s2", title: "Prazo",  body: "Entrega em {{prazo}}." },
      { id: "s3", title: "Valor",  body: "R$ {{valor}} conforme marcos." },
    ],
  }),

  // ===== Comercial =====
  T({
    id: "com-representacao",
    category: "comercial",
    title: "Representação Comercial",
    summary: "Representante comercial autônomo (Lei 4.886/65).",
    tags: ["representação"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      { key: "representante", label: "Representante", type: "text", required: true },
      { key: "comissao", label: "Comissão (%)", type: "number", required: true, default: "5" },
    ],
    sections: [
      { id: "s1", title: "Partes", body: "{{empresa_nome}} contrata {{representante}} como representante comercial autônomo." },
      { id: "s2", title: "Comissão", body: "Comissão de {{comissao}}% sobre pedidos aprovados." },
    ],
  }),

  // ===== Consumidor =====
  T({
    id: "cons-adesao",
    category: "consumidor",
    title: "Contrato de Adesão",
    summary: "Modelo padrão para relação de consumo (CDC).",
    tags: ["CDC", "adesão"],
    version: "1.0",
    variables: [
      ...COMPANY_VARS,
      ...CLIENT_VARS,
      { key: "produto", label: "Produto/Serviço", type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Objeto",  body: "Fornecimento de {{produto}} pela {{empresa_nome}} ao consumidor {{cliente_nome}}." },
      { id: "s2", title: "Direitos", body: "Aplicam-se as normas do Código de Defesa do Consumidor." },
    ],
  }),

  // ===== Administrativo =====
  T({
    id: "adm-cooperacao",
    category: "administrativo",
    title: "Termo de Cooperação",
    summary: "Cooperação entre entidades sem transferência de recursos.",
    tags: ["cooperação"],
    version: "1.0",
    variables: [
      { key: "entidade_a", label: "Entidade A", type: "text", required: true },
      { key: "entidade_b", label: "Entidade B", type: "text", required: true },
      { key: "objeto",     label: "Objeto",     type: "text", required: true },
    ],
    sections: [
      { id: "s1", title: "Partes",  body: "{{entidade_a}} e {{entidade_b}} celebram cooperação técnica." },
      { id: "s2", title: "Objeto",  body: "{{objeto}}" },
    ],
  }),
];
