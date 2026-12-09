// F3-FIX10: leitor de PDF que come memória sem parar. Só para provar que o limite de memória do worker vale.
const keep = [];
for (;;) {
  keep.push(new Array(100_000).fill(keep.length));
}
