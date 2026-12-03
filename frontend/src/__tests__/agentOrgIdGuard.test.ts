import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The server decides the organization on enrollment, update and uninstall.
// A literal 'default' in these files brings back the 403 an organization's
// users got, and the types no longer catch it (org_id is optional).
const FILES = [
  'pages/endpoints/AgentsPage.tsx',
  'components/endpoints/agents/UninstallDialog.tsx',
  'components/endpoints/enrollment/EnrollmentSection.tsx',
  'services/api/agent.ts',
];
const SENDS_DEFAULT_ORG = /org_?[iI]d\s*(?:[:=]|\?\?|\|\|)\s*\{?\s*['"`]default['"`]/;

describe('agent admin requests leave the organization to the server', () => {
  it.each(FILES)('%s sends no literal default organization', (file) => {
    const text = readFileSync(join(__dirname, '..', file), 'utf8');
    expect(SENDS_DEFAULT_ORG.test(text)).toBe(false);
  });
});
