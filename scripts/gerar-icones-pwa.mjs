#!/usr/bin/env node
// Gera os ícones do PWA a partir do logo que já está no repositório.
// Uso: node scripts/gerar-icones-pwa.mjs
// Só usa `sharp` (dependência do projeto); não baixa nada.
import { join } from "node:path";
import sharp from "sharp";

const root = process.cwd();
const logoDir = join(root, "public", "assets", "logo");
const source = join(logoDir, "logo@2x.png"); // 1024x1024, quadrado azul arredondado sobre fundo claro

// Área do quadrado azul dentro do logo 1024x1024 (medida no arquivo).
const SQUARE = { left: 69, top: 56, size: 886 };
const SQUARE_RADIUS = 190; // raio do canto arredondado, em px do recorte
// Cores do degradê diagonal do quadrado (amostradas do próprio logo).
const TOP_COLOR = "#2067fd"; // canto de cima à direita
const BOTTOM_COLOR = "#0a45f2"; // canto de baixo à esquerda

async function anyIcon(size, file) {
  await sharp(source)
    .resize(size, size, { fit: "cover", kernel: "lanczos3" })
    .png({ compressionLevel: 9 })
    .toFile(join(logoDir, file));
}

/**
 * Ícone maskable: fundo azul de ponta a ponta (o sistema recorta em círculo,
 * gota ou quadrado) e a marca dentro da zona segura central de 80%.
 */
async function maskableIcon(size, file) {
  const background = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
      <defs><linearGradient id="g" x1="1" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${TOP_COLOR}"/><stop offset="1" stop-color="${BOTTOM_COLOR}"/>
      </linearGradient></defs>
      <rect width="100%" height="100%" fill="url(#g)"/>
    </svg>`,
  );

  const markSize = Math.round(size * 0.76);
  const radius = Math.round((SQUARE_RADIUS / SQUARE.size) * markSize);
  const roundedMask = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${markSize}" height="${markSize}">
      <rect x="2" y="2" width="${markSize - 4}" height="${markSize - 4}" rx="${radius}" ry="${radius}" fill="#fff"/>
    </svg>`,
  );

  const mark = await sharp(source)
    .extract({ left: SQUARE.left, top: SQUARE.top, width: SQUARE.size, height: SQUARE.size })
    .resize(markSize, markSize, { kernel: "lanczos3" })
    .ensureAlpha()
    .composite([{ input: roundedMask, blend: "dest-in" }])
    .png()
    .toBuffer();

  const offset = Math.round((size - markSize) / 2);
  await sharp(background)
    .composite([{ input: mark, left: offset, top: offset }])
    .png({ compressionLevel: 9 })
    .toFile(join(logoDir, file));
}

await anyIcon(192, "icon-192.png");
await anyIcon(512, "icon-512.png");
await maskableIcon(512, "icon-maskable-512.png");

for (const file of ["icon-192.png", "icon-512.png", "icon-maskable-512.png"]) {
  const meta = await sharp(join(logoDir, file)).metadata();
  console.log(`${file}: ${meta.width}x${meta.height}`);
}
