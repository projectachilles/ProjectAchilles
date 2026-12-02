import { apiClient } from '@/hooks/useAuthenticatedApi';

/** The sign-in settings the server runs with (OIDC mode). Never holds the client secret. */
export interface SignInSettings {
  providerName: string;
  issuer: string;
  clientId: string;
  redirectUri: string;
  /** One space-separated string. */
  scopes: string;
  roleClaim: string;
  roleMap: { admin: string[]; operator: string[]; analyst: string[]; explorer: string[] };
  sessionIdleMinutes: number;
  sessionMaxHours: number;
  logout: 'local' | 'provider';
  privateCa: boolean;
  organizationId: string | null;
}

export const authSettingsApi = {
  async get(): Promise<SignInSettings> {
    const res = await apiClient.get<{ success: boolean; data: SignInSettings }>('/auth/settings');
    return res.data.data;
  },
};
