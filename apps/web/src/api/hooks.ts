import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { ApiResponse, EventOf, TeamBotEventType } from "@teambot/contracts";
import type { ApiClient, ApiInput, ApiKey } from "./client.ts";
import type { ConnectionState, LiveEvents } from "../live/events.ts";
import type { LiveReplies, LiveReply } from "../live/live-replies.ts";

export interface Services {
  api: ApiClient;
  events: LiveEvents;
  replies: LiveReplies;
  /** True when running on the mock layer (VITE_MOCK=1); shown as a "demo" marker. */
  demo: boolean;
  /**
   * URL of a live MJPEG route (LiveRoutes.computerLive / stationLive) usable as <img src>, with ?access_token.
   * Undefined when there is no server to stream from (demo layer).
   */
  liveUrl(path: string): string | undefined;
}

export const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error("useServices outside ServicesContext");
  return s;
}

type LooseInput = { params?: Record<string, string>; query?: unknown; body?: unknown; signal?: AbortSignal };

export function callApi<K extends ApiKey>(api: ApiClient, key: K, input?: ApiInput<K> | LooseInput): Promise<ApiResponse<K>> {
  return (api.call as (k: ApiKey, i?: unknown) => Promise<ApiResponse<K>>)(key, input);
}

export function apiQueryKey(key: ApiKey, input?: LooseInput): QueryKey {
  return [key, input?.params ?? {}, input?.query ?? {}, input?.body ?? {}];
}

export function useApiQuery<K extends ApiKey>(
  key: K,
  input?: ApiInput<K>,
  opts: { enabled?: boolean; refetchInterval?: number | false; staleTime?: number } = {},
) {
  const { api } = useServices();
  return useQuery({
    queryKey: apiQueryKey(key, input as LooseInput),
    queryFn: ({ signal }) => callApi(api, key, { ...(input as LooseInput), signal }),
    ...opts,
  });
}

export function useApiMutation<K extends ApiKey>(
  key: K,
  opts: { invalidate?: ApiKey[]; onSuccess?: (data: ApiResponse<K>, input: ApiInput<K>) => void; onError?: (err: unknown) => void } = {},
) {
  const { api } = useServices();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ApiInput<K>) => callApi(api, key, input),
    onSuccess: async (data, input) => {
      opts.onSuccess?.(data, input);
      await Promise.all((opts.invalidate ?? []).map((k) => qc.invalidateQueries({ queryKey: [k] })));
    },
    ...(opts.onError ? { onError: opts.onError } : {}),
  });
}

export function useConnectionState(): ConnectionState {
  const { events } = useServices();
  return useSyncExternalStore((fn) => events.onState(fn), () => events.state(), () => events.state());
}

export function useLiveReplies(threadId: string | undefined): readonly LiveReply[] {
  const { replies } = useServices();
  return useSyncExternalStore(
    (fn) => (threadId ? replies.subscribe(threadId, fn) : () => {}),
    () => replies.replies(threadId),
    () => replies.replies(threadId),
  );
}

/** Calls `handler` for live events of the given types while the component is mounted. */
export function useLiveEvent<T extends TeamBotEventType>(types: readonly T[], handler: (e: EventOf<T>) => void): void {
  const { events } = useServices();
  const ref = useRef(handler);
  ref.current = handler;
  const key = types.join(",");
  useEffect(() => {
    const wanted = new Set<string>(key.split(","));
    return events.subscribe(
      (e) => ref.current(e as EventOf<T>),
      (e) => wanted.has(e.type),
    );
  }, [events, key]);
}
