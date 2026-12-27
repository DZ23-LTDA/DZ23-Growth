/**
 * As páginas públicas e indexáveis do site, com os metadados de cada uma.
 *
 * Fonte única para o pré-render (`scripts/prerender.mjs`) e para os testes da
 * superfície pública. Nada atrás de autenticação, nada transacional.
 *
 * Cada página precisa do seu próprio título, descrição e canonical. O
 * `index.html` traz os da home, e a captura os copiava para todas as páginas:
 * /termos, /privacidade e /excluir-conta declaravam ao Google que a versão
 * canônica delas era a home, com o mesmo <title> nas quatro. F1-B5 (A22): o
 * mesmo valia para o cartão do Twitter/X, que não era reescrito.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ORIGEM_PUBLICA = 'https://www.dz23.com.br';

/**
 * F1-FIX1: dias grátis da fonte única (`TRIAL_DAYS` em backend/shared/src/plan-matrix.ts). Lido do
 * texto do arquivo porque este script roda no Node puro (o .ts importa outros .ts com sufixo .js).
 * Se a constante sumir ou mudar de forma, o pré-render falha em vez de publicar um número velho.
 */
function lerDiasGratis() {
  const fonte = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../backend/shared/src/plan-matrix.ts'), 'utf8');
  const encontrado = /^export const TRIAL_DAYS = (\d+);$/mu.exec(fonte);
  if (!encontrado) throw new Error('TRIAL_DAYS não encontrado em backend/shared/src/plan-matrix.ts');
  return Number(encontrado[1]);
}

export const DIAS_GRATIS = lerDiasGratis();

export const PAGINAS_PUBLICAS = [
  {
    rota: '/',
    arquivo: 'index.html',
    titulo: 'DZ23 — CRM, atendimento e automação com IA',
    descricao: 'DZ23 — CRM, atendimento, PDV, financeiro e automações em uma plataforma empresarial. WhatsApp oficial e assistente Sofia em breve.',
  },
  {
    rota: '/precos',
    arquivo: 'precos/index.html',
    titulo: 'Planos e preços — DZ23',
    descricao: `Planos do DZ23 com ${DIAS_GRATIS} dias grátis, sem cartão: compare usuários, empresas, WhatsApp, notas fiscais e Sofia por ciclo de cobrança.`,
  },
  {
    rota: '/termos',
    arquivo: 'termos/index.html',
    titulo: 'Termos de Uso — DZ23',
    descricao: 'Condições de uso da plataforma DZ23: contratação, responsabilidades, pagamento e encerramento.',
  },
  {
    rota: '/privacidade',
    arquivo: 'privacidade/index.html',
    titulo: 'Política de Privacidade — DZ23',
    descricao: 'Como o DZ23 trata dados pessoais: bases legais, retenção, segurança e direitos do titular pela LGPD.',
  },
  {
    rota: '/excluir-conta',
    arquivo: 'excluir-conta/index.html',
    titulo: 'Excluir conta — DZ23',
    descricao: 'Como solicitar a exclusão da sua conta DZ23 e o que acontece com os dados depois do pedido.',
  },
];

export function urlCanonica(rota) {
  return rota === '/' ? `${ORIGEM_PUBLICA}/` : `${ORIGEM_PUBLICA}${rota}`;
}

function escaparAtributo(valor) {
  return valor.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

/**
 * Grava título, descrição, canonical, og:* e twitter:* próprios da página.
 * Falha alto se uma tag esperada sumiu do HTML: substituição silenciosa que
 * não casa deixaria o metadado errado no ar sem nenhum sinal.
 */
export function comMetadadosProprios(html, { rota, titulo, descricao }) {
  const url = urlCanonica(rota);
  const tituloSeguro = escaparAtributo(titulo);
  const descricaoSegura = escaparAtributo(descricao);
  const trocar = (texto, padrao, substituto) => {
    if (!padrao.test(texto)) {
      throw new Error(`${rota}: não encontrei ${padrao} no HTML — o metadado ficaria errado em silêncio.`);
    }
    return texto.replace(padrao, substituto);
  };

  let saida = trocar(html, /<title>[\s\S]*?<\/title>/u, `<title>${tituloSeguro}</title>`);
  saida = trocar(saida, /<link[^>]*rel="canonical"[^>]*>/u, `<link rel="canonical" href="${url}">`);
  saida = trocar(saida, /<meta[^>]*property="og:url"[^>]*>/u, `<meta property="og:url" content="${url}">`);
  saida = trocar(saida, /<meta[^>]*name="description"[^>]*>/u, `<meta name="description" content="${descricaoSegura}">`);
  saida = trocar(saida, /<meta[^>]*property="og:title"[^>]*>/u, `<meta property="og:title" content="${tituloSeguro}">`);
  saida = trocar(saida, /<meta[^>]*property="og:description"[^>]*>/u, `<meta property="og:description" content="${descricaoSegura}">`);
  saida = trocar(saida, /<meta[^>]*name="twitter:title"[^>]*>/u, `<meta name="twitter:title" content="${tituloSeguro}">`);
  saida = trocar(saida, /<meta[^>]*name="twitter:description"[^>]*>/u, `<meta name="twitter:description" content="${descricaoSegura}">`);
  return saida;
}
