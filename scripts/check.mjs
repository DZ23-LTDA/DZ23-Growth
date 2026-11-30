#!/usr/bin/env node
/**
 * DZ23 - single quality gate.
 * Runs lint, typecheck, build and bundle verification.
 */
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";

const isWindows = process.platform === "win32";

const steps = [
  { name: "lint", cmd: "npm", args: ["run", "-s", "lint"] },
  { name: "typecheck", cmd: "npx", args: ["-y", "tsgo", "--noEmit"] },
  { name: "build", cmd: "npm", args: ["run", "-s", "build"] },
  { name: "bundle", cmd: "npm", args: ["run", "-s", "verify:production-bundle"] },
  // Roda depois do build porque precisa do dist real: sobe o nginx de produção
  // e confere status HTTP, sitemap, canonical e links internos. Foi a ausência
  // desta etapa que deixou robots.txt, sitemap.xml, llms.txt e /termos irem
  // para produção respondendo 404.
  { name: "routing", cmd: "npm", args: ["run", "-s", "verify:routing"] },
  // Navegador de verdade: status HTTP não revela pré-renderização que não
  // hidrata, nem erro de console. Foi assim que dezesseis violações de CSP
  // chegaram a produção sem nenhum portão reclamar.
  { name: "browser", cmd: "npm", args: ["run", "-s", "verify:browser"] },
  // Endereço interno em bundle e orçamento de desempenho: o primeiro já foi
  // parar em produção, o segundo impede que funcionalidade nova corroa o que
  // acabou de ser conquistado sem ninguém perceber.
  { name: "artefato", cmd: "npm", args: ["run", "-s", "verify:artefato"] },
  // Nove larguras de tela, das reais: rolagem horizontal, elemento
  // transbordando e alvo de toque abaixo de 24px só aparecem medindo.
  { name: "responsivo", cmd: "npm", args: ["run", "-s", "verify:responsivo"] },
];

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
};

function run(step) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const spawnCmd = isWindows ? process.env.ComSpec || "cmd.exe" : step.cmd;
    const spawnArgs = isWindows ? ["/d", "/s", "/c", [step.cmd, ...step.args].join(" ")] : step.args;
    process.stdout.write(
      `\n${c.cyan}${c.bold}> ${step.name}${c.reset} ${c.dim}(${step.cmd} ${step.args.join(" ")})${c.reset}\n`,
    );
    const child = spawn(spawnCmd, spawnArgs, { stdio: "inherit", shell: false });
    child.on("exit", (code) => {
      const ms = Math.round(performance.now() - t0);
      resolve({ ...step, code: code ?? 1, ms });
    });
    child.on("error", () => {
      const ms = Math.round(performance.now() - t0);
      resolve({ ...step, code: 1, ms });
    });
  });
}

const results = [];
for (const step of steps) {
  const r = await run(step);
  results.push(r);
  if (r.code !== 0) break;
}

console.log(`\n${c.bold}-- DZ23 check summary --${c.reset}`);
for (const s of steps) {
  const r = results.find((x) => x.name === s.name);
  if (!r) {
    console.log(`  ${c.dim}- ${s.name.padEnd(10)} skipped${c.reset}`);
  } else if (r.code === 0) {
    console.log(`  ${c.green}+ ${s.name.padEnd(10)} ok${c.reset}  ${c.dim}${r.ms}ms${c.reset}`);
  } else {
    console.log(`  ${c.red}x ${s.name.padEnd(10)} failed (exit ${r.code})${c.reset}  ${c.dim}${r.ms}ms${c.reset}`);
  }
}

const failed = results.find((r) => r.code !== 0);
if (failed) {
  console.log(`\n${c.red}${c.bold}FAILED${c.reset} on "${failed.name}". Fix above and re-run ${c.bold}npm run check${c.reset}.\n`);
  process.exit(1);
}

console.log(`\n${c.green}${c.bold}ALL CHECKS PASSED${c.reset}\n`);
