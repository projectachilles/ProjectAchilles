// Cortex XDR analytics: the shared endpoint-EDR alert analytics
// (edr/alert-analytics.service.ts) pointed at achilles-cortex. Alert docs share
// the normalized shape and the enrichment pass writes f0rtika.cortex_* flags
// with the same rules, so every alert/correlation/coverage query applies
// unchanged. There is no posture score yet, so that series stays empty.

import { EdrAlertAnalyticsService } from '../edr/alert-analytics.service.js';
import { CORTEX_INDEX } from './index-management.js';

export class CortexAnalyticsService extends EdrAlertAnalyticsService {
  constructor() {
    super(CORTEX_INDEX, 'cortex');
  }
}
