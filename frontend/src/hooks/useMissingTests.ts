import { useEffect, useState } from 'react';
import { useHasPermission } from '@/hooks/useAppRole';
import { browserApi } from '@/services/api/browser';

/**
 * Ids of tests that schedules or campaigns use but no library source lists any more.
 * `missing` is null while loading and on any error (a 403 included): no marks then.
 */
export function useMissingTests(): { missing: ReadonlySet<string> | null } {
  const [missing, setMissing] = useState<ReadonlySet<string> | null>(null);
  const canRead = useHasPermission('tests:library:read');

  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    browserApi.getMissingReferences().then(
      (report) => {
        if (cancelled) return;
        setMissing(new Set([
          ...report.schedules.map((s) => s.testUuid),
          ...report.campaigns.flatMap((c) => c.missingTestUuids),
        ]));
      },
      () => {
        if (!cancelled) setMissing(null);
      },
    );
    return () => { cancelled = true; };
  }, [canRead]);

  return { missing };
}
