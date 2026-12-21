#!/usr/bin/env node

import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {runCli as runProxyCli} from './cursor-proxy/cli.mjs';

const ENTRYPOINT_PATH = fileURLToPath(import.meta.url);

export async function runCli(argv = process.argv.slice(2), options = {}) {
	return runProxyCli(argv, {
		entrypointPath: ENTRYPOINT_PATH,
		...options,
	});
}

function invokedDirectly() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(process.argv[1]) === realpathSync(ENTRYPOINT_PATH);
	} catch {
		return false;
	}
}

if (invokedDirectly()) {
	process.exitCode = await runCli(process.argv.slice(2));
}
