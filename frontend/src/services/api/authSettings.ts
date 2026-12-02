import { apiClient } from '@/hooks/useAuthenticatedApi';

/** The sign-in settings the server runs with (OIDC mode). Never holds the client secret. */
export interface SignInSettings {
  providerName: string;
  issuer: string;
  clientId: string;
  /** Where the client secret goes at the token endpoint: the Authorization header or the request body. */
  tokenAuthMethod: 'basic' | 'post';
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
  /** How often each user is checked again with the provider, in minutes. */
  revalidateMinutes: number;
  /** Active users, and how many of them have a refresh token (the ones the re-check can reach). */
  refreshTokens: { users: number; withToken: number };
}

export const authSettingsApi = {
  async get(): Promise<SignInSettings> {
    const res = await apiClient.get<{ success: boolean; data: SignInSettings }>('/auth/settings');
    return res.data.data;
  },
};
