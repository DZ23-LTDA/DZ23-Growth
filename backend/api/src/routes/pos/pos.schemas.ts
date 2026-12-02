import { z } from 'zod';

import { isPosMoney } from '../../commissions/pos-commission.bridge.js';

const POS_MONEY_MESSAGE = 'Valor em reais com no máximo 2 casas decimais.';

/**
 * F2-FIX17: o PDV principal (finalizar venda, abrir/fechar caixa e movimentos) segue a mesma regra do PDV
 * avançado — no máximo 2 casas (tolerante ao ruído de float), mais casas → 400 em vez de arredondar depois.
 *
 * F2-FIX19 (parecer Codex da FIX17/18, achado 4): número ou texto numérico decimal ("10.50", como os
 * formulários mandam). `z.coerce.number()` transformava null e '' em 0 e true em 1; agora null, vazio,
 * booleano, objeto e texto fora do formato (vírgula, hexadecimal, expoente) → 400.
 */
const NUMERIC_TEXT = /^\s*-?\d+(?:\.\d+)?\s*$/u;
const numericInput = z.union([
  z.number(),
  z.string().regex(NUMERIC_TEXT, { message: 'Informe um número (ex.: 10.50).' }).transform(Number),
]);
const nonNegativeMoneySchema = numericInput.pipe(z.number().finite().min(0).refine(isPosMoney, { message: POS_MONEY_MESSAGE }));
const positiveMoneySchema = numericInput.pipe(z.number().finite().gt(0).refine(isPosMoney, { message: POS_MONEY_MESSAGE }));

/**
 * F2-FIX13: dinheiro do PDV avançado (orçamento e venda suspensa) em reais, não negativo e com no máximo
 * 2 casas (tolerante ao ruído de float). Mais casas: 400 em vez de arredondar em silêncio.
 */
export const posAdvancedMoneySchema = z.number().finite().nonnegative()
  .refine(isPosMoney, { message: POS_MONEY_MESSAGE });

export const posCompanyQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
  businessUnitId: z.string().trim().uuid().optional(),
});

export const posIdParamsSchema = z.object({
  id: z.string().trim().uuid(),
});

export const openRegisterBodySchema = z.object({
  operator: z.string().trim().min(1).max(160),
  initialAmount: nonNegativeMoneySchema,
  businessUnitId: z.string().trim().uuid().optional(),
}).strict();

export const closeRegisterBodySchema = z.object({
  informedAmount: nonNegativeMoneySchema,
  notes: z.string().trim().max(1000).optional(),
}).strict();

export const cashMovementBodySchema = z.object({
  type: z.enum(['sangria', 'suprimento']),
  amount: positiveMoneySchema,
  reason: z.string().trim().max(500).optional(),
  operator: z.string().trim().min(1).max(160),
  businessUnitId: z.string().trim().uuid().optional(),
}).strict();

export const saleItemSchema = z.object({
  productId: z.string().trim().min(1).max(160),
  name: z.string().trim().min(1).max(240),
  unitPrice: nonNegativeMoneySchema,
  quantity: numericInput.pipe(z.number().finite().gt(0)),
  discount: nonNegativeMoneySchema.optional(),
}).strict();

export const salePaymentSchema = z.object({
  method: z.enum(['dinheiro', 'pix', 'debito', 'credito', 'vale', 'voucher', 'fiado', 'crediario', 'link']),
  amount: positiveMoneySchema,
  installments: numericInput.pipe(z.number().int().min(1).max(120)).optional(),
}).strict();

export const finalizeSaleBodySchema = z.object({
  items: z.array(saleItemSchema).min(1).max(500),
  payments: z.array(salePaymentSchema).min(1).max(20),
  discount: nonNegativeMoneySchema,
  subtotal: nonNegativeMoneySchema,
  total: nonNegativeMoneySchema,
  clientId: z.string().trim().min(1).max(160).optional(),
  vendor: z.string().trim().min(1).max(160).optional(),
  observations: z.string().trim().max(2000).optional(),
  businessUnitId: z.string().trim().uuid().optional(),
}).strict().superRefine((value, ctx) => {
  const itemsSubtotal = value.items.reduce(
    (total, item) => total + item.unitPrice * item.quantity - (item.discount ?? 0),
    0,
  );
  const expectedTotal = Math.max(0, itemsSubtotal - value.discount);
  const paid = value.payments.reduce((total, payment) => total + payment.amount, 0);

  if (Math.abs(itemsSubtotal - value.subtotal) > 0.01) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['subtotal'],
      message: 'Subtotal does not match sale items.',
    });
  }
  if (Math.abs(expectedTotal - value.total) > 0.01) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['total'],
      message: 'Total does not match subtotal minus discount.',
    });
  }
  if (paid + 0.01 < value.total) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['payments'],
      message: 'Payments are lower than sale total.',
    });
  }
});

export const cancelSaleBodySchema = z.object({
  reason: z.string().trim().min(1).max(1000),
  operator: z.string().trim().min(1).max(160),
}).strict();

export type OpenRegisterBody = z.infer<typeof openRegisterBodySchema>;
export type CloseRegisterBody = z.infer<typeof closeRegisterBodySchema>;
export type CashMovementBody = z.infer<typeof cashMovementBodySchema>;
export type FinalizeSaleBody = z.infer<typeof finalizeSaleBodySchema>;
export type CancelSaleBody = z.infer<typeof cancelSaleBodySchema>;
