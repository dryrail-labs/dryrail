import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportManifestJsonSchema } from "../dist/index.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const primaryOutPath = resolve(here, "../schemas/x-dryrail.v1.json");
const aliasOutPath = resolve(here, "../schemas/x-branchwire.v1.json");

mkdirSync(dirname(primaryOutPath), { recursive: true });
const schema = `${JSON.stringify(exportManifestJsonSchema(), null, 2)}\n`;
writeFileSync(primaryOutPath, schema, "utf8");
writeFileSync(aliasOutPath, schema, "utf8");
console.log(`Generated ${primaryOutPath} and ${aliasOutPath}`);
