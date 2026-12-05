import path from 'path';
import { fileURLToPath } from 'url';

/**
 * The backend's own data folder, where the test libraries and the agent source
 * are cloned by default: `backend/data` in a checkout (`src/lib` and `dist/lib`
 * are both two levels below the backend folder), `/app/data` in the image, which
 * is the `repo-cache` volume in both compose files.
 */
export const BACKEND_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');
