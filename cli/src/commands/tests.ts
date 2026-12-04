import * as fs from 'fs';
import * as path from 'path';
import { registerCommand } from './registry.js';
import { colors } from '../output/colors.js';
import { validateLibrary, problemUrl, isLibraryPath } from '../tests/validate.js';
import { newTest, NewTestError } from '../tests/newTest.js';

// Works offline: the handler reads the folder only, and never builds the API
// client or loads config or credentials.
registerCommand({
  name: 'tests',
  description: 'Check your own test repository',
  subcommands: {
    validate: {
      description: 'Check a test repository against the console\'s contract (offline)',
      args: [{ name: 'path', description: 'Repository root, tests_source folder or one test folder (default: .)' }],
      flags: {
        folder: { type: 'boolean', description: 'Check the path as a local folder source (CUSTOM_TESTS_PATH): tests at its top, no tests_source/, no KIT_VERSION check' },
      },
      handler: async (ctx) => {
        const target = ctx.args.path ?? '.';
        const folder = ctx.flags.folder === true;
        if (!fs.existsSync(target)) {
          if (ctx.output.isJson) console.error(JSON.stringify({ error: `Path does not exist: ${target}` }));
          else ctx.output.error(`Path does not exist: ${target}`);
          process.exitCode = 2;
          return;
        }
        const report = validateLibrary(target, { folder });
        process.exitCode = report.ok ? 0 : 1;
        if (ctx.output.isJson) {
          ctx.output.raw(JSON.stringify(report, null, 2));
          return;
        }
        const line = (code: string, where: string) =>
          ctx.output.raw(`  ${colors.yellow('⚠')} ${colors.bold(code)}  ${where}\n      ${colors.dim(problemUrl(code))}`);
        if (report.kitOutdated) {
          const found = report.kitVersion === null ? 'no valid KIT_VERSION' : `KIT_VERSION ${report.kitVersion}`;
          line('kit_outdated', `KIT_VERSION (${found}, minimum ${report.minKitVersion})`);
        }
        for (const f of report.layout) line(f.code, f.path === '' ? '.' : f.path);
        for (const t of report.tests) for (const w of t.warnings) line(w, t.path);
        const findings = report.layout.length + report.tests.reduce((n, t) => n + t.warnings.length, 0)
          + (report.kitOutdated ? 1 : 0);
        const refusedRepository = report.layout.some(f => f.code === 'source_root_refused' && f.path === 'tests_source');
        if (refusedRepository) {
          ctx.output.raw('  This is a repository root (it holds .git, KIT_VERSION or tests_source): the console reads its tests from a real tests_source/ folder only. If this folder is your CUSTOM_TESTS_PATH, use --folder.');
        } else if (folder && report.tests.length === 0) {
          ctx.output.raw(`  No tests found. Looked for category folders holding UUID-named test folders, or UUID-named test folders, at the top of ${report.root}`);
        } else if (report.tests.length === 0 && !isLibraryPath(target)) {
          ctx.output.raw(`  No tests found. Looked for a repository with tests_source/, a tests_source folder, or a folder named by a test UUID under ${report.root}`);
        }
        const summary = `${report.tests.length} test${report.tests.length === 1 ? '' : 's'} checked, ${findings} finding${findings === 1 ? '' : 's'}`;
        if (report.ok) ctx.output.success(summary);
        else ctx.output.error(summary);
      },
    },
    new: {
      description: 'Create a test by copying an existing one under a new UUID (offline). Rules mirror the template\'s scripts/new-test.sh',
      args: [{ name: 'category', required: true, description: 'cyber-hygiene, intel-driven, mitre-top10 or phase-aligned' }],
      flags: {
        from: { type: 'string', description: 'UUID of the test to copy' },
        name: { type: 'string', description: 'Name for the new test (metadata header NAME: and README heading)' },
        root: { type: 'string', description: 'Repository root holding tests_source/ (default: .)' },
      },
      handler: async (ctx) => {
        const fail = (msg: string) => {
          if (ctx.output.isJson) console.error(JSON.stringify({ error: msg }));
          else ctx.output.error(msg);
          process.exitCode = 2;
        };
        const from = ctx.flags.from as string | undefined;
        if (!ctx.args.category) return fail('Missing <category>');
        if (!from) return fail('Missing --from <uuid> (the test to copy)');
        try {
          const root = (ctx.flags.root as string | undefined) ?? '.';
          const res = newTest({ category: ctx.args.category, from, name: ctx.flags.name as string | undefined, root });
          const shown = path.relative(path.resolve(root), res.dir).split(path.sep).join('/');
          if (ctx.output.isJson) {
            ctx.output.raw(JSON.stringify({ uuid: res.uuid, path: shown, skipped: res.skipped, notes: res.notes, warnings: res.warnings }, null, 2));
            return;
          }
          ctx.output.success(`Created ${shown}`);
          for (const s of res.skipped) ctx.output.raw(`  skipped ${s} (build output or binary file)`);
          for (const n of res.notes) ctx.output.raw(`  ${n}`);
          for (const w of res.warnings) ctx.output.raw(`  ${colors.yellow('⚠')} ${colors.bold(w)}\n      ${colors.dim(problemUrl(w))}`);
        } catch (err) {
          if (err instanceof NewTestError) return fail(err.message);
          throw err;
        }
      },
    },
  },
});
