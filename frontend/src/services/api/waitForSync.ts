export interface WaitForSyncOptions<S> {
  intervalMs?: number;
  maxMs?: number;
  isCancelled?: () => boolean;
  onStatus?: (status: S) => void;
}

/** Read an EDR's sync status until its background sync finishes; null when `isCancelled()` turns true. */
export async function waitForSync<S extends { inProgress: boolean }>(
  getStatus: () => Promise<S>,
  { intervalMs = 3000, maxMs = 30 * 60_000, isCancelled = () => false, onStatus }: WaitForSyncOptions<S> = {},
): Promise<S | null> {
  const deadline = Date.now() + maxMs;
  let status: S | null = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    if (isCancelled()) return null;
    status = await getStatus();
    if (isCancelled()) return null;
    onStatus?.(status);
    if (!status.inProgress) break;
  }
  return status;
}
