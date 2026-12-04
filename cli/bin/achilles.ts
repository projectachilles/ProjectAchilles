#!/usr/bin/env bun
/**
 * achilles — ProjectAchilles CLI
 *
 * Entry point for the CLI. Bun runtime required.
 */

import { main } from '../src/index.js';

// Bun puts the runtime and the program's path first, run as a script or compiled
// (a compiled binary's path is `/$bunfs/root/…`, or `B:/~BUN/root/…` on Windows).
main(process.argv.slice(2));
