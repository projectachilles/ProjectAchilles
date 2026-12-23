import { useState, useEffect } from 'react';
import { cortexApi } from '@/services/api/cortex';
import { useCapabilities } from '@/hooks/useCapabilities';

/**
 * Whether the Cortex XDR integration is configured, for conditional UI
 * rendering. Asks nothing of a backend without the integration.
 */
export function useCortexConfig(): { configured: boolean; loading: boolean } {
  const { cortex, loaded } = useCapabilities();
  /** Null until the settings were read. */
  const [configured, setConfigured] = useState<boolean | null>(null);

  useEffect(() => {
    if (!cortex) return;
    let cancelled = false;
    cortexApi.getSettings()
      .then((settings) => { if (!cancelled) setConfigured(settings.configured); })
      .catch(() => { if (!cancelled) setConfigured(false); });
    return () => { cancelled = true; };
  }, [cortex]);

  return {
    configured: cortex && configured === true,
    loading: loaded === false || (cortex && configured === null),
  };
}
