#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";

const config = readFileSync(join(process.cwd(), "nginx.conf"), "utf8");
const apiRootLocation = config.match(/location\s+=\s+\/api\s*\{(?<body>[\s\S]*?)\n\s*\}/u)?.groups?.body;
const apiLocation = config.match(/location\s+\^~\s+\/api\/\s*\{(?<body>[\s\S]*?)\n\s*\}/u)?.groups?.body;
const canonicalHostMap = config.match(/map\s+\$host\s+\$canonical_public_origin\s*\{(?<body>[\s\S]*?)\n\}/u)?.groups?.body;
const searchRobotsMap = config.match(/map\s+"\$host:\$request_uri"\s+\$search_robots_policy\s*\{(?<body>[\s\S]*?)\n\}/u)?.groups?.body;

if (!apiRootLocation || !/return\s+404\s*;/u.test(apiRootLocation)) {
  console.error("FAIL nginx API boundary - exact /api must return HTTP 404");
  process.exit(1);
}

if (!apiLocation) {
  console.error("FAIL nginx API boundary - an explicit ^~ /api/ location is required");
  process.exit(1);
}

if (!/return\s+404\s*;/u.test(apiLocation)) {
  console.error("FAIL nginx API boundary - /api/ must return HTTP 404");
  process.exit(1);
}

if (/index\.html/u.test(apiLocation)) {
  console.error("FAIL nginx API boundary - /api/ must never use the SPA fallback");
  process.exit(1);
}

if (
  !canonicalHostMap
  || !/^\s*dz23\.com\.br\s+https:\/\/www\.dz23\.com\.br\s*;\s*$/mu.test(canonicalHostMap)
  || /^\s*www\.dz23\.com\.br\s+https:\/\/.*$/mu.test(canonicalHostMap)
) {
  console.error("FAIL nginx canonical domain - apex must map to the www landing and www must remain canonical");
  process.exit(1);
}

if (!/return\s+308\s+\$canonical_public_origin\$request_uri\s*;/u.test(config)) {
  console.error("FAIL nginx canonical domain - redirects must preserve path and query string");
  process.exit(1);
}

if (
  !searchRobotsMap
  || !/^\s*default\s+"noindex, nofollow"\s*;\s*$/mu.test(searchRobotsMap)
  || !/www\\\.dz23\\\.com\\\.br\|dz23\\\.com\\\.br\):\/\$\s+""\s*;/u.test(searchRobotsMap)
  || !/termos\|privacidade\|excluir-conta/u.test(searchRobotsMap)
) {
  console.error("FAIL nginx search policy - only the public prerender/sitemap routes may be indexable");
  process.exit(1);
}

if (/map\s+"\$host:\$uri"\s+\$search_robots_policy/u.test(config)) {
  console.error("FAIL nginx search policy - $uri changes during internal redirects; use the stable $request_uri");
  process.exit(1);
}

const searchPolicyHeaders = [...config.matchAll(/add_header\s+X-Robots-Tag\s+\$search_robots_policy\s+always;/gu)];
if (searchPolicyHeaders.length !== 3) {
  console.error("FAIL nginx search policy - redirects, static HTML and SPA fallback must emit the route-aware X-Robots-Tag");
  process.exit(1);
}

if (!/location\s+=\s+\/manifest\.webmanifest\s*\{[\s\S]*?application\/manifest\+json\s+webmanifest\s*;/u.test(config)) {
  console.error("FAIL nginx manifest MIME - /manifest.webmanifest must be application/manifest+json");
  process.exit(1);
}

const permissionsPolicies = [...config.matchAll(/add_header\s+Permissions-Policy\s+"([^"]+)"\s+always;/gu)]
  .map((match) => match[1]);

if (permissionsPolicies.length === 0 || permissionsPolicies.some((policy) => !/microphone=\(self\)/u.test(policy))) {
  console.error("FAIL nginx browser permissions - the app must allow its own origin to request microphone access");
  process.exit(1);
}

if (permissionsPolicies.some((policy) => /microphone=\(\)/u.test(policy))) {
  console.error("FAIL nginx browser permissions - microphone access is globally disabled");
  process.exit(1);
}

if (permissionsPolicies.some((policy) => !/geolocation=\(self\)/u.test(policy))) {
  console.error("FAIL nginx browser permissions - the app must allow its own origin to request geolocation access");
  process.exit(1);
}

if (permissionsPolicies.some((policy) => /geolocation=\(\)/u.test(policy))) {
  console.error("FAIL nginx browser permissions - geolocation access is globally disabled");
  process.exit(1);
}

console.log("OK nginx canonical domains, search policy, manifest MIME, API boundary and browser permissions");
