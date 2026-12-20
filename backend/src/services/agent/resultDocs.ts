// Which result documents a task's result becomes, and with which exit codes.
//
// One rule, read by the ingestion (results.service.ts), which writes them,
// and by the confirmed overrides (readings/overrideProjection.ts), which need
// to know the documents of a run without writing any.

import type { TaskResult } from '../../types/agent.js';

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const EXIT_CODE_UNEXPECTED = 999;

/**
 * Windows exit codes are unsigned 32-bit — NTSTATUS/HRESULT-style codes from
 * an EDR kill (e.g. 0xE0000027 = 3758096423) exceed int32, and indices
 * created before event.ERROR moved to `long` reject them with
 * document_parsing_exception, which silently dropped the stage doc after
 * MAX_INGEST_ATTEMPTS. Coerce out-of-range codes to the unexpected-error
 * sentinel and keep the original value in ERROR_raw.
 */
export function sanitizeExitCode(exitCode: number): { code: number; raw?: string } {
  if (Number.isInteger(exitCode) && exitCode >= INT32_MIN && exitCode <= INT32_MAX) {
    return { code: exitCode };
  }
  return { code: EXIT_CODE_UNEXPECTED, raw: String(exitCode) };
}

/** One result document of a run: its id, its control (null for the one document of a standalone test) and the exit code stored on it. */
export interface ResultDoc {
  id: string;
  controlId: string | null;
  exitCode: number | null;
}

/** True when the result is filed as one document per control: it has controls, and they are the dispatched test's. */
export function isFannedOut(testUuid: string | undefined, result: TaskResult): boolean {
  return !!result.bundle_results?.controls?.length && result.bundle_results.bundle_id === testUuid;
}

/**
 * The documents `ingestResult` writes for this result: `<task>::<control>`
 * per control of a bundle that is the dispatched test's, else `<task>` alone.
 */
export function resultDocsOf(taskId: string, testUuid: string | undefined, result: TaskResult): ResultDoc[] {
  if (isFannedOut(testUuid, result)) {
    return result.bundle_results!.controls.map((c) => ({
      id: `${taskId}::${c.control_id}`,
      controlId: c.control_id,
      exitCode: sanitizeExitCode(c.exit_code).code,
    }));
  }
  return [{ id: taskId, controlId: null, exitCode: sanitizeExitCode(result.exit_code).code }];
}
