/**
 * F3-I4 — gerador de QR Code (norma ISO/IEC 18004), só o que o Pix precisa: modo byte (UTF-8), correção
 * de erro nível M, versões 1 a 20 (até 666 bytes). Sem dependência externa: o "copia e cola" do Pix cabe
 * folgado e o QR é desenhado no navegador, sem mandar o código para nenhum serviço de terceiros.
 *
 * Passos: bits de dados → blocos com Reed-Solomon (GF(256), polinômio 0x11D) → entrelaçamento → matriz com
 * padrões de função → melhor máscara (penalidade da norma) → bits de formato (e de versão, v ≥ 7).
 */

const MAX_VERSION = 20;
/** Nível M: bytes de correção por bloco e número de blocos, por versão (índice 0 não usado). */
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const NUM_BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
/** Nível M = 0b00 nos bits de formato. */
const FORMAT_LEVEL_BITS = 0;

const sizeOf = (version: number): number => version * 4 + 17;

function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewords(version: number): number {
  return Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK[version]! * NUM_BLOCKS[version]!;
}

/** Bytes de texto que cabem na versão (cabeçalho: 4 bits de modo + 8 ou 16 de tamanho). */
function byteCapacity(version: number): number {
  const header = 4 + (version < 10 ? 8 : 16);
  return Math.floor((dataCodewords(version) * 8 - header) / 8);
}

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function generatorPolynomial(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function remainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    divisor.forEach((coefficient, index) => {
      result[index]! ^= gfMultiply(coefficient, factor);
    });
  }
  return result;
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let position = sizeOf(version) - 7; result.length < count; position -= step) result.splice(1, 0, position);
  return result;
}

const bitOf = (value: number, index: number): boolean => ((value >>> index) & 1) !== 0;

/** 15 bits de formato (nível M + máscara), com BCH e a máscara 0x5412 da norma. */
export function qrFormatBits(mask: number): number {
  const data = (FORMAT_LEVEL_BITS << 3) | mask;
  let rest = data;
  for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
  return ((data << 10) | rest) ^ 0x5412;
}

class Grid {
  readonly size: number;
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];

  constructor(readonly version: number) {
    this.size = sizeOf(version);
    this.modules = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.isFunction = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.drawFunctionPatterns();
  }

  private set(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark;
    this.isFunction[y]![x] = true;
  }

  private drawFunctionPatterns(): void {
    const { size, version } = this;
    for (let i = 0; i < size; i += 1) {
      this.set(6, i, i % 2 === 0);
      this.set(i, 6, i % 2 === 0);
    }
    this.finder(3, 3);
    this.finder(size - 4, 3);
    this.finder(3, size - 4);
    const positions = alignmentPositions(version);
    positions.forEach((py, row) => {
      positions.forEach((px, column) => {
        const corner = (row === 0 && column === 0) || (row === 0 && column === positions.length - 1) || (row === positions.length - 1 && column === 0);
        if (corner) return;
        for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) this.set(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      });
    });
    this.drawFormat(0);
    this.drawVersion();
  }

  private finder(cx: number, cy: number): void {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < this.size && y >= 0 && y < this.size) this.set(x, y, distance !== 2 && distance !== 4);
      }
    }
  }

  drawFormat(mask: number): void {
    const bits = qrFormatBits(mask);
    const { size } = this;
    for (let i = 0; i <= 5; i += 1) this.set(8, i, bitOf(bits, i));
    this.set(8, 7, bitOf(bits, 6));
    this.set(8, 8, bitOf(bits, 7));
    this.set(7, 8, bitOf(bits, 8));
    for (let i = 9; i < 15; i += 1) this.set(14 - i, 8, bitOf(bits, i));
    for (let i = 0; i < 8; i += 1) this.set(size - 1 - i, 8, bitOf(bits, i));
    for (let i = 8; i < 15; i += 1) this.set(8, size - 15 + i, bitOf(bits, i));
    this.set(8, size - 8, true);
  }

  private drawVersion(): void {
    if (this.version < 7) return;
    let rest = this.version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (this.version << 12) | rest;
    for (let i = 0; i < 18; i += 1) {
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.set(a, b, bitOf(bits, i));
      this.set(b, a, bitOf(bits, i));
    }
  }

  /** Posições dos módulos de dados na ordem em que a norma os lê (zigue-zague de baixo para cima). */
  dataOrder(): Array<[number, number]> {
    const order: Array<[number, number]> = [];
    const { size } = this;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vertical = 0; vertical < size; vertical += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vertical : vertical;
          if (!this.isFunction[y]![x]) order.push([x, y]);
        }
      }
    }
    return order;
  }
}

function maskApplies(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return ((((x * y) % 2) + ((x * y) % 3)) % 2) === 0;
    default: return ((((x + y) % 2) + ((x * y) % 3)) % 2) === 0;
  }
}

function penalty(modules: readonly boolean[][]): number {
  const size = modules.length;
  let total = 0;
  const lineScore = (line: readonly boolean[]): number => {
    let score = 0;
    let run = 1;
    for (let i = 1; i < line.length; i += 1) {
      if (line[i] === line[i - 1]) {
        run += 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      } else run = 1;
    }
    // Padrão parecido com o localizador (1:1:3:1:1 com 4 claros de um lado).
    for (let i = 0; i + 10 < line.length; i += 1) {
      const slice = line.slice(i, i + 11).map((cell) => (cell ? 1 : 0)).join("");
      if (slice === "10111010000" || slice === "00001011101") score += 40;
    }
    return score;
  };
  for (let y = 0; y < size; y += 1) {
    total += lineScore(modules[y]!);
    total += lineScore(modules.map((row) => row[y]!));
  }
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const color = modules[y]![x];
      if (color === modules[y]![x + 1] && color === modules[y + 1]![x] && color === modules[y + 1]![x + 1]) total += 3;
    }
  }
  const dark = modules.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
  total += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
  return total;
}

