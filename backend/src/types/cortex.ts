// Palo Alto Cortex XDR public API. Read-only: the integration never writes.

export type CortexKeyType = 'standard' | 'advanced';

export type CortexPermissionMode = 'read_only' | 'response';

export interface CortexCredentials {
  api_url: string;
  api_key_id: string;
  api_key: string;
  key_type: CortexKeyType;
  permission_mode: CortexPermissionMode;
}

export type CortexRawAlert = Record<string, unknown>;

export type CortexTimeField = 'server_creation_time' | 'creation_time';

/** v1 is Palo Alto's legacy alerts API, for tenants without v2. */
export type CortexAlertsApi = 'v2' | 'v1';
