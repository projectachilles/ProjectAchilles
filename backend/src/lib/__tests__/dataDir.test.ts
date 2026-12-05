import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { BACKEND_DATA_DIR } from '../dataDir.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('BACKEND_DATA_DIR', () => {
  it('is the data folder inside the backend folder', () => {
    expect(fs.existsSync(path.join(backendRoot, 'package.json'))).toBe(true);
    expect(BACKEND_DATA_DIR).toBe(path.join(backendRoot, 'data'));
  });

  // In the image the backend folder is /app, so its data folder is /app/data, the
  // repo-cache volume. A default built from `../../data` beside server.ts resolved
  // to /data, outside the volume, and the clones were made again on every recreate.
  it('server.ts builds no default from a folder outside the backend', () => {
    const source = fs.readFileSync(path.join(backendRoot, 'src', 'server.ts'), 'utf8');
    expect(source).not.toMatch(/['"`]\.\.\/\.\.\/data\b/);
  });
});
