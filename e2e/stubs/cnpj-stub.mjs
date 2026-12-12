// F1-J2 — base de CNPJ FALSA para o teste de primeiro uso (e2e/first-use.spec.ts).
//
// Responde no formato da BrasilAPI (`GET <CNPJ_LOOKUP_BASE_URL>/<cnpj>`), só em https e só em
// 127.0.0.1. O backend local fala com ela porque roda com CNPJ_LOOKUP_ALLOW_LOOPBACK=true (exceção
// que o env recusa em produção) e confia no certificado de teste via NODE_EXTRA_CA_CERTS.
//
// Três casos, todos com dígitos verificadores válidos:
//   - comércio, CNAE 4712-1/00 (minimercado)       → ramo sugerido "Comércio · Minimercado"
//   - serviços, CNAE 6201-5/01 (desenvolvimento)   → ramo sugerido "Serviços · Serviços profissionais"
//   - CNPJ válido que a base não conhece            → 404 (o app segue no preenchimento manual)
//
// Uso isolado: node e2e/stubs/cnpj-stub.mjs <porta> <chave.pem> <certificado.pem>
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { pathToFileURL } from 'node:url';

export const CNPJ_BASE_PATH = '/api/cnpj/v1';

export const CNPJ_COMERCIO = '47120001000133';
export const CNPJ_SERVICOS = '62010001000174';
export const CNPJ_DESCONHECIDO = '40400001000148';
/** F2-J2: cliente pessoa jurídica dos testes de venda; final 0 = "sem restrição" no simulador da Serasa. */
export const CNPJ_CLIENTE_F2 = '24010024000190';

const FIXTURES = {
  [CNPJ_COMERCIO]: {
    cnpj: CNPJ_COMERCIO,
    razao_social: 'MERCADINHO PRIMEIRO USO LTDA',
    nome_fantasia: 'Mercadinho Primeiro Uso',
    descricao_situacao_cadastral: 'ATIVA',
    data_inicio_atividade: '2020-03-02',
    cnae_fiscal: 4712100,
    cnae_fiscal_descricao: 'Comércio varejista de mercadorias em geral, com predominância de produtos alimentícios - minimercados, mercearias e armazéns',
    cnaes_secundarios: [{ codigo: 4721102, descricao: 'Padaria e confeitaria com predominância de revenda' }],
    natureza_juridica: 'Sociedade Empresária Limitada',
    opcao_pelo_simples: true,
    opcao_pelo_mei: false,
    logradouro: 'RUA DO TESTE',
    numero: '100',
    complemento: '',
    bairro: 'CENTRO',
    municipio: 'SAO PAULO',
    codigo_municipio_ibge: 3550308,
    uf: 'SP',
    cep: '01001000',
    email: null,
    ddd_telefone_1: '1130000000',
  },
  [CNPJ_SERVICOS]: {
    cnpj: CNPJ_SERVICOS,
    razao_social: 'ESCRITORIO PRIMEIRO USO LTDA',
    nome_fantasia: 'Escritório Primeiro Uso',
    descricao_situacao_cadastral: 'ATIVA',
    data_inicio_atividade: '2019-08-15',
    cnae_fiscal: 6201501,
    cnae_fiscal_descricao: 'Desenvolvimento de programas de computador sob encomenda',
    cnaes_secundarios: [],
    natureza_juridica: 'Sociedade Empresária Limitada',
    opcao_pelo_simples: true,
    opcao_pelo_mei: false,
    logradouro: 'AVENIDA DO TESTE',
    numero: '200',
    complemento: 'SALA 3',
    bairro: 'CENTRO',
    municipio: 'SAO PAULO',
    codigo_municipio_ibge: 3550308,
    uf: 'SP',
    cep: '01001000',
    email: null,
    ddd_telefone_1: '1130000001',
  },
  [CNPJ_CLIENTE_F2]: {
    cnpj: CNPJ_CLIENTE_F2,
    razao_social: 'CLIENTE APROVADO DO TESTE LTDA',
    nome_fantasia: 'Cliente Aprovado',
    descricao_situacao_cadastral: 'ATIVA',
    data_inicio_atividade: '2018-05-10',
    cnae_fiscal: 4744099,
    cnae_fiscal_descricao: 'Comércio varejista de materiais de construção em geral',
    cnaes_secundarios: [],
    natureza_juridica: 'Sociedade Empresária Limitada',
    opcao_pelo_simples: true,
    opcao_pelo_mei: false,
    logradouro: 'RUA DO CLIENTE',
    numero: '300',
    complemento: '',
    bairro: 'CENTRO',
    municipio: 'SAO PAULO',
    codigo_municipio_ibge: 3550308,
    uf: 'SP',
    cep: '01001000',
    email: null,
    ddd_telefone_1: '1130000002',
  },
};

/**
 * F4-M9: CNPJs SINTÉTICOS desta execução (um por empresa que o teste cria pela tela), com o CNAE que sugere o ramo — a pilha
 * da F4 registra antes de subir o backend. Mesmo formato da BrasilAPI dos casos fixos acima.
 */
const RUN_FIXTURES = new Map();
export function registerCnpjFixture(payload) {
  RUN_FIXTURES.set(String(payload.cnpj).toUpperCase(), payload);
}

/** Pedidos recebidos (para o teste conferir que a consulta passou mesmo pelo stub). */
export const cnpjRequests = [];

/** Trata um pedido; devolve `false` se o caminho não é da base de CNPJ. */
export function handleCnpjRequest(request, response) {
  const url = new URL(request.url ?? '/', 'https://127.0.0.1');
  if (!url.pathname.startsWith(`${CNPJ_BASE_PATH}/`)) return false;
  const cnpj = decodeURIComponent(url.pathname.slice(CNPJ_BASE_PATH.length + 1)).toUpperCase();
  cnpjRequests.push({ cnpj, at: new Date().toISOString() });
  const payload = FIXTURES[cnpj] ?? RUN_FIXTURES.get(cnpj);
  if (request.method !== 'GET') {
    response.writeHead(405, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ message: 'method not allowed' }));
  } else if (payload) {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(payload));
  } else {
    response.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ message: `CNPJ ${cnpj} não encontrado.`, type: 'not_found', name: 'CnpjPromiseError' }));
  }
  return true;
}

export function startCnpjStub({ port, key, cert, host = '127.0.0.1' }) {
  const server = createServer({ key, cert }, (request, response) => {
    if (!handleCnpjRequest(request, response)) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ message: 'rota desconhecida no stub' }));
    }
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [port, keyPath, certPath] = process.argv.slice(2);
  if (!port || !keyPath || !certPath) throw new Error('uso: node e2e/stubs/cnpj-stub.mjs <porta> <chave.pem> <certificado.pem>');
  const server = await startCnpjStub({ port: Number(port), key: readFileSync(keyPath), cert: readFileSync(certPath) });
  console.log(`stub de CNPJ em https://127.0.0.1:${server.address().port}${CNPJ_BASE_PATH}`);
}