function buildCodewords(bytes: Uint8Array, version: number): number[] {
  const capacityBits = dataCodewords(version) * 8;
  const bits: number[] = [];
  const push = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < dataCodewords(version); pad ^= 0xec ^ 0x11) data.push(pad);

  const blocks = NUM_BLOCKS[version]!;
  const eccLength = ECC_PER_BLOCK[version]!;
  const raw = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blocks - (raw % blocks);
  const shortLength = Math.floor(raw / blocks);
  const divisor = generatorPolynomial(eccLength);
  const parts: number[][] = [];
  let offset = 0;
  for (let i = 0; i < blocks; i += 1) {
    const length = shortLength - eccLength + (i < shortBlocks ? 0 : 1);
    const slice = data.slice(offset, offset + length);
    offset += length;
    const ecc = remainder(slice, divisor);
    if (i < shortBlocks) slice.push(0);
    parts.push(slice.concat(ecc));
  }
  const result: number[] = [];
  for (let i = 0; i < parts[0]!.length; i += 1) {
    parts.forEach((block, index) => {
      if (i !== shortLength - eccLength || index >= shortBlocks) result.push(block[i]!);
    });
  }
  return result;
}

/**
 * Matriz do QR (`true` = módulo escuro) ou `null` quando o texto é vazio ou grande demais para a versão 20.
 * A tela, nesse caso, mostra só o "copia e cola".
 */
export function qrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length === 0) return null;
  let version = 1;
  while (version <= MAX_VERSION && byteCapacity(version) < bytes.length) version += 1;
  if (version > MAX_VERSION) return null;

  const grid = new Grid(version);
  const codewords = buildCodewords(bytes, version);
  const order = grid.dataOrder();
  const base = grid.modules.map((row) => row.slice());
  order.forEach(([x, y], index) => {
    base[y]![x] = index < codewords.length * 8 ? bitOf(codewords[index >>> 3]!, 7 - (index & 7)) : false;
  });

  let best: boolean[][] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = base.map((row) => row.slice());
    for (const [x, y] of order) if (maskApplies(mask, x, y)) candidate[y]![x] = !candidate[y]![x];
    grid.drawFormat(mask);
    for (let y = 0; y < grid.size; y += 1) for (let x = 0; x < grid.size; x += 1) if (grid.isFunction[y]![x]) candidate[y]![x] = grid.modules[y]![x]!;
    const score = penalty(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Só para os testes: a leitura de volta da matriz (máscara → bytes → blocos → conferência do Reed-Solomon →
 * texto) e a capacidade por versão.
 */
export const qrInternals = {
  byteCapacity,
  decode(matrix: readonly (readonly boolean[])[]): string {
    const size = matrix.length;
    const version = (size - 17) / 4;
    const grid = new Grid(version);
    // Máscara: lê os bits de formato da cópia perto do canto superior esquerdo.
    let formatBits = 0;
    const readFormat: Array<[number, number]> = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    readFormat.forEach(([x, y], index) => { if (matrix[y]![x]) formatBits |= 1 << index; });
    let mask = -1;
    for (let candidate = 0; candidate < 8; candidate += 1) if (qrFormatBits(candidate) === formatBits) mask = candidate;
    if (mask < 0) throw new Error("bits de formato inválidos");
    const order = grid.dataOrder();
    const stream: number[] = [];
    order.forEach(([x, y], index) => {
      let bit = matrix[y]![x]!;
      if (maskApplies(mask, x, y)) bit = !bit;
      if (index % 8 === 0) stream.push(0);
      stream[stream.length - 1]! |= (bit ? 1 : 0) << (7 - (index % 8));
    });
    const blocks = NUM_BLOCKS[version]!;
    const eccLength = ECC_PER_BLOCK[version]!;
    const raw = Math.floor(rawDataModules(version) / 8);
    const shortBlocks = blocks - (raw % blocks);
    const shortLength = Math.floor(raw / blocks);
    const parts: number[][] = Array.from({ length: blocks }, () => []);
    let cursor = 0;
    for (let i = 0; i < shortLength + 1; i += 1) {
      for (let b = 0; b < blocks; b += 1) {
        if (i === shortLength - eccLength && b < shortBlocks) continue;
        parts[b]!.push(stream[cursor]!);
        cursor += 1;
      }
    }
    const divisor = generatorPolynomial(eccLength);
    const data: number[] = [];
    parts.forEach((part) => {
      const dataPart = part.slice(0, part.length - eccLength);
      const ecc = part.slice(part.length - eccLength);
      if (remainder(dataPart, divisor).join() !== ecc.join()) throw new Error("correção de erro não confere");
      data.push(...dataPart);
    });
    const bits = data.map((byte) => byte.toString(2).padStart(8, "0")).join("");
    if (bits.slice(0, 4) !== "0100") throw new Error("modo não é byte");
    const countBits = version < 10 ? 8 : 16;
    const length = parseInt(bits.slice(4, 4 + countBits), 2);
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) out[i] = parseInt(bits.slice(4 + countBits + i * 8, 4 + countBits + i * 8 + 8), 2);
    return new TextDecoder().decode(out);
  },
};
