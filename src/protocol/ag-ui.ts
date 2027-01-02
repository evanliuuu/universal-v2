import { AgUiMessageSchema } from "./messages";
import { JsonPatchOp } from "./types";
import { UniversalDocument } from "../state/patch";

export type AgUiMessage = import("./messages").AgUiMessage;

export type PeerRelayMessage = Extract<
  AgUiMessage,
  { type: "RUN_FINISHED" | "PREFETCH_HIT" }
>;

export function parseAgUiMessage(raw: unknown): AgUiMessage | null {
  const result = AgUiMessageSchema.safeParse(raw);
  return result.success ? result.data : null;
}

/** Fan-out only peer telemetry frames that already pass the wire schema. */
export function parsePeerRelayMessage(raw: unknown): PeerRelayMessage | null {
  const parsed = parseAgUiMessage(raw);
  if (parsed?.type === "RUN_FINISHED" || parsed?.type === "PREFETCH_HIT") {
    return parsed;
  }
  return null;
}

export function encodeStateSnapshot(
  sessionId: string,
  seq: number,
  document: UniversalDocument,
) {
  return {
    type: "STATE_SNAPSHOT" as const,
    sessionId,
    seq,
    state: document.state,
    ui: document.ui,
  };
}

export function encodeStateDelta(
  sessionId: string,
  seq: number,
  patch: JsonPatchOp[],
) {
  return {
    type: "STATE_DELTA" as const,
    sessionId,
    seq,
    patch,
  };
}

export function encodeUiDelta(
  sessionId: string,
  seq: number,
  patch: JsonPatchOp[],
) {
  return {
    type: "UI_DELTA" as const,
    sessionId,
    seq,
    patch,
  };
}

export function encodeEvent(sessionId: string, event: unknown) {
  return {
    type: "EVENT" as const,
    sessionId,
    event,
  };
}

export function encodeRunFinished(
  sessionId: string,
  seq: number,
  tier: string,
  latencyMs: number,
) {
  return {
    type: "RUN_FINISHED" as const,
    sessionId,
    seq,
    tier,
    latencyMs,
  };
}

export function encodePrefetchHit(
  sessionId: string,
  key: string,
  latencyMs: number,
) {
  return {
    type: "PREFETCH_HIT" as const,
    sessionId,
    key,
    latencyMs,
  };
}

export function encodeConnected(
  sessionId: string | null,
  seq: number,
  authorized: boolean,
  extra: { edge?: boolean; port?: number } = {},
) {
  return {
    type: "CONNECTED" as const,
    sessionId,
    seq,
    authorized,
    ...(extra.edge !== undefined ? { edge: extra.edge } : {}),
    ...(extra.port !== undefined ? { port: extra.port } : {}),
  };
}

export function encodeJoinOk(
  sessionId: string,
  serverSeq: number,
  snapshot: { state: unknown; ui: unknown } | null = null,
) {
  return {
    type: "JOIN_OK" as const,
    sessionId,
    serverSeq,
    snapshot,
  };
}

export function encodeRejected(
  sessionId: string,
  serverSeq: number,
  reason: string,
  extra: { snapshot?: { state: unknown; ui: unknown } | null } = {},
) {
  return {
    type: "REJECTED" as const,
    sessionId,
    serverSeq,
    reason,
    ...(extra.snapshot !== undefined ? { snapshot: extra.snapshot } : {}),
  };
}
