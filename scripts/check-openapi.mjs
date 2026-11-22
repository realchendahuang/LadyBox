import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const buildTags =
  "yq_noxml,yq_nolua,yq_noini,yq_nohcl,yq_notoml,yq_noprops,yq_nocsv,yq_nouri,yq_nobase64,yq_nosh,yq_noshell";
const normalize = (text) => text.replace(/\r\n/g, "\n");

const tempDir = mkdtempSync(join(tmpdir(), "ladybox-openapi-check-"));
try {
  const exportedSpecPath = join(tempDir, "openapi.json");
  const committedSpecPath = join(root, "ui", "openapi.json");
  const goBin = process.env.GO || "go";

  execFileSync(
    goBin,
    [
      "test",
      "-tags",
      buildTags,
      "./internal/workbench",
      "-run",
      "^TestOpenAPI31CompletenessAndExport$",
    ],
    {
      cwd: root,
      env: { ...process.env, CAGE_EXPORT_OPENAPI: exportedSpecPath },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );

  const exportedSpec = normalize(readFileSync(exportedSpecPath, "utf8"));
  const committedSpec = normalize(readFileSync(committedSpecPath, "utf8"));
  if (exportedSpec !== committedSpec) {
    throw new Error(
      `ui/openapi.json is out of sync with internal/workbench.\n` +
        `Regenerate with:\n` +
        `  CAGE_EXPORT_OPENAPI=ui/openapi.json go test -tags ${buildTags} ./internal/workbench -run '^TestOpenAPI31CompletenessAndExport$' && npm run --prefix ui api:gen`,
    );
  }

  const cliPath = join(root, "ui", "node_modules", "openapi-typescript", "bin", "cli.js");
  if (!existsSync(cliPath)) {
    throw new Error(
      `Missing ${cliPath}. Install frontend dependencies first (npm --prefix ui ci).`,
    );
  }

  const generatedSchemaPath = join(tempDir, "schema.d.ts");
  const committedSchemaPath = join(root, "ui", "src", "api", "schema.d.ts");
  execFileSync(process.execPath, [cliPath, committedSpecPath, "-o", generatedSchemaPath], {
    cwd: join(root, "ui"),
    stdio: ["ignore", "pipe", "inherit"],
  });

  const generatedSchema = normalize(readFileSync(generatedSchemaPath, "utf8"));
  const committedSchema = normalize(readFileSync(committedSchemaPath, "utf8"));
  if (generatedSchema !== committedSchema) {
    throw new Error(
      `ui/src/api/schema.d.ts is out of sync with ui/openapi.json.\n` +
        `Regenerate with:\n` +
        `  npm run --prefix ui api:gen`,
    );
  }

  console.log("OpenAPI spec (ui/openapi.json) and TypeScript schema (ui/src/api/schema.d.ts) are in sync.");
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
