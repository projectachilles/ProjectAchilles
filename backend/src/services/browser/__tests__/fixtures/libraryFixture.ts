// A categorical test library with every edge case of the test-folder rule.
// Node built-ins only: the offline CLI's parity test imports it by path.

import * as fs from 'fs';
import * as path from 'path';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const ROOT_UUID = '44444444-4444-4444-8444-444444444444';
const LINKED_CATEGORY_TEST = '55555555-5555-4555-8555-555555555555';
const LINKED_TEST = '66666666-6666-4666-8666-666666666666';
const FILE_UUID = '77777777-7777-4777-8777-777777777777';

/** Writes the library under `root`; it also makes a sibling temp dir beside `root`, so always pass `<tmp>/tests_source` and remove `<tmp>` afterwards; returns the UUIDs that must be listed, in listing order. */
export function makeLibraryFixture(root: string): { listed: string[] } {
  const mk = (...p: string[]) => fs.mkdirSync(path.join(root, ...p), { recursive: true });
  mk('cyber-hygiene', A);
  mk('cyber-hygiene', C);
  mk('intel-driven', B);
  // near-UUID name
  mk('intel-driven', '11111111-1111-4111-8111-11111111111');
  // a file named like a UUID
  fs.writeFileSync(path.join(root, 'intel-driven', FILE_UUID), 'x');
  // a root UUID folder beside the categories
  mk(ROOT_UUID);
  // a non-category folder holding a UUID folder
  mk('docs', '88888888-8888-4888-8888-888888888888');
  // a symlinked category and a symlinked test folder
  const outside = fs.mkdtempSync(path.join(path.dirname(root), 'fixture-outside-'));
  fs.mkdirSync(path.join(outside, LINKED_CATEGORY_TEST));
  fs.symlinkSync(outside, path.join(root, 'mitre-top10'));
  fs.mkdirSync(path.join(outside, 'target'));
  fs.symlinkSync(path.join(outside, 'target'), path.join(root, 'cyber-hygiene', LINKED_TEST));

  const listedIn = (category: string) =>
    fs.readdirSync(path.join(root, category)).filter(n => [A, B, C].includes(n));
  return { listed: [...listedIn('cyber-hygiene'), ...listedIn('intel-driven')] };
}
