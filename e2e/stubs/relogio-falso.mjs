// F2-J2 — relógio adiantado SÓ no processo do worker de contratos durante o e2e (NODE_OPTIONS=--import).
//
// E2E_FAKE_NOW=<data ISO>: `new Date()` e `Date.now()` partem dessa data e andam junto com o relógio
// real (o atraso/adiantamento é fixo). `new Date(valor)` e `Date.UTC` não mudam. O código do produto não
// muda; o banco continua com o relógio dele (o worker passa a data de execução ao job).
const raw = process.env.E2E_FAKE_NOW;
if (raw) {
  const target = Date.parse(raw);
  if (Number.isNaN(target)) throw new Error('E2E_FAKE_NOW inválido');
  const RealDate = Date;
  const offset = target - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = FakeDate;
}
