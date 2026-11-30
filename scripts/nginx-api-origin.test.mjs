import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PRODUCTION_API_ORIGIN, renderNginxConfig, resolveApiOrigin } from "./nginx-api-origin.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const CONFIGS = ["nginx.conf", "nginx.admin.conf"];
const read = (name) => readFileSync(join(root, name));

test("produção: a configuração gerada é idêntica byte a byte ao modelo", () => {
  for (const name of CONFIGS) {
    const template = read(name);
    for (const value of [undefined, null, "", "   ", PRODUCTION_API_ORIGIN]) {
      assert.ok(renderNginxConfig(template, value).equals(template), `${name} mudou com ${String(value)}`);
    }
  }
});

test("local: toda ocorrência da API de produção vira a origem local, e só ela", () => {
  const local = "https://api.dz23.localhost";
  for (const name of CONFIGS) {
    const template = read(name).toString("utf8");
    const expected = template.split(PRODUCTION_API_ORIGIN).length - 1;
    assert.ok(expected > 0, `${name} precisa citar a API de produção na CSP`);
    const output = renderNginxConfig(template, local).toString("utf8");
    assert.equal(output.includes(PRODUCTION_API_ORIGIN), false);
    assert.equal(output.split(local).length - 1, expected);
    assert.equal(output.split(local).join(PRODUCTION_API_ORIGIN), template);
    const withConnect = [...output.matchAll(/Content-Security-Policy "([^"]+)"/gu)].filter((csp) =>
      csp[1].includes("connect-src"),
    );
    assert.ok(withConnect.length > 0, `${name} precisa ter CSP com connect-src`);
    for (const csp of withConnect) {
      assert.match(csp[1], /connect-src 'self' https:\/\/api\.dz23\.localhost /u);
    }
  }
});

test("aceita porta explícita em host local", () => {
  assert.equal(resolveApiOrigin("https://api.dz23.localhost:8443"), "https://api.dz23.localhost:8443");
});

test("normaliza como o runtime do JS: barra final, porta 443 e maiúsculas", () => {
  const cases = [
    ["https://api.dz23.com.br/", PRODUCTION_API_ORIGIN],
    ["https://api.dz23.com.br:443", PRODUCTION_API_ORIGIN],
    ["https://API.dz23.com.br", PRODUCTION_API_ORIGIN],
    ["https://api.dz23.localhost/", "https://api.dz23.localhost"],
    ["https://api.dz23.localhost:443", "https://api.dz23.localhost"],
    ["https://API.dz23.localhost", "https://api.dz23.localhost"],
    [" https://api.dz23.localhost/ ", "https://api.dz23.localhost"],
    ["\thttps://api.dz23.com.br\n", PRODUCTION_API_ORIGIN],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveApiOrigin(input), expected, input);
    // Mesma regra de src/config/runtime.ts: trim, new URL(...).toString() sem a barra final.
    assert.equal(new URL(input.trim()).toString().replace(/\/$/u, ""), expected, `runtime: ${input}`);
  }
  for (const template of CONFIGS.map(read)) {
    assert.ok(renderNginxConfig(template, "https://api.dz23.com.br/").equals(template));
  }
});

test("recusa origens que não são canônicas, locais ou https", () => {
  const invalid = [
    "http://api.dz23.localhost",
    "http://127.0.0.1:8787",
    "http://localhost:3333",
    "https://127.0.0.1",
    "https://api.dz23.localhost/api",
    "https://api.dz23.localhost?x=1",
    "https://api.dz23.localhost#x",
    "https://user:senha@api.dz23.localhost",
    "https://api.dz23.localhost:0",
    "https://api.dz23.localhost:70000",
    "https://evil.example.com",
    "https://api.dz23.com.br.evil.localhost.example",
    "https://localhost",
    "https://api.dz23.localhost; script-src *",
    "https://api.dz23.localhost\nadd_header X 1",
    "https://api.dz23.localhost'",
    'https://api.dz23.localhost"',
    "https://a&b.localhost",
    "https://a$b.localhost",
    "https://-a.localhost",
    "https://a..localhost",
  ];
  for (const value of invalid) {
    assert.throws(() => resolveApiOrigin(value), Error, `deveria recusar ${JSON.stringify(value)}`);
  }
});

test("recusa modelo sem a origem de produção", () => {
  assert.throws(() => renderNginxConfig("server {}", "https://api.dz23.localhost"));
});

test("a linha de comando falha sem gravar quando a origem é inválida", () => {
  const dir = mkdtempSync(join(tmpdir(), "nginx-api-origin-"));
  try {
    const script = join(root, "scripts", "nginx-api-origin.mjs");
    const out = join(dir, "default.conf");
    assert.throws(() =>
      execFileSync(process.execPath, [script, join(root, "nginx.conf"), out], {
        env: { ...process.env, VITE_API_URL: "https://evil.example.com" },
        stdio: "pipe",
      }),
    );
    execFileSync(process.execPath, [script, join(root, "nginx.conf"), out], {
      env: { ...process.env, VITE_API_URL: "https://api.dz23.localhost" },
      stdio: "pipe",
    });
    assert.match(readFileSync(out, "utf8"), /connect-src 'self' https:\/\/api\.dz23\.localhost /u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("os Dockerfiles geram a config do nginx a partir do mesmo VITE_API_URL do build", () => {
  for (const [file, template] of [["Dockerfile", "nginx.conf"], ["Dockerfile.admin", "nginx.admin.conf"]]) {
    const dockerfile = read(file).toString("utf8");
    const builder = dockerfile.slice(dockerfile.indexOf(" AS builder"), dockerfile.indexOf(" AS runner"));
    assert.match(builder, /^ARG VITE_API_URL(?:=https:\/\/api\.dz23\.com\.br)?$/mu, `${file}: ARG no estágio builder`);
    assert.match(builder, /^ENV VITE_API_URL=\$VITE_API_URL$/mu, `${file}: ENV antes do build`);
    assert.ok(
      builder.includes(`node scripts/nginx-api-origin.mjs ${template} /app/nginx.generated.conf`),
      `${file}: gera a config no builder`,
    );
    assert.ok(
      builder.indexOf("nginx-api-origin.mjs") < builder.search(/npm run build|vite build/u),
      `${file}: valida a origem antes do build do JS`,
    );
    assert.match(
      dockerfile,
      /^COPY --from=builder \/app\/nginx\.generated\.conf \/etc\/nginx\/conf\.d\/default\.conf$/mu,
      `${file}: a imagem final usa a config gerada`,
    );
    assert.doesNotMatch(dockerfile, new RegExp(`^COPY ${template.replace(".", "\\.")} `, "mu"));
  }
});
