#!/usr/bin/env node
import { runManifestCli } from "./cli-runner.js";

const exitCode = await runManifestCli(process.argv.slice(2));
process.exit(exitCode);
