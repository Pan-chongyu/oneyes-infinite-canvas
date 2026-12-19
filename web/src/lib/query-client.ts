import { QueryClient } from "@tanstack/react-query";

export const DEFAULT_QUERY_STALE_MS = 30_000;

export const queryClient = new QueryClient({
    defaultOptions: {
        queries: { staleTime: DEFAULT_QUERY_STALE_MS, retry: false, refetchOnWindowFocus: false },
    },
});
