// Runs before each test file is evaluated. Modules read the sign-in mode while
// they load, so a shell that exports AUTH_MODE would put the whole suite in
// that mode. A test that needs a mode sets it itself (in a vi.hoisted block,
// which runs after this file).
delete process.env.AUTH_MODE;
// Confirming a reading's proposal is on only where the deployment sets
// RUN_READINGS_CONFIRM=true; a shell that exports it would change every
// analytics request the snapshots pin. A test that needs it on stubs it.
delete process.env.RUN_READINGS_CONFIRM;
// The same for changing a verdict by hand (MANUAL_VERDICT_OVERRIDES).
delete process.env.MANUAL_VERDICT_OVERRIDES;
