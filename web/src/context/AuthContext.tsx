import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, setCsrfToken } from '../lib/api';
import type { MeResponse, User } from '../types';

interface LoginResponse {
  user: User;
  csrfToken: string;
  expiresAt: string;
  mfaRequired?: false;
}

interface MfaChallengeResponse {
  mfaRequired: true;
  challengeToken: string;
}

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  login(
    email: string,
    password: string,
  ): Promise<{ mfaRequired: true; challengeToken: string } | null>;
  completeMfa(challengeToken: string, code: string): Promise<void>;
  logout(): Promise<void>;
  refresh(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const queryClient = useQueryClient();

  const refresh = useCallback(async () => {
    try {
      const me = await api.get<MeResponse>('/auth/me');
      setCsrfToken(me.csrfToken);
      setUser(me.user);
    } catch {
      setCsrfToken(null);
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onUnauthorized = () => {
      setUser(null);
      setCsrfToken(null);
      queryClient.clear();
    };
    window.addEventListener('id:unauthorized', onUnauthorized);
    return () => window.removeEventListener('id:unauthorized', onUnauthorized);
  }, [queryClient]);

  const login = useCallback(
    async (email: string, password: string) => {
      const result = await api.post<LoginResponse | MfaChallengeResponse>('/auth/login', {
        email,
        password,
      });
      if ('mfaRequired' in result && result.mfaRequired) {
        return { mfaRequired: true as const, challengeToken: result.challengeToken };
      }
      setCsrfToken(result.csrfToken);
      setUser(result.user);
      queryClient.clear();
      return null;
    },
    [queryClient],
  );

  const completeMfa = useCallback(
    async (challengeToken: string, code: string) => {
      const result = await api.post<LoginResponse>('/auth/login/mfa', { challengeToken, code });
      setCsrfToken(result.csrfToken);
      setUser(result.user);
      queryClient.clear();
    },
    [queryClient],
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      setCsrfToken(null);
      setUser(null);
      queryClient.clear();
    }
  }, [queryClient]);

  const value = useMemo(
    () => ({ user, loading, login, completeMfa, logout, refresh }),
    [user, loading, login, completeMfa, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
