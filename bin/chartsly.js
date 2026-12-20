#!/usr/bin/env node
// The `chartsly` command. It is kept in git, not built, so npm always finds the bin file.
import { main } from "../dist/cli.js";

await main(process.argv.slice(2));
