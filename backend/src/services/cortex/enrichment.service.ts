// Cortex XDR enrichment: the shared endpoint-EDR evidence-correlation pass
// (edr/alert-enrichment.service.ts) over achilles-cortex, writing
// f0rtika.cortex_* flags.

import type { Client } from '@elastic/elasticsearch';
import { EdrAlertEnrichmentService } from '../edr/alert-enrichment.service.js';
import { CORTEX_RULE_REVISION } from './defaults.js';
import { CORTEX_INDEX } from './index-management.js';

export class CortexEnrichmentService extends EdrAlertEnrichmentService {
  constructor(client: Client, resultsIndexPattern: string) {
    super(client, resultsIndexPattern, { alertIndex: CORTEX_INDEX, flagPrefix: 'cortex', ruleRevision: CORTEX_RULE_REVISION });
  }
}
