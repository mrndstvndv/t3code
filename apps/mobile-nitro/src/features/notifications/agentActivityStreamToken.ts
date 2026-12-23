import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createEnvironmentCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { t3Platform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";

const STREAM_TOKEN_TIMEOUT_MS = 15_000;
const REFRESH_WITHIN_MS = Duration.toMillis(Duration.days(7));

const StoredStreamToken = Schema.Struct({
  token: Schema.String,
  expiresAt: Schema.String,
});
const StoredStreamTokenJson = Schema.fromJsonString(StoredStreamToken);
const decodeStoredStreamToken = Schema.decodeUnknownOption(StoredStreamTokenJson);
const encodeStoredStreamToken = Schema.encodeUnknownOption(StoredStreamTokenJson);

const storageKey = (environmentId: EnvironmentId) =>
  `t3code.agent-activity-stream-token.${environmentId}`;

function loadStreamToken(environmentId: EnvironmentId) {
  try {
    const raw = t3Platform().getSecureItem(storageKey(environmentId));
    return raw === undefined ? Option.none() : decodeStoredStreamToken(raw);
  } catch {
    return Option.none();
  }
}

function saveStreamToken(environmentId: EnvironmentId, issued: typeof StoredStreamToken.Type) {
  const json = encodeStoredStreamToken(issued);
  if (Option.isNone(json)) return;
  try {
    t3Platform().setSecureItem(storageKey(environmentId), json.value);
  } catch {}
}

const issueAgentActivityStreamToken = Effect.fn("nitro.agentActivityStreamToken.issue")(
  function* () {
    return yield* executeConnectedEnvironmentHttpRequest({
      group: "agentActivity",
      method: "POST",
      url: (urls) => urls.issueStreamToken(),
      timeoutMs: STREAM_TOKEN_TIMEOUT_MS,
      request: ({ client, headers }) => client.issueStreamToken({ headers }),
    });
  },
);

const ensureStreamToken = Effect.fn("nitro.agentActivityStreamToken.ensure")(function* (
  environmentId: EnvironmentId,
) {
  const now = yield* DateTime.now;
  const stored = loadStreamToken(environmentId);
  if (
    Option.isSome(stored) &&
    Date.parse(stored.value.expiresAt) - DateTime.toEpochMillis(now) > REFRESH_WITHIN_MS
  ) {
    return stored.value.token;
  }
  const issued = yield* issueAgentActivityStreamToken();
  saveStreamToken(environmentId, issued);
  return issued.token;
});

/** The stored stream token while it has over a week left, else a newly issued one. */
const issueAgentActivityStreamTokenCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "nitro:agent-activity:stream-token:issue",
  execute: (_input: void, _registry, environmentId) => ensureStreamToken(environmentId),
});

/** The stream token for `environmentId`, or null when it cannot be had. */
export async function requestAgentActivityStreamToken(
  environmentId: EnvironmentId,
): Promise<string | null> {
  const result = await runAtomCommand(appAtomRegistry, issueAgentActivityStreamTokenCommand, {
    environmentId,
    input: undefined,
  });
  return result._tag === "Success" ? result.value : null;
}

/** Drops the stored stream token so the next request issues a new one. */
export function forgetAgentActivityStreamToken(environmentId: EnvironmentId): void {
  try {
    t3Platform().removeSecureItem(storageKey(environmentId));
  } catch {}
}
