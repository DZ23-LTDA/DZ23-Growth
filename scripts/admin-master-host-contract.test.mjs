import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const sourceRoot = new URL("../", import.meta.url);
const read = (relativePath) => fs.readFileSync(new URL(relativePath, sourceRoot), "utf8");

test("Admin Master uses a dedicated host entry and keeps login outside the protected tree", () => {
  const main = read("src/app/main.tsx");
  const runtime = read("src/config/runtime.ts");
  const adminRoot = read("src/app/AdminMasterRoot.tsx");
  const loginPage = read("src/pages/auth/LoginPage.tsx");

  // O host vem de VITE_ADMIN_HOST (no PC adm.dz23.localhost), com produção como padrão.
  assert.match(main, /isAdminMasterHost\(window\.location\.hostname\)/);
  // ADM-SEP: no build comum a raiz do admin só abre no servidor de desenvolvimento local.
  assert.match(main, /import\.meta\.env\.DEV && isAdminMasterHost\(window\.location\.hostname\)/);
  assert.doesNotMatch(main, /hostname === "adm\.dz23\.com\.br"/);
  assert.match(runtime, /export function isAdminMasterHost\(/);
  assert.match(runtime, /import\.meta\.env\.VITE_ADMIN_HOST/);
  // F0-B7: o host padrão mora numa constante única (src/config/admin-host.ts), usada pelo app e pelo build.
  assert.match(read("src/config/admin-host.ts"), /DEFAULT_ADMIN_MASTER_HOST = "adm\.dz23\.com\.br"/);
  // F3-FIX9: a validação do host também mora em ./admin-host (mesma do build), importada junto da constante.
  assert.match(runtime, /import \{ DEFAULT_ADMIN_MASTER_HOST(, resolveAdminMasterHost)? \} from "\.\/admin-host";/);
  assert.match(read("vite.config.ts"), /resolveAdminMasterHost/);
  assert.match(main, /import\("\.\/AdminMasterRoot"\)/);
  assert.match(adminRoot, /path: "\/auth\/login", element: <LoginPage \/>/);
  assert.match(adminRoot, /ForgotPasswordPage/);
  assert.match(adminRoot, /path: "\/auth\/forgot", element: <ForgotPasswordPage \/>/);
  assert.match(adminRoot, /path: "\/auth\/forgot-password", element: <ForgotPasswordPage \/>/);
  assert.match(adminRoot, /NotFoundPage/);
  assert.match(adminRoot, /path: "\*", element: <NotFoundPage \/>/);
  assert.match(adminRoot, /path: "\/login", element: <Navigate to="\/auth\/login"/);
  assert.match(adminRoot, /path: "\/",\s*element: <ProtectedRoute>/s);
  assert.match(loginPage, /id="email"/u);
  assert.match(loginPage, /type=\{showPwd \? "text" : "password"\}/u);
  assert.match(loginPage, /type="submit"/u);
  for (const route of [
    "visao-geral",
    "organizacoes",
    "empresas",
    "usuarios",
    "planos",
    "cobranca",
    "integracoes",
    "auditoria",
    "seguranca",
    "configuracoes",
  ]) {
    assert.match(adminRoot, new RegExp(`path: "${route}"`));
  }
});

test("ADM-SEP: o app comum não registra o Admin Master; endereços antigos vão ao host próprio", () => {
  const router = read("src/app/router.tsx");
  const shell = read("src/components/platform-admin/PlatformShell.tsx");
  const navigation = read("src/config/navigation.ts");
  assert.doesNotMatch(router, /PlatformShell|@\/pages\/admin-master|path: "dashboard\/administracao"/u);
  for (const legacy of ["/dashboard/administracao/*", "/admin-master/*", "/admin/*"]) {
    assert.ok(router.includes(`publicRoute("${legacy}", <AdminMasterHostRedirect />)`), `falta o redirecionamento público de ${legacy}`);
  }
  assert.doesNotMatch(shell, /dashboard\/administracao/u);
  assert.doesNotMatch(navigation, /dashboard\/administracao|Super Admin DZ23/u);
});

test("Admin Master build keeps every favicon referenced by the document", () => {
  const html = read("index.html");
  for (const asset of [
    "/assets/logo/favicon-16.png",
    "/assets/logo/favicon-32.png",
    "/assets/logo/apple-touch-icon.png",
    "/favicon.ico",
  ]) {
    assert.match(html, new RegExp(asset.replaceAll(".", "\\.")));
    assert.ok(fs.existsSync(new URL(`../public${asset}`, import.meta.url)), `missing public asset ${asset}`);
  }
});

test("Admin Master has an independent build entry and container contract", () => {
  const adminHtml = read("admin.html");
  const adminMain = read("src/app/admin-main.tsx");
  const vite = read("vite.config.ts");
  const dockerfile = read("Dockerfile.admin");
  const nginx = read("nginx.admin.conf");

  assert.match(adminHtml, /DZ23 — Admin Master/u);
  assert.match(adminHtml, /noindex, nofollow, noarchive/u);
  assert.match(adminHtml, /src="\/src\/app\/admin-main\.tsx"/u);
  assert.match(adminMain, /AdminMasterRoot/u);
  assert.match(vite, /VITE_APP_SHELL === "admin-master"/u);
  assert.match(vite, /admin\.html/u);
  assert.match(dockerfile, /FROM nginxinc\/nginx-unprivileged/u);
  assert.match(dockerfile, /VITE_APP_SHELL=admin-master/u);
  assert.match(dockerfile, /nginx\.admin\.conf/u);
  assert.match(dockerfile, /DZ23 Admin Master/u);
  assert.match(nginx, /try_files \$uri \$uri\/index\.html \/index\.html/u);
  assert.match(nginx, /X-Robots-Tag "noindex, nofollow, noarchive"/u);
  assert.match(nginx, /gzip\s+on;/u, "Admin Master must compress the initial document and scripts");
  assert.match(nginx, /gzip_types[\s\S]*application\/javascript/u, "Admin Master must compress JavaScript");
  assert.doesNotMatch(nginx, /legacy_app_redirect|dashboard\/administracao/u);
});

test("Admin Master uses a bounded WebP shell logo asset", () => {
  const appLogo = read("src/components/layout/AppLogo.tsx");
  const assetPath = "/assets/logo/logo-icon-128.webp";
  const asset = new URL(`../public${assetPath}`, import.meta.url);

  assert.match(appLogo, new RegExp(`DEFAULT_ICON = \\"${assetPath}\\"`));
  assert.match(appLogo, new RegExp(`DEFAULT_LOGO = \\"${assetPath}\\"`));
  assert.ok(fs.existsSync(asset), `missing public asset ${assetPath}`);
  assert.ok(fs.statSync(asset).size < 10_000, "shell logo must remain below 10 KB");
});
