/**
 * FIX-F5-O4 (B2): o recorte de depósitos do inventário e da produção é OBRIGATÓRIO (sem ele, nada é visível). Nos testes do
 * serviço, quem age vê a empresa inteira só quando o teste diz isso explicitamente com este recorte.
 */
export const TODA_A_EMPRESA = Object.freeze({ visible: (_locationId: string): boolean => true });
