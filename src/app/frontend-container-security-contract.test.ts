import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(resolve(process.cwd(), "Dockerfile"), "utf8");
const nginxConfig = readFileSync(resolve(process.cwd(), "nginx.conf"), "utf8");

describe("frontend container security contract", () => {
  it("pins the Node build image by registry digest", () => {
    expect(dockerfile).toMatch(/^FROM (?:--platform=\$BUILDPLATFORM )?node:22-alpine@sha256:[0-9a-f]{64} AS deps$/mu);
    expect(dockerfile).toMatch(/^FROM (?:--platform=\$BUILDPLATFORM )?node:22-alpine@sha256:[0-9a-f]{64} AS builder$/mu);
    expect(dockerfile).toContain("RUN apk upgrade --no-cache");
  });

  it("pins the unprivileged Nginx runtime and exposes only a non-privileged port", () => {
    expect(dockerfile).toContain(
      "FROM nginxinc/nginx-unprivileged:1.31.7-alpine3.24@sha256:b5047b9b76845eac124358373c6852377c52e4b05834a47647e955dd91cb8f1e AS runner",
    );
    expect(dockerfile).toContain("USER root\nRUN apk upgrade --no-cache\nUSER 101");
    expect(dockerfile).toContain("EXPOSE 8080");
    expect(dockerfile).not.toMatch(/^EXPOSE (?:[1-9][0-9]{0,2}|102[0-3])$/m);
  });

  it("defines a local liveness probe without contacting an external domain", () => {
    expect(dockerfile).toContain(
      "HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3",
    );
    expect(dockerfile).toContain(
      "wget --quiet --tries=1 --spider http://127.0.0.1:8080/ || exit 1",
    );
    expect(dockerfile).not.toMatch(/HEALTHCHECK[^\n]*(?:dz23\.com\.br|https:\/\/)/u);
  });

  it("keeps proxy-facing redirects relative and listens on the declared port", () => {
    expect(nginxConfig).toMatch(/^\s*listen 8080;$/m);
    expect(nginxConfig).toMatch(/^\s*absolute_redirect off;$/m);
    expect(nginxConfig).not.toMatch(/^\s*listen 80;$/m);
  });

  it("declares UTF-8 at the HTTP layer for browser compatibility", () => {
    expect(nginxConfig).toMatch(/^\s*charset utf-8;$/m);
    expect(nginxConfig).toMatch(/^\s*charset_types .*application\/javascript.*;$/m);
  });

  it("keeps query-string capabilities out of frontend access logs", () => {
    const accessLogFormat = nginxConfig.match(
      /log_format\s+dz23_safe_access\s+([\s\S]*?);/u,
    )?.[1];

    expect(accessLogFormat).toBeDefined();
    expect(nginxConfig).toMatch(/^\s*access_log \/dev\/stdout dz23_safe_access;$/m);
    expect(accessLogFormat).toContain("$request_method $uri $server_protocol");
    expect(accessLogFormat).toContain("$status");
    expect(accessLogFormat).toContain("$request_time");
    expect(accessLogFormat).toContain("$upstream_response_time");
    expect(accessLogFormat).not.toMatch(
      /\$(?:args|is_args|request|request_uri|http_referer)(?![A-Za-z0-9_])/u,
    );
  });

  it("shares only the HTTPS origin required by Google Identity", () => {
    // F2-G9: a página pública do orçamento (/orcamento/<token>) não usa o login do Google e leva o
    // token na URL; só ela tem no-referrer. O resto do app mantém a política do Google Identity.
    const publicQuote = /location \^~ \/orcamento\/ \{[\s\S]*?\n {2}\}/u.exec(nginxConfig)?.[0] ?? "";
    expect(publicQuote).toContain('Referrer-Policy "no-referrer"');
    // F3-I4: a cobrança por link (/cobranca/<token>) segue a mesma regra do orçamento.
    const publicCharge = /location \^~ \/cobranca\/ \{[\s\S]*?\n {2}\}/u.exec(nginxConfig)?.[0] ?? "";
    expect(publicCharge).toContain('Referrer-Policy "no-referrer"');
    expect(publicCharge).toContain('X-Robots-Tag "noindex, nofollow, noarchive"');
    const rest = nginxConfig.replace(publicQuote, "").replace(publicCharge, "");
    const policies = [...rest.matchAll(/Referrer-Policy\s+"([^"]+)"/gu)]
      .map((match) => match[1]);

    expect(policies).not.toHaveLength(0);
    expect(new Set(policies)).toEqual(new Set(["strict-origin-when-cross-origin"]));
    expect(rest).not.toContain('Referrer-Policy "no-referrer"');
  });

  it("preserves the OAuth callback on the canonical application route", () => {
    expect(nginxConfig).toMatch(
      /^\s*\/settings\/integrations\/oauth\/callback \/dashboard\/configuracoes\/integracoes\/oauth\/retorno;$/m,
    );
  });
});
