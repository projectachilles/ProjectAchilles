import * as fs from 'fs';
import { registerCommand } from './registry.js';
import { colors } from '../output/colors.js';
import { validateLibrary, problemUrl } from '../tests/validate.js';

// Works offline: the handler reads the folder only, and never builds the API
// client or loads config or credentials.
registerCommand({
  name: 'tests',
  description: 'Check your own test repository',
  subcommands: {
    validate: {
      description: 'Check a test repository against the console\'s contract (offline)',
      args: [{ name: 'path', description: 'Repository root, tests_source folder or one test folder (default: .)' }],
      handler: async (ctx) => {
        const target = ctx.args.path ?? '.';
        if (!fs.existsSync(target)) {
          if (ctx.output.isJson) console.error(JSON.stringify({ error: `Path does not exist: ${target}` }));
          else ctx.output.error(`Path does not exist: ${target}`);
          process.exitCode = 2;
          return;
        }
        const report = validateLibrary(target);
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
        const summary = `${report.tests.length} test${report.tests.length === 1 ? '' : 's'} checked, ${findings} finding${findings === 1 ? '' : 's'}`;
        if (report.ok) ctx.output.success(summary);
        else ctx.output.error(summary);
      },
    },
  },
});
