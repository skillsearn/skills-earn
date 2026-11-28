import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, qs } from './api';
import type { Paged } from './types';

/** Paginated list bound to an API path + filter object. */
/** `E` types extra fields the endpoint returns next to the page (e.g. a summary). */
export function usePaged<T, E extends object = object>(key: string, path: string, filters: Record<string, string | number | undefined>, pageSize = 20) {
  const [page, setPage] = useState(1);
  const filterKey = JSON.stringify(filters);
  useEffect(() => setPage(1), [filterKey]);
  const query = useQuery({
    queryKey: [key, path, filterKey, page, pageSize],
    queryFn: () => api.get<Paged<T> & Partial<E>>(`${path}${qs({ ...filters, page, pageSize })}`),
    placeholderData: keepPreviousData,
  });
  return { ...query, page, setPage, pageSize };
}

export function useDebounced<T>(value: T, ms = 350): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export interface PublicSettings {
  registration: { referralRequired: boolean };
  commission: { maxGenerations: number };
}

/** Public platform settings (referral rule, turnover depth). */
export function usePublicSettings() {
  return useQuery({ queryKey: ['public-settings'], queryFn: () => api.get<PublicSettings>('/settings/public'), staleTime: 5 * 60_000 });
}

/**
 * Public GET that renders instantly from the last copy saved in this browser, then refreshes in the
 * background. Keeps the home page usable while the API server is waking up.
 */
export function useCachedGet<T>(key: string, path: string) {
  const storeKey = `cache:${path}`;
  return useQuery({
    queryKey: [key],
    queryFn: async () => {
      const data = await api.get<T>(path);
      try { localStorage.setItem(storeKey, JSON.stringify(data)); } catch { /* storage full or blocked */ }
      return data;
    },
    initialData: () => {
      try { const raw = localStorage.getItem(storeKey); return raw ? (JSON.parse(raw) as T) : undefined; } catch { return undefined; }
    },
    initialDataUpdatedAt: 0, // always refetch once on mount
  });
}
