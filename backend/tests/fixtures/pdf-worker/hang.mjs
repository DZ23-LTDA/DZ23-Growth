// F3-FIX10: leitor de PDF "travado" (laço sem fim). Só para provar que o prazo duro mata o worker
// e que o event loop principal continua livre enquanto ele roda.
for (;;) {
  // gira para sempre
}
