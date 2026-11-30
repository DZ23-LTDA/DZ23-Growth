import type {
  PosCashMovement,
  PosCashRegister,
  PosSale,
} from './pos.types.js';

export function computeExpectedCashAmount(
  register: PosCashRegister,
  sales: PosSale[],
  movements: PosCashMovement[],
): number {
  let total = register.initialAmount;

  for (const sale of sales) {
    if (sale.registerId !== register.id || sale.status !== 'concluida') continue;
    for (const payment of sale.payments) {
      if (payment.method === 'dinheiro') {
        total += payment.amount;
      }
    }
  }

  for (const movement of movements) {
    if (movement.registerId !== register.id) continue;
    total += movement.type === 'suprimento' ? movement.amount : -movement.amount;
  }

  return Number(total.toFixed(2));
}
