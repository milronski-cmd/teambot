#!/usr/bin/env node
import { runCli } from "./cli.ts";

const argv = process.argv.slice(2);
process.exitCode = await runCli({ argv: argv.length > 0 ? argv : ["serve"], env: process.env });
