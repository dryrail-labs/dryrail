import { startFixtureServer } from "@branchwire/fixture-shared";
import { createPaymentsFixture } from "./server.js";

const port = Number(process.env["PORT"] ?? 4001);
const host = process.env["HOST"] ?? "0.0.0.0";
const dbPath = process.env["DB_PATH"] ?? ":memory:";

const fixture = createPaymentsFixture({ dbPath });
const running = await startFixtureServer(fixture, { port, host });
console.log(`[fixture-payments] listening on ${running.mcpUrl}`);

const shutdown = async () => {
  await running.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
