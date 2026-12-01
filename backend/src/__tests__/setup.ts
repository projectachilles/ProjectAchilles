// Runs before each test file is evaluated. Modules read the sign-in mode while
// they load, so a shell that exports AUTH_MODE would put the whole suite in
// that mode. A test that needs a mode sets it itself (in a vi.hoisted block,
// which runs after this file).
delete process.env.AUTH_MODE;
