export function isNonApiRuntimePath(file) {
  return file.endsWith(".md")
    || file === "package.json"
    || file === "package-lock.json"
    || file === "index.html"
    || file === "nginx.conf"
    || file.startsWith("docs/")
    || file.startsWith("backend/docs/")
    || file.startsWith("backend/tests/")
    || file.startsWith("src/")
    || file.startsWith("public/")
    || file.startsWith("scripts/")
    || file.startsWith("e2e/")
    || file.startsWith("ops/")
    || file.startsWith("infra/")
    || file.startsWith(".github/");
}
