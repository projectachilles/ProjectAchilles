// Loads the env file and checks the sign-in mode. server.ts imports this
// first, so every module loaded after it sees the final environment.
import dotenv from 'dotenv';
import { authMode } from './services/auth/authMode.js';

dotenv.config();

try {
  authMode();
} catch (error) {
  console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
