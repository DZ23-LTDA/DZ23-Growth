import { useEffect } from "react";

import {
  COMPANY_EMAIL_GENERAL,
  COMPANY_FACEBOOK_URL,
  COMPANY_INSTAGRAM_URL,
  COMPANY_LEGAL_NAME,
  COMPANY_LOCATION,
  COMPANY_POSTAL_CODE,
  COMPANY_TAX_ID,
  COMPANY_WHATSAPP_DISPLAY,
} from "@/config/company";
import { PERGUNTAS_FREQUENTES } from "@/config/faq";

const ORIGEM = "https://www.dz23.com.br";
const ID_DO_SCRIPT = "dz23-dados-estruturados";

/**
 * Dados estruturados da organização e do site.
 *
 * Montados a partir de `@/config/company`, que já é a fonte única de contatos
 * e dados cadastrais. Duplicar CNPJ, endereço e telefone dentro do
 * `index.html` criaria uma segunda declaração para envelhecer sozinha — foi
 * exatamente assim que o canonical acabou apontando para a home em todas as
 * páginas.
 *
 * Só entra aqui o que é verificável: razão social, CNPJ, cidade, CEP, canais
 * de contato e perfis oficiais. Nada de avaliação, nota ou preço — dado que o
 * Google trata como afirmação factual e que ninguém consegue sustentar sem uma
 * fonte real por trás.
 *
 * O `useEffect` grava no `head`, e a pré-renderização captura o resultado: o
 * rastreador recebe o JSON-LD já no HTML, sem depender de executar script.
 */
export function StructuredData() {
  useEffect(() => {
    const [, cidade, estado] = /^(.*?)\s*-\s*(\w{2})$/u.exec(COMPANY_LOCATION) ?? [];

    const grafo = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          "@id": `${ORIGEM}/#organizacao`,
          name: "DZ23",
          legalName: COMPANY_LEGAL_NAME,
          taxID: COMPANY_TAX_ID,
          url: `${ORIGEM}/`,
          logo: `${ORIGEM}/assets/logo/og-cover.png`,
          email: COMPANY_EMAIL_GENERAL,
          telephone: COMPANY_WHATSAPP_DISPLAY,
          address: {
            "@type": "PostalAddress",
            addressLocality: cidade ?? COMPANY_LOCATION,
            addressRegion: estado ?? "GO",
            postalCode: COMPANY_POSTAL_CODE,
            addressCountry: "BR",
          },
          contactPoint: {
            "@type": "ContactPoint",
            contactType: "customer support",
            telephone: COMPANY_WHATSAPP_DISPLAY,
            email: COMPANY_EMAIL_GENERAL,
            availableLanguage: ["pt-BR"],
          },
          sameAs: [COMPANY_INSTAGRAM_URL, COMPANY_FACEBOOK_URL],
        },
        {
          "@type": "WebSite",
          "@id": `${ORIGEM}/#site`,
          url: `${ORIGEM}/`,
          name: "DZ23",
          inLanguage: "pt-BR",
          publisher: { "@id": `${ORIGEM}/#organizacao` },
        },
        {
          // A seção de dúvidas já existe na página, visível ao visitante. O
          // JSON-LD declara exatamente o mesmo texto, da mesma fonte — é o que
          // permite a um mecanismo de resposta citar a informação certa em vez
          // de deduzir a partir do resto da página.
          "@type": "FAQPage",
          "@id": `${ORIGEM}/#duvidas`,
          inLanguage: "pt-BR",
          mainEntity: PERGUNTAS_FREQUENTES.map(({ pergunta, resposta }) => ({
            "@type": "Question",
            name: pergunta,
            acceptedAnswer: { "@type": "Answer", text: resposta },
          })),
        },
        {
          "@type": "SoftwareApplication",
          "@id": `${ORIGEM}/#aplicacao`,
          name: "DZ23",
          applicationCategory: "BusinessApplication",
          operatingSystem: "Web, Android, iOS",
          inLanguage: "pt-BR",
          publisher: { "@id": `${ORIGEM}/#organizacao` },
          description:
            "Plataforma de CRM, atendimento, PDV, financeiro e automações "
            + "para pequenas e médias empresas. WhatsApp oficial e assistente Sofia em breve.",
        },
      ],
    };

    document.getElementById(ID_DO_SCRIPT)?.remove();
    const script = document.createElement("script");
    script.id = ID_DO_SCRIPT;
    script.type = "application/ld+json";
    script.textContent = JSON.stringify(grafo);
    document.head.appendChild(script);

    return () => document.getElementById(ID_DO_SCRIPT)?.remove();
  }, []);

  return null;
}
