import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  connectionRouteKind,
  routeHttpBaseUrl,
  usableRoutes,
  type ConnectionRouteKind,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { Platform } from "nitro-ui-core";
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";

import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { preferencesAtom, preferencesLoadedAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import {
  forgetAgentActivityStreamToken,
  requestAgentActivityStreamToken,
} from "./agentActivityStreamToken.ts";
import { reissuableRejectedSources, removedEnvironmentIds } from "./localAgentActivity.logic.ts";
import { appUrlScheme } from "./pushRegistration.ts";

// Routes the background service can reach without the app's relay or ssh transport.
const STREAMABLE_ROUTE_KINDS: ReadonlySet<ConnectionRouteKind> = new Set([
  "loopback",
  "lan",
  "tailnet",
  "vpn",
]);

const STREAM_TOKEN_RETRY_MIN_MS = 30_000;
const STREAM_TOKEN_RETRY_MAX_MS = 10 * 60_000;

interface LocalAgentActivitySync {
  readonly sources: ReadonlyArray<{
    readonly id: string;
    readonly urls: ReadonlyArray<string>;
    readonly token: string;
  }>;
  readonly ongoingEnabled: boolean;
}

interface LocalSourceCandidate {
  readonly environmentId: EnvironmentId;
  readonly bearerToken: string | null;
  readonly urls: ReadonlyArray<string>;
}

// Credentials follow the route in use, so a relay-managed connection has none to hand over.
const localSourceCandidatesAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  return [...catalog.entries].flatMap(([environmentId, entry]): LocalSourceCandidate[] => {
    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    const target = prepared?.target ?? entry.target;
    if (target._tag === "RelayConnectionTarget") return [];
    const httpBaseUrl = prepared?.httpBaseUrl ?? connectionCatalogDisplayUrl(entry) ?? "";
    // The service keeps running after the app leaves the network it last used, so it gets
    // every direct route; the one in use goes first.
    const routes = usableRoutes(entry).flatMap((route) => {
      const kind = connectionRouteKind(route);
      const url = routeHttpBaseUrl(route);
      return kind === "relay" || kind === "ssh" || url === null ? [] : [{ kind, url }];
    });
    const primaryKind = routes.find((route) => route.url === httpBaseUrl)?.kind;
    const urls = [
      ...new Set(
        [{ url: httpBaseUrl, kind: primaryKind }, ...routes]
          .filter(
            ({ url, kind }) =>
              url !== "" &&
              (url.startsWith("https:") ||
                (kind !== undefined && STREAMABLE_ROUTE_KINDS.has(kind))),
          )
          .map(({ url }) => url),
      ),
    ];
    if (urls.length === 0) return [];
    const authorization = prepared?.httpAuthorization;
    return [
      {
        environmentId,
        bearerToken: authorization?._tag === "Bearer" ? authorization.token : null,
        urls,
      },
    ];
  });
}).pipe(Atom.withLabel("nitro:local-agent-activity-candidates"));

// Token requests chain on `forgetting`, so none can read back a stored token being forgotten.
function forgetStreamTokens(
  environmentIds: ReadonlyArray<EnvironmentId>,
  forgetting: { current: Promise<unknown> },
  setStreamTokens: Dispatch<SetStateAction<ReadonlyMap<string, string>>>,
): void {
  const forgotten = forgetting.current.then(() =>
    environmentIds.forEach(forgetAgentActivityStreamToken),
  );
  forgetting.current = forgotten;
  void forgotten.then(() =>
    setStreamTokens((current) => {
      const next = new Map(current);
      for (const environmentId of environmentIds) next.delete(environmentId);
      return next;
    }),
  );
}

function syncNativeSources(sync: LocalAgentActivitySync): void {
  try {
    t3Platform().setAndroidLocalAgentActivitySources(
      JSON.stringify(sync.sources),
      appUrlScheme(t3Platform().getAppBuild().bundleId),
      sync.ongoingEnabled,
    );
  } catch {}
}

function takeRejectedSources(): ReadonlyArray<string> {
  try {
    return t3Platform().takeAndroidRejectedLocalAgentActivitySources();
  } catch {
    return [];
  }
}

/**
 * Fork: while signed out of T3 Connect on Android, streams agent activity straight from each
 * directly reachable saved environment in a foreground service instead of relay FCM pushes.
 */
