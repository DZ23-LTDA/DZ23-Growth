#!/usr/bin/env node
/**
 * Sofia asset optimization pipeline.
 *
 * Reads normalized PNG originals from `assets-source/sofia/` (git-ignored),
 * emits responsive WebP variants to `public/assets/sofia/webp/{size}/` plus
 * a bundled JSON manifest at `src/assets/sofia/manifest.json`.
 *
 * Idempotent: skips files whose source hash + config already matches the
 * manifest entry. Re-run any time; only stale variants are regenerated.
 *
 * Usage:
 *   node scripts/optimize-sofia-assets.mjs           # generate / update
 *   node scripts/optimize-sofia-assets.mjs --check   # fail if out-of-date
 *   node scripts/optimize-sofia-assets.mjs --force   # regenerate everything
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), "..");

const SOURCE_DIR = path.join(ROOT, "assets-source/sofia");
const OUT_DIR = path.join(ROOT, "public/assets/sofia");
const WEBP_DIR = path.join(OUT_DIR, "webp");
const POSTER_DIR = path.join(OUT_DIR, "posters");
const VIDEO_DIR = path.join(OUT_DIR, "video");
const MANIFEST_PATH = path.join(ROOT, "src/assets/sofia/manifest.json");

const SIZES = [128, 256, 512, 1024];
const QUALITY = 82;
const CONFIG_VERSION = 1;

const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has("--check");
const FORCE = args.has("--force");

async function hashFile(p) {
  const buf = await fs.readFile(p);
  return createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

async function ensureDir(p) {
  await fs.mkdir(p, { recursive: true });
}

async function loadManifest() {
  try {
    const raw = await fs.readFile(MANIFEST_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function main() {
  const exists = await fs
    .stat(SOURCE_DIR)
    .then(() => true)
    .catch(() => false);
  if (!exists) {
    console.error(
      `[sofia] source dir not found: ${SOURCE_DIR}\n` +
        `Place normalized originals there (see docs/SOFIA_ASSET_MIGRATION_INVENTORY.md).`,
    );
    process.exit(CHECK_ONLY ? 1 : 0);
  }

  await ensureDir(OUT_DIR);
  await ensureDir(path.dirname(MANIFEST_PATH));
  await ensureDir(POSTER_DIR);
  await ensureDir(VIDEO_DIR);
  for (const s of SIZES) await ensureDir(path.join(WEBP_DIR, String(s)));

  const files = (await fs.readdir(SOURCE_DIR)).sort();
  const pngs = files.filter((f) => f.endsWith(".png"));
  const mp4s = files.filter((f) => f.endsWith(".mp4"));

  const prev = FORCE ? null : await loadManifest();
  const prevEntries = new Map(
    prev?.entries ? prev.entries.map((e) => [e.id, e]) : [],
  );

  const entries = [];
  let regenerated = 0;
  let skipped = 0;
  let totalSourceBytes = 0;
  let totalOutBytes = 0;

  for (const file of pngs) {
    const id = path.basename(file, ".png");
    const src = path.join(SOURCE_DIR, file);
    const stat = await fs.stat(src);
    totalSourceBytes += stat.size;
    const hash = await hashFile(src);
    const prevEntry = prevEntries.get(id);

    const upToDate =
      prevEntry &&
      prevEntry.hash === hash &&
      prevEntry.configVersion === CONFIG_VERSION &&
      prevEntry.sizes.length === SIZES.length &&
      prevEntry.sizes.every((s) => SIZES.includes(s.width));

    if (upToDate && !FORCE) {
      // Verify files actually exist
      let allExist = true;
      for (const s of prevEntry.sizes) {
        try {
          await fs.stat(path.join(ROOT, "public", s.path));
        } catch {
          allExist = false;
          break;
        }
      }
      if (allExist) {
        entries.push(prevEntry);
        skipped++;
        for (const s of prevEntry.sizes) totalOutBytes += s.bytes;
        continue;
      }
    }

    if (CHECK_ONLY) {
      console.error(`[sofia] out-of-date: ${id}`);
      process.exit(1);
    }

    const sizes = [];
    for (const width of SIZES) {
      const outRel = `/assets/sofia/webp/${width}/${id}.webp`;
      const outAbs = path.join(ROOT, "public", outRel);
      await sharp(src)
        .resize({ width, height: width, fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp({ quality: QUALITY, effort: 5, alphaQuality: 90 })
        .toFile(outAbs);
      const s = await fs.stat(outAbs);
      sizes.push({ width, path: outRel, bytes: s.size });
      totalOutBytes += s.size;
    }

    entries.push({
      id,
      hash,
      configVersion: CONFIG_VERSION,
      sourceBytes: stat.size,
      sizes,
    });
    regenerated++;
    console.log(`[sofia] processed ${id}`);
  }

  // Video: copy MP4 as-is, generate poster from a related PNG if available
  const videos = [];
  for (const file of mp4s) {
    const id = path.basename(file, ".mp4");
    const src = path.join(SOURCE_DIR, file);
    const outRel = `/assets/sofia/video/${id}.mp4`;
    const outAbs = path.join(ROOT, "public", outRel);
    const srcStat = await fs.stat(src);
    totalSourceBytes += srcStat.size;
    const prevVideo = prev?.videos?.find((v) => v.id === id);
    const srcHash = await hashFile(src);
    let outStat;
    if (!FORCE && prevVideo && prevVideo.hash === srcHash) {
      try {
        outStat = await fs.stat(outAbs);
      } catch {
        outStat = null;
      }
    }
    if (!outStat) {
      if (CHECK_ONLY) {
        console.error(`[sofia] out-of-date video: ${id}`);
        process.exit(1);
      }
      await fs.copyFile(src, outAbs);
      outStat = await fs.stat(outAbs);
      console.log(`[sofia] copied video ${id}`);
    }
    // Poster from sofia-home fallback
    const posterSourceId = "sofia-home";
    const posterRel = `/assets/sofia/posters/${id}.webp`;
    const posterAbs = path.join(ROOT, "public", posterRel);
    const posterSrc = path.join(SOURCE_DIR, `${posterSourceId}.png`);
    try {
      await fs.stat(posterAbs);
    } catch {
      if (CHECK_ONLY) {
        console.error(`[sofia] missing poster for ${id}`);
        process.exit(1);
      }
      await sharp(posterSrc)
        .resize({ width: 512, height: 512, fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .webp({ quality: QUALITY })
        .toFile(posterAbs);
    }
    const posterStat = await fs.stat(posterAbs);
    totalOutBytes += outStat.size + posterStat.size;
    videos.push({
      id,
      hash: srcHash,
      sourceBytes: srcStat.size,
      path: outRel,
      bytes: outStat.size,
      poster: { path: posterRel, bytes: posterStat.size, sourceId: posterSourceId },
    });
  }

  const manifest = {
    version: 1,
    configVersion: CONFIG_VERSION,
    generatedAt: new Date().toISOString(),
    sizes: SIZES,
    quality: QUALITY,
    entries: entries.sort((a, b) => a.id.localeCompare(b.id)),
    videos: videos.sort((a, b) => a.id.localeCompare(b.id)),
    totals: {
      sourceBytes: totalSourceBytes,
      outputBytes: totalOutBytes,
      reductionPct:
        totalSourceBytes > 0
          ? +(100 * (1 - totalOutBytes / totalSourceBytes)).toFixed(2)
          : 0,
      count: entries.length,
      videoCount: videos.length,
    },
  };

  const newJson = JSON.stringify(manifest, null, 2) + "\n";
  const oldJson = await fs.readFile(MANIFEST_PATH, "utf8").catch(() => "");
  // Compare without `generatedAt` — that field changes every run and would
  // make idempotent checks always fail.
  const stripTs = (s) => s.replace(/^\s*"generatedAt":\s*"[^"]*",?\s*\n/m, "");
  if (CHECK_ONLY) {
    if (stripTs(newJson) !== stripTs(oldJson)) {
      console.error("[sofia] manifest is stale");
      process.exit(1);
    }
    console.log(`[sofia] check OK — ${entries.length} images, ${videos.length} videos`);
    return;
  }
  await fs.writeFile(MANIFEST_PATH, newJson);

  const mb = (n) => (n / (1024 * 1024)).toFixed(2) + " MB";
  console.log(
    `\n[sofia] done — regenerated=${regenerated} skipped=${skipped} ` +
      `source=${mb(totalSourceBytes)} out=${mb(totalOutBytes)} ` +
      `reduction=${manifest.totals.reductionPct}%`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
