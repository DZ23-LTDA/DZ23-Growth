/**
 * Contatos oficiais DZ23.
 *
 * Fonte única — nunca hardcodar WhatsApp/e-mails direto nas páginas.
 * Sempre importar destes helpers.
 */

// WhatsApp oficial DZ23 — +55 61 98100-3000 (E.164 sem "+").
export const COMPANY_WHATSAPP_NUMBER = "5561981003000";
export const COMPANY_WHATSAPP_DISPLAY = "+55 61 98100-3000";

export const COMPANY_EMAIL_GENERAL = "contato@dz23.com.br";
export const COMPANY_LEGAL_NAME = "LEANDRO MARCOS PRADO LTDA";
export const COMPANY_TAX_ID = "64.339.333/0001-22";
export const COMPANY_LOCATION = "Águas Lindas de Goiás - GO";
export const COMPANY_POSTAL_CODE = "72925-009";
export const COMPANY_INSTAGRAM_URL = "https://www.instagram.com/dz23_oficial/";
export const COMPANY_FACEBOOK_URL = "https://www.facebook.com/share/1CAZqbzEdr/";

const DEFAULT_WHATSAPP_MESSAGE = "Olá, quero conhecer os planos do DZ23.";

export function buildWhatsappLink(message: string = DEFAULT_WHATSAPP_MESSAGE): string {
  return `https://wa.me/${COMPANY_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

export function buildMailtoGeneral(subject = "Contato DZ23"): string {
  return `mailto:${COMPANY_EMAIL_GENERAL}?subject=${encodeURIComponent(subject)}`;
}