function useLocalAgentActivitySync(): void {
  const candidates = useAtomValue(localSourceCandidatesAtom);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const [streamTokens, setStreamTokens] = useState<ReadonlyMap<string, string>>(() => new Map());
  const streamTokenRequests = useRef(new Set<string>());
  // A request often fails before the app reconnects after launch, so failures retry with backoff.
  const [streamTokenRetry, setStreamTokenRetry] = useState(0);
  const streamTokenRetryDelayMs = useRef(STREAM_TOKEN_RETRY_MIN_MS);
  const forgettingStreamTokens = useRef<Promise<unknown>>(Promise.resolve());
  const previousEnvironmentIds = useRef<EnvironmentId[] | null>(null);
  // Signed in, the relay delivers these through FCM; streaming as well would show them twice.
  const active = Platform.OS === "android" && account === null;
  const reachable = active ? candidates : [];
  const sources = reachable
    .flatMap(({ environmentId: id, urls, bearerToken }) => {
      if (bearerToken !== null) return [{ id, urls, token: bearerToken }];
      const token = streamTokens.get(id);
      return token === undefined ? [] : [{ id, urls, token }];
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  // Key-bound (DPoP) sessions expose no bearer token the service could present.
  const pendingStreamTokens = reachable
    .filter(
      ({ environmentId, bearerToken }) => bearerToken === null && !streamTokens.has(environmentId),
    )
    .map(({ environmentId }) => environmentId)
    .sort();
  // Syncing before these load would stop the service on every launch and then restart it.
  const syncKey =
    accountLoaded && preferencesLoaded && catalog.isReady
      ? JSON.stringify({ sources, ongoingEnabled: preferences.liveActivitiesEnabled !== false })
      : null;
  const environmentIdsKey = catalog.isReady ? JSON.stringify([...catalog.entries.keys()]) : null;
  const streamTokenKey = JSON.stringify({ pending: pendingStreamTokens, retry: streamTokenRetry });

  // Reissues stream tokens the native service saw refused, at launch and on each return.
  useEffect(() => {
    if (Platform.OS !== "android" || !catalog.isReady) return;
    const reissueRejected = () => {
      const bearerTokens = Object.fromEntries(
        appAtomRegistry
          .get(localSourceCandidatesAtom)
          .map(({ environmentId, bearerToken }) => [environmentId, { bearerToken }]),
      ) as Record<EnvironmentId, { readonly bearerToken: string | null }>;
      const rejected = reissuableRejectedSources(takeRejectedSources(), bearerTokens);
      if (rejected.length > 0)
        forgetStreamTokens(rejected, forgettingStreamTokens, setStreamTokens);
    };
    reissueRejected();
    return onAppStateChange((state) => {
      if (state === "active") reissueRejected();
    });
  }, [catalog.isReady]);

  // Drops the stored stream token of each removed environment.
  useEffect(() => {
    if (Platform.OS !== "android" || environmentIdsKey === null) return;
    const current = JSON.parse(environmentIdsKey) as EnvironmentId[];
    const previous = previousEnvironmentIds.current;
    previousEnvironmentIds.current = current;
    const removed = previous === null ? [] : removedEnvironmentIds(previous, current);
    if (removed.length > 0) forgetStreamTokens(removed, forgettingStreamTokens, setStreamTokens);
  }, [environmentIdsKey]);

  // Asks each DPoP environment for the stream token the native service presents.
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const { pending } = JSON.parse(streamTokenKey) as { pending: EnvironmentId[] };
    for (const environmentId of pending) {
      if (streamTokenRequests.current.has(environmentId)) continue;
      streamTokenRequests.current.add(environmentId);
      void forgettingStreamTokens.current
        .then(() => requestAgentActivityStreamToken(environmentId))
        .then((token) => {
          streamTokenRequests.current.delete(environmentId);
          if (token !== null) {
            streamTokenRetryDelayMs.current = STREAM_TOKEN_RETRY_MIN_MS;
            setStreamTokens((current) => new Map(current).set(environmentId, token));
            return;
          }
          const delayMs = streamTokenRetryDelayMs.current;
          streamTokenRetryDelayMs.current = Math.min(delayMs * 2, STREAM_TOKEN_RETRY_MAX_MS);
          setTimeout(() => setStreamTokenRetry((attempt) => attempt + 1), delayMs);
        });
    }
  }, [streamTokenKey]);

  // Starts or stops the native foreground service that mirrors saved environments.
  useEffect(() => {
    if (Platform.OS !== "android" || syncKey === null) return;
    // Parsed from the key so the effect's dependency changes only when the key does.
    syncNativeSources(JSON.parse(syncKey) as LocalAgentActivitySync);
  }, [syncKey]);
}

export function LocalAgentActivitySync() {
  useLocalAgentActivitySync();
  return null;
}
