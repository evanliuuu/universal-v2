import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentMode, runAgent } from "../src/agent/loop";
import {
  OpenRouterChatRequest,
  setOpenRouterChat,
} from "../src/agent/openrouter";
import { routeModelTier, executionTierForModel } from "../src/agent/router";
import { tryCompiled } from "../src/runtime/compiled";
import { safeApplyPatches } from "../src/state/safe-patch";
import { createDocument } from "../src/state/patch";
import { createSeedState } from "../src/state/seed";
import { tryReflex } from "../src/runtime/reflex";
import { createSemanticEvent } from "../src/state/store";
import { ExecutionTier, SemanticEvent } from "../src/protocol/types";
import { executePlan } from "../src/agent/executor";
import { executeLive } from "../src/agent/executor-live";
import { planLive } from "../src/agent/planner-live";
import { planMock } from "../src/agent/planner";
import {
  buildPlannerContext,
  PlannerContext,
  RecentEventSummary,
} from "../src/agent/context-pack";
import { decideDelta, decideSnapshot } from "../src/sync/conflict";
import { SessionRoom } from "../src/sync/session-room";
import {
  explainFailure,
  histogram,
  SessionHealth,
} from "../src/runtime/observability";
import { renderTree } from "../src/widgets/registry";
import { NARROW_BREAKPOINT, shouldStackWindows } from "../src/runtime/narrow";
import { VIEWPORT_CSS } from "../src/runtime/renderer";
import { VIEWPORT_PATCH_BUDGET, diffWidgets } from "../src/state/widget-diff";
import {
  VIRTUAL_WINDOW,
  VIRTUALIZE_AFTER,
  shouldVirtualize,
  visibleSlice,
} from "../src/widgets/virtual-list";
import { FILE_ITEMS } from "../src/apps/files";
import { runEnduranceSession } from "../src/runtime/session-endurance";
import { WidgetNode } from "../src/protocol/types";
import { eventKey } from "../src/protocol/messages";
import {
  encodeConnected,
  encodeEvent,
  encodeJoinOk,
  encodePrefetchHit,
  encodeRejected,
  encodeRunFinished,
  encodeStateDelta,
  encodeStateSnapshot,
  encodeUiDelta,
  parseAgUiMessage,
  parsePeerRelayMessage,
} from "../src/protocol/ag-ui";
import { PrefetchCache } from "../src/agent/prefetch";

const __dirname = dirname(fileURLToPath(import.meta.url));

type AssertStep = {
  path: string;
  exists?: boolean;
  eq?: unknown;
};

type EvalStep = {
  event: Omit<SemanticEvent, "at">;
  assert: AssertStep;
  expectTier?: ExecutionTier;
  /** Canned model patch payload for agentMode=live-fixture */
  modelPatches?: unknown;
};

type EvalSequence = {
  name: string;
  agentMode?: AgentMode;
  /** Queued JSON bodies for planner then executor OpenRouter calls. */
  mockResponses?: unknown[];
  steps: EvalStep[];
};

function getAtPath(obj: unknown, path: string): unknown {
  const parts = path.replace(/^\//, "").split("/");
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

async function dispatchStep(
  doc: ReturnType<typeof createDocument>,
  event: SemanticEvent,
  agentMode: AgentMode,
  modelPatches?: unknown,
  recentEvents: RecentEventSummary[] = [],
): Promise<{ doc: typeof doc; tier: ExecutionTier }> {
  const reflex = tryReflex(doc, event);
  if (reflex.handled) {
    const result = safeApplyPatches(doc, reflex.statePatch, reflex.uiPatch);
    if (!result.ok) throw new Error(result.error);
    return { doc: result.doc, tier: "reflex" };
  }

  const compiled = tryCompiled(doc, event);
  if (compiled.handled) {
    const result = safeApplyPatches(doc, compiled.statePatch, compiled.uiPatch);
    if (!result.ok) throw new Error(result.error);
    return { doc: result.doc, tier: "compiled" };
  }

  const modelTier = routeModelTier(event, doc.state);
  const response = await runAgent({
    mode: agentMode,
    modelTier,
    state: doc.state,
    event,
    modelPatches,
    recentEvents,
  });
  const result = safeApplyPatches(doc, response.statePatch, response.uiPatch);
  if (!result.ok) throw new Error(result.error);
  return { doc: result.doc, tier: executionTierForModel(modelTier) };
}

async function runSequence(file: string): Promise<boolean> {
  const seq: EvalSequence = JSON.parse(readFileSync(file, "utf-8"));
  let doc = createDocument(createSeedState());
  let passed = 0;
  const agentMode = seq.agentMode ?? "mock";
  const prevKey = process.env.VITE_OPENROUTER_API_KEY;
  const queue = [...(seq.mockResponses ?? [])];
  const recentEvents: RecentEventSummary[] = [];
  const captured: OpenRouterChatRequest[] = [];
  let packedOk = true;

  if (seq.mockResponses) {
    process.env.VITE_OPENROUTER_API_KEY = "eval-mock";
    setOpenRouterChat(async (req) => {
      captured.push(req);
      const next = queue.shift();
      if (next === undefined) return { ok: false, status: 503 };
      return { ok: true, content: JSON.stringify(next) };
    });
  }

  console.log(`\n▶ ${seq.name}${agentMode !== "mock" ? ` [${agentMode}]` : ""}`);

  try {
    for (const [i, step] of seq.steps.entries()) {
      const event = createSemanticEvent(step.event);
      const { doc: next, tier } = await dispatchStep(
        doc,
        event,
        agentMode,
        step.modelPatches,
        recentEvents,
      );
      doc = next;
      recentEvents.push({
        type: event.type,
        targetId: event.targetId,
        value: event.value,
      });

      const actual = getAtPath(doc.state, step.assert.path);
      let ok = false;
      if ("exists" in step.assert) {
        ok = step.assert.exists ? actual !== undefined : actual === undefined;
      } else if ("eq" in step.assert) {
        ok = JSON.stringify(actual) === JSON.stringify(step.assert.eq);
      }

      if (ok && step.expectTier && tier !== step.expectTier) {
        ok = false;
        console.log(`      tier: expected ${step.expectTier}, got ${tier}`);
      }

      const mark = ok ? "✓" : "✗";
      console.log(`  ${mark} step ${i + 1} [${tier}]: ${step.assert.path}`);
      if (!ok) {
        console.log(`      expected: ${JSON.stringify(step.assert)}`);
        console.log(`      actual:   ${JSON.stringify(actual)}`);
      } else {
        passed++;
      }
    }

    if (seq.mockResponses) {
      const packed = checkCapturedPackedPrompts(captured);
      for (const [name, ok] of packed) {
        console.log(`  ${ok ? "✓" : "✗"} ${name}`);
        if (!ok) packedOk = false;
      }
    }
  } finally {
    setOpenRouterChat(undefined);
    if (prevKey === undefined) delete process.env.VITE_OPENROUTER_API_KEY;
    else process.env.VITE_OPENROUTER_API_KEY = prevKey;
  }

  if (!packedOk) {
    console.log("  packed prompt checks failed");
    return false;
  }
  console.log(`  ${passed}/${seq.steps.length} passed`);
  return passed === seq.steps.length;
}

function parsePackedUser(req: OpenRouterChatRequest): {
  context?: PlannerContext;
  event?: unknown;
} | null {
  try {
    const parsed = JSON.parse(req.user) as {
      context?: PlannerContext;
      event?: unknown;
    };
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function checkCapturedPackedPrompts(
  captured: OpenRouterChatRequest[],
): Array<[string, boolean]> {
  const planner = captured.find((req) => req.title.includes("planner"));
  const executor = captured.find((req) => req.title.includes("executor"));
  const plannerUser = planner ? parsePackedUser(planner) : null;
  const executorUser = executor ? parsePackedUser(executor) : null;

  return [
    ["planner prompt captured", planner !== undefined],
    ["executor prompt captured", executor !== undefined],
    ["planner user includes focus", plannerUser?.context?.focus !== undefined],
    [
      "planner user includes recentEvents",
      Array.isArray(plannerUser?.context?.recentEvents),
    ],
    ["planner user includes theme", typeof plannerUser?.context?.theme === "string"],
    [
      "planner user includes openApps",
      Array.isArray(plannerUser?.context?.openApps),
    ],
    ["planner user includes dock", Array.isArray(plannerUser?.context?.dock)],
    [
      "planner user includes windows",
      Array.isArray(plannerUser?.context?.windows),
    ],
    [
      "planner user includes budget",
      typeof plannerUser?.context?.budget?.tokensUsed === "number" &&
        typeof plannerUser.context.budget.tokenLimit === "number" &&
        typeof plannerUser.context.budget.prefetchEnabled === "boolean",
    ],
    ["executor user includes focus", executorUser?.context?.focus !== undefined],
    [
      "executor user includes recentEvents",
      Array.isArray(executorUser?.context?.recentEvents),
    ],
    ["executor user includes theme", typeof executorUser?.context?.theme === "string"],
    [
      "executor user includes openApps",
      Array.isArray(executorUser?.context?.openApps),
    ],
    ["executor user includes dock", Array.isArray(executorUser?.context?.dock)],
    [
      "executor user includes windows",
      Array.isArray(executorUser?.context?.windows),
    ],
    [
      "executor user includes budget",
      typeof executorUser?.context?.budget?.tokensUsed === "number" &&
        typeof executorUser.context.budget.tokenLimit === "number" &&
        typeof executorUser.context.budget.prefetchEnabled === "boolean",
    ],
  ];
}

function checkAgUiPrefetchHit(): boolean {
  console.log("\n▶ ag-ui-prefetch-hit");
  const cases: Array<[string, boolean]> = [];

  const event = {
    type: "click" as const,
    targetId: "dock-calendar",
    at: "2026-09-15T16:00:00.000Z",
  };
  const cache = new PrefetchCache();
  cache.set(event, {
    statePatch: [],
    uiPatch: [],
    rationale: "open calendar",
  });
  const hit = cache.get(event);
  const key = eventKey(event);
  const encoded = encodePrefetchHit("sess-eval", key, 3.5);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["prefetch cache returns the stored response", hit?.rationale === "open calendar"]);
  cases.push(["prefetch cache records a hit", cache.hits === 1 && cache.misses === 0]);
  cases.push(["wire key matches eventKey", encoded.key === "click:dock-calendar"]);
  cases.push(["encode type is PREFETCH_HIT", encoded.type === "PREFETCH_HIT"]);
  cases.push(["encode keeps session and latency", encoded.sessionId === "sess-eval" && encoded.latencyMs === 3.5]);
  cases.push(["parse accepts a valid hit", parsed?.type === "PREFETCH_HIT"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "PREFETCH_HIT" &&
      parsed.key === encoded.key &&
      parsed.latencyMs === 3.5 &&
      parsed.sessionId === "sess-eval",
  ]);

  const missingKey = parseAgUiMessage({
    type: "PREFETCH_HIT",
    sessionId: "sess-eval",
    latencyMs: 1,
  });
  cases.push(["parse rejects a missing key", missingKey === null]);

  const badLatency = parseAgUiMessage({
    type: "PREFETCH_HIT",
    sessionId: "sess-eval",
    key,
    latencyMs: "fast",
  });
  cases.push(["parse rejects a non-number latency", badLatency === null]);

  const missingLatency = parseAgUiMessage({
    type: "PREFETCH_HIT",
    sessionId: "sess-eval",
    key,
  });
  cases.push(["parse rejects a missing latency", missingLatency === null]);

  const missingSession = parseAgUiMessage({
    type: "PREFETCH_HIT",
    key,
    latencyMs: 1,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badKey = parseAgUiMessage({
    type: "PREFETCH_HIT",
    sessionId: "sess-eval",
    key: 12,
    latencyMs: 1,
  });
  cases.push(["parse rejects a non-string key", badKey === null]);

  const miss = cache.get({
    type: "click",
    targetId: "dock-notes",
    at: event.at,
  });
  cases.push(["prefetch miss stays undefined", miss === undefined && cache.misses === 1]);

  const peerCache = new PrefetchCache();
  const notes = {
    type: "click" as const,
    targetId: "dock-notes",
    at: event.at,
  };
  peerCache.set(notes, {
    statePatch: [],
    uiPatch: [],
    rationale: "open notes",
  });
  const inbound = parseAgUiMessage(
    encodePrefetchHit("sess-eval", eventKey(notes), 2),
  );
  cases.push([
    "parsed inbound hit drops the peer key",
    inbound?.type === "PREFETCH_HIT" && peerCache.drop(inbound.key) === true,
  ]);
  cases.push(["dropped key is gone", peerCache.has(notes) === false]);
  cases.push(["drop of unknown key is false", peerCache.drop("click:dock-files") === false]);
  cases.push([
    "relay keeps a valid PREFETCH_HIT",
    parsePeerRelayMessage(encoded)?.type === "PREFETCH_HIT",
  ]);
  cases.push([
    "relay drops a PREFETCH_HIT missing key",
    parsePeerRelayMessage({
      type: "PREFETCH_HIT",
      sessionId: "sess-eval",
      latencyMs: 1,
    }) === null,
  ]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiRunFinished(): boolean {
  console.log("\n▶ ag-ui-run-finished");
  const cases: Array<[string, boolean]> = [];

  const encoded = encodeRunFinished("sess-eval", 12, "compiled", 18.25);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is RUN_FINISHED", encoded.type === "RUN_FINISHED"]);
  cases.push([
    "encode keeps session seq tier and latency",
    encoded.sessionId === "sess-eval" &&
      encoded.seq === 12 &&
      encoded.tier === "compiled" &&
      encoded.latencyMs === 18.25,
  ]);
  cases.push(["parse accepts a valid run", parsed?.type === "RUN_FINISHED"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "RUN_FINISHED" &&
      parsed.sessionId === "sess-eval" &&
      parsed.seq === 12 &&
      parsed.tier === "compiled" &&
      parsed.latencyMs === 18.25,
  ]);

  const missingSeq = parseAgUiMessage({
    type: "RUN_FINISHED",
    sessionId: "sess-eval",
    tier: "reflex",
    latencyMs: 2,
  });
  cases.push(["parse rejects a missing seq", missingSeq === null]);

  const missingTier = parseAgUiMessage({
    type: "RUN_FINISHED",
    sessionId: "sess-eval",
    seq: 1,
    latencyMs: 2,
  });
  cases.push(["parse rejects a missing tier", missingTier === null]);

  const badTier = parseAgUiMessage({
    type: "RUN_FINISHED",
    sessionId: "sess-eval",
    seq: 1,
    tier: 12,
    latencyMs: 2,
  });
  cases.push(["parse rejects a non-string tier", badTier === null]);

  const badLatency = parseAgUiMessage({
    type: "RUN_FINISHED",
    sessionId: "sess-eval",
    seq: 1,
    tier: "reflex",
    latencyMs: "fast",
  });
  cases.push(["parse rejects a non-number latency", badLatency === null]);

  const missingLatency = parseAgUiMessage({
    type: "RUN_FINISHED",
    sessionId: "sess-eval",
    seq: 1,
    tier: "reflex",
  });
  cases.push(["parse rejects a missing latency", missingLatency === null]);

  const missingSession = parseAgUiMessage({
    type: "RUN_FINISHED",
    seq: 1,
    tier: "reflex",
    latencyMs: 2,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "RUN_FINISHED",
    sessionId: "sess-eval",
    seq: "12",
    tier: "reflex",
    latencyMs: 2,
  });
  cases.push(["parse rejects a non-number seq", badSeq === null]);
  cases.push([
    "relay keeps a valid RUN_FINISHED",
    parsePeerRelayMessage(encoded)?.type === "RUN_FINISHED",
  ]);
  cases.push([
    "relay drops a RUN_FINISHED missing latency",
    parsePeerRelayMessage({
      type: "RUN_FINISHED",
      sessionId: "sess-eval",
      seq: 1,
      tier: "reflex",
    }) === null,
  ]);

  const health = new SessionHealth();
  if (parsed?.type === "RUN_FINISHED") {
    health.record(parsed.tier, parsed.latencyMs);
  }
  const snap = health.snapshot();
  cases.push([
    "health records peer run latency",
    snap.lastMs === 18.25 && snap.lastTier === "compiled" && snap.totalEvents === 1,
  ]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiConnected(): boolean {
  console.log("\n▶ ag-ui-connected");
  const cases: Array<[string, boolean]> = [];

  const encoded = encodeConnected("sess-eval", 4, true, { edge: true });
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is CONNECTED", encoded.type === "CONNECTED"]);
  cases.push([
    "encode keeps session seq authorized and edge",
    encoded.sessionId === "sess-eval" &&
      encoded.seq === 4 &&
      encoded.authorized === true &&
      encoded.edge === true,
  ]);
  cases.push(["parse accepts a valid connected frame", parsed?.type === "CONNECTED"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "CONNECTED" &&
      parsed.sessionId === "sess-eval" &&
      parsed.seq === 4 &&
      parsed.authorized === true &&
      parsed.edge === true,
  ]);

  const local = encodeConnected(null, 0, false, { port: 8787 });
  const localParsed = parseAgUiMessage(local);
  cases.push([
    "encode keeps a null session and port",
    local.sessionId === null && local.port === 8787 && local.authorized === false,
  ]);
  cases.push([
    "parse accepts a local connected frame",
    localParsed?.type === "CONNECTED" &&
      localParsed.sessionId === null &&
      localParsed.port === 8787 &&
      localParsed.edge === undefined,
  ]);

  const missingSeq = parseAgUiMessage({
    type: "CONNECTED",
    sessionId: "sess-eval",
    authorized: true,
  });
  cases.push(["parse rejects a missing seq", missingSeq === null]);

  const missingAuthorized = parseAgUiMessage({
    type: "CONNECTED",
    sessionId: "sess-eval",
    seq: 1,
  });
  cases.push(["parse rejects a missing authorized", missingAuthorized === null]);

  const missingSession = parseAgUiMessage({
    type: "CONNECTED",
    seq: 1,
    authorized: true,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "CONNECTED",
    sessionId: "sess-eval",
    seq: "4",
    authorized: true,
  });
  cases.push(["parse rejects a non-number seq", badSeq === null]);

  const badAuthorized = parseAgUiMessage({
    type: "CONNECTED",
    sessionId: "sess-eval",
    seq: 1,
    authorized: "yes",
  });
  cases.push(["parse rejects a non-boolean authorized", badAuthorized === null]);

  const badEdge = parseAgUiMessage({
    type: "CONNECTED",
    sessionId: "sess-eval",
    seq: 1,
    authorized: true,
    edge: "yes",
  });
  cases.push(["parse rejects a non-boolean edge", badEdge === null]);

  cases.push([
    "relay drops CONNECTED",
    parsePeerRelayMessage(encoded) === null,
  ]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiJoin(): boolean {
  console.log("\n▶ ag-ui-join");
  const cases: Array<[string, boolean]> = [];

  const seed = createDocument(createSeedState());
  const encoded = encodeJoinOk("sess-eval", 4, seed);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is JOIN_OK", encoded.type === "JOIN_OK"]);
  cases.push([
    "encode keeps session seq and snapshot",
    encoded.sessionId === "sess-eval" &&
      encoded.serverSeq === 4 &&
      encoded.snapshot === seed,
  ]);
  cases.push(["parse accepts a valid join ok", parsed?.type === "JOIN_OK"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "JOIN_OK" &&
      parsed.sessionId === "sess-eval" &&
      parsed.serverSeq === 4 &&
      (parsed.snapshot?.state as { meta?: { theme?: string } })?.meta?.theme ===
        seed.state.meta.theme &&
      parsed.snapshot?.ui.rootId === seed.ui.rootId,
  ]);

  const empty = encodeJoinOk("sess-eval", 0);
  const emptyParsed = parseAgUiMessage(empty);
  cases.push([
    "encode keeps a null snapshot",
    empty.sessionId === "sess-eval" &&
      empty.serverSeq === 0 &&
      empty.snapshot === null,
  ]);
  cases.push([
    "parse accepts a join ok without a document",
    emptyParsed?.type === "JOIN_OK" &&
      emptyParsed.sessionId === "sess-eval" &&
      emptyParsed.serverSeq === 0 &&
      emptyParsed.snapshot === null,
  ]);

  const missingSeq = parseAgUiMessage({
    type: "JOIN_OK",
    sessionId: "sess-eval",
    snapshot: seed,
  });
  cases.push(["parse rejects a join ok missing serverSeq", missingSeq === null]);

  const missingSnapshot = parseAgUiMessage({
    type: "JOIN_OK",
    sessionId: "sess-eval",
    serverSeq: 4,
  });
  cases.push(["parse rejects a join ok missing snapshot", missingSnapshot === null]);

  const missingSession = parseAgUiMessage({
    type: "JOIN_OK",
    serverSeq: 4,
    snapshot: seed,
  });
  cases.push(["parse rejects a join ok missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "JOIN_OK",
    sessionId: "sess-eval",
    serverSeq: "4",
    snapshot: seed,
  });
  cases.push(["parse rejects a join ok with a non-number serverSeq", badSeq === null]);

  const snapshotWithoutRoot = parseAgUiMessage({
    type: "JOIN_OK",
    sessionId: "sess-eval",
    serverSeq: 4,
    snapshot: { state: seed.state, ui: { widgets: seed.ui.widgets } },
  });
  cases.push([
    "parse rejects a join ok snapshot without a rootId",
    snapshotWithoutRoot === null,
  ]);

  const rejected = encodeRejected("sess-eval", 2, "unauthorized");
  const rejectedParsed = parseAgUiMessage(rejected);
  cases.push(["encode type is REJECTED", rejected.type === "REJECTED"]);
  cases.push([
    "encode keeps session seq and reason",
    rejected.sessionId === "sess-eval" &&
      rejected.serverSeq === 2 &&
      rejected.reason === "unauthorized",
  ]);
  cases.push([
    "parse accepts a valid rejected frame",
    rejectedParsed?.type === "REJECTED",
  ]);
  cases.push([
    "parsed rejected payload matches encode",
    rejectedParsed?.type === "REJECTED" &&
      rejectedParsed.sessionId === "sess-eval" &&
      rejectedParsed.serverSeq === 2 &&
      rejectedParsed.reason === "unauthorized" &&
      rejectedParsed.snapshot === undefined,
  ]);

  const stale = encodeRejected("sess-eval", 4, "stale", { snapshot: seed });
  const staleParsed = parseAgUiMessage(stale);
  cases.push([
    "parse accepts a stale reject with a snapshot",
    staleParsed?.type === "REJECTED" &&
      staleParsed.reason === "stale" &&
      staleParsed.serverSeq === 4 &&
      staleParsed.snapshot?.ui.rootId === seed.ui.rootId,
  ]);

  const missingReason = parseAgUiMessage({
    type: "REJECTED",
    sessionId: "sess-eval",
    serverSeq: 2,
  });
  cases.push(["parse rejects a rejected frame missing reason", missingReason === null]);

  const missingRejectedSeq = parseAgUiMessage({
    type: "REJECTED",
    sessionId: "sess-eval",
    reason: "stale",
  });
  cases.push([
    "parse rejects a rejected frame missing serverSeq",
    missingRejectedSeq === null,
  ]);

  const missingRejectedSession = parseAgUiMessage({
    type: "REJECTED",
    serverSeq: 2,
    reason: "stale",
  });
  cases.push([
    "parse rejects a rejected frame missing session",
    missingRejectedSession === null,
  ]);

  const badReason = parseAgUiMessage({
    type: "REJECTED",
    sessionId: "sess-eval",
    serverSeq: 2,
    reason: 401,
  });
  cases.push([
    "parse rejects a rejected frame with a non-string reason",
    badReason === null,
  ]);

  const badRejectedSeq = parseAgUiMessage({
    type: "REJECTED",
    sessionId: "sess-eval",
    serverSeq: "2",
    reason: "stale",
  });
  cases.push([
    "parse rejects a rejected frame with a non-number serverSeq",
    badRejectedSeq === null,
  ]);

  cases.push([
    "relay drops JOIN_OK",
    parsePeerRelayMessage(encoded) === null,
  ]);
  cases.push([
    "relay drops REJECTED",
    parsePeerRelayMessage(rejected) === null,
  ]);

  if (parsed?.type === "JOIN_OK" && parsed.snapshot) {
    const room = new SessionRoom("eval-join", "secret-token", true);
    const applied = room.applySnapshot("secret-token", parsed.serverSeq, {
      state: parsed.snapshot.state,
      ui: parsed.snapshot.ui,
    });
    cases.push([
      "room accepts the parsed join snapshot",
      applied.ok === true && room.seq === 4,
    ]);
  } else {
    cases.push(["room accepts the parsed join snapshot", false]);
  }

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiEvent(): boolean {
  console.log("\n▶ ag-ui-event");
  const cases: Array<[string, boolean]> = [];

  const record = {
    sessionId: "sess-eval",
    seq: 7,
    event: {
      type: "click" as const,
      targetId: "dock-calendar",
      at: "2026-09-15T16:00:00.000Z",
    },
    tier: "reflex",
    patches: [],
    latencyMs: 4.5,
    at: "2026-09-15T16:00:00.000Z",
  };
  const encoded = encodeEvent("sess-eval", record);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is EVENT", encoded.type === "EVENT"]);
  cases.push([
    "encode keeps session and event payload",
    encoded.sessionId === "sess-eval" && encoded.event === record,
  ]);
  cases.push(["parse accepts a valid event", parsed?.type === "EVENT"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "EVENT" &&
      parsed.sessionId === "sess-eval" &&
      parsed.event.seq === 7 &&
      parsed.event.tier === "reflex" &&
      parsed.event.event.type === "click" &&
      parsed.event.latencyMs === 4.5,
  ]);

  const missingEvent = parseAgUiMessage({
    type: "EVENT",
    sessionId: "sess-eval",
  });
  cases.push(["parse rejects a missing event", missingEvent === null]);

  const nullEvent = parseAgUiMessage({
    type: "EVENT",
    sessionId: "sess-eval",
    event: null,
  });
  cases.push(["parse rejects a null event", nullEvent === null]);

  const missingSeq = parseAgUiMessage({
    type: "EVENT",
    sessionId: "sess-eval",
    event: {
      event: { type: "click" },
      tier: "reflex",
    },
  });
  cases.push(["parse rejects a missing seq", missingSeq === null]);

  const missingNestedType = parseAgUiMessage({
    type: "EVENT",
    sessionId: "sess-eval",
    event: {
      seq: 1,
      event: { targetId: "dock-calendar" },
      tier: "reflex",
    },
  });
  cases.push(["parse rejects a nested event without a type", missingNestedType === null]);

  const missingTier = parseAgUiMessage({
    type: "EVENT",
    sessionId: "sess-eval",
    event: {
      seq: 1,
      event: { type: "click" },
    },
  });
  cases.push(["parse rejects a missing tier", missingTier === null]);

  const missingSession = parseAgUiMessage({
    type: "EVENT",
    event: record,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "EVENT",
    sessionId: "sess-eval",
    event: {
      seq: "7",
      event: { type: "click" },
      tier: "reflex",
    },
  });
  cases.push(["parse rejects a non-number seq", badSeq === null]);

  if (parsed?.type === "EVENT") {
    const room = new SessionRoom("eval-event", "secret-token", true);
    const applied = room.appendEvent("secret-token", {
      sessionId: parsed.sessionId,
      seq: parsed.event.seq,
      event: parsed.event.event,
      tier: parsed.event.tier,
      patches: parsed.event.patches ?? [],
      latencyMs: parsed.event.latencyMs,
      at: record.at,
    });
    cases.push([
      "room accepts the parsed event",
      applied.ok === true &&
        room.events.length === 1 &&
        room.events[0]?.seq === 7,
    ]);
  } else {
    cases.push(["room accepts the parsed event", false]);
  }

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiStateDelta(): boolean {
  console.log("\n▶ ag-ui-state-delta");
  const cases: Array<[string, boolean]> = [];

  const patch = [{ op: "replace" as const, path: "/meta/theme", value: "dark" }];
  const encoded = encodeStateDelta("sess-eval", 4, patch);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is STATE_DELTA", encoded.type === "STATE_DELTA"]);
  cases.push([
    "encode keeps session seq and patch",
    encoded.sessionId === "sess-eval" &&
      encoded.seq === 4 &&
      encoded.patch.length === 1 &&
      encoded.patch[0]?.op === "replace" &&
      encoded.patch[0]?.path === "/meta/theme" &&
      encoded.patch[0]?.value === "dark",
  ]);
  cases.push(["parse accepts a valid delta", parsed?.type === "STATE_DELTA"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "STATE_DELTA" &&
      parsed.sessionId === "sess-eval" &&
      parsed.seq === 4 &&
      parsed.patch[0]?.op === "replace" &&
      parsed.patch[0]?.path === "/meta/theme" &&
      parsed.patch[0]?.value === "dark",
  ]);

  const missingSeq = parseAgUiMessage({
    type: "STATE_DELTA",
    sessionId: "sess-eval",
    patch,
  });
  cases.push(["parse rejects a missing seq", missingSeq === null]);

  const missingPatch = parseAgUiMessage({
    type: "STATE_DELTA",
    sessionId: "sess-eval",
    seq: 4,
  });
  cases.push(["parse rejects a missing patch", missingPatch === null]);

  const badPatch = parseAgUiMessage({
    type: "STATE_DELTA",
    sessionId: "sess-eval",
    seq: 4,
    patch: "replace theme",
  });
  cases.push(["parse rejects a non-array patch", badPatch === null]);

  const badOp = parseAgUiMessage({
    type: "STATE_DELTA",
    sessionId: "sess-eval",
    seq: 4,
    patch: [{ op: "explode", path: "/meta/theme", value: "dark" }],
  });
  cases.push(["parse rejects an invalid op", badOp === null]);

  const missingPath = parseAgUiMessage({
    type: "STATE_DELTA",
    sessionId: "sess-eval",
    seq: 4,
    patch: [{ op: "replace", value: "dark" }],
  });
  cases.push(["parse rejects a patch op without a path", missingPath === null]);

  const missingSession = parseAgUiMessage({
    type: "STATE_DELTA",
    seq: 4,
    patch,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "STATE_DELTA",
    sessionId: "sess-eval",
    seq: "4",
    patch,
  });
  cases.push(["parse rejects a non-number seq", badSeq === null]);

  const seed = createDocument(createSeedState());
  cases.push(["seed starts on cupertino", seed.state.meta.theme === "cupertino"]);
  if (parsed?.type === "STATE_DELTA") {
    const applied = safeApplyPatches(seed, parsed.patch, []);
    cases.push([
      "parsed delta applies the peer theme patch",
      applied.ok && applied.doc.state.meta.theme === "dark",
    ]);

    const room = new SessionRoom("eval-delta", "secret-token", true);
    const snap = room.applySnapshot("secret-token", 3, {
      state: seed.state,
      ui: seed.ui,
    });
    const next = room.applyDelta("secret-token", parsed.seq);
    cases.push([
      "room accepts the parsed delta",
      snap.ok === true && next.ok === true && room.seq === 4,
    ]);
  } else {
    cases.push(["parsed delta applies the peer theme patch", false]);
    cases.push(["room accepts the parsed delta", false]);
  }

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiUiDelta(): boolean {
  console.log("\n▶ ag-ui-ui-delta");
  const cases: Array<[string, boolean]> = [];

  const patch = [
    {
      op: "replace" as const,
      path: "/widgets/menubar-left/props/text",
      value: "🤖 Peer",
    },
  ];
  const encoded = encodeUiDelta("sess-eval", 4, patch);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is UI_DELTA", encoded.type === "UI_DELTA"]);
  cases.push([
    "encode keeps session seq and patch",
    encoded.sessionId === "sess-eval" &&
      encoded.seq === 4 &&
      encoded.patch.length === 1 &&
      encoded.patch[0]?.op === "replace" &&
      encoded.patch[0]?.path === "/widgets/menubar-left/props/text" &&
      encoded.patch[0]?.value === "🤖 Peer",
  ]);
  cases.push(["parse accepts a valid delta", parsed?.type === "UI_DELTA"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "UI_DELTA" &&
      parsed.sessionId === "sess-eval" &&
      parsed.seq === 4 &&
      parsed.patch[0]?.op === "replace" &&
      parsed.patch[0]?.path === "/widgets/menubar-left/props/text" &&
      parsed.patch[0]?.value === "🤖 Peer",
  ]);

  const missingSeq = parseAgUiMessage({
    type: "UI_DELTA",
    sessionId: "sess-eval",
    patch,
  });
  cases.push(["parse rejects a missing seq", missingSeq === null]);

  const missingPatch = parseAgUiMessage({
    type: "UI_DELTA",
    sessionId: "sess-eval",
    seq: 4,
  });
  cases.push(["parse rejects a missing patch", missingPatch === null]);

  const badPatch = parseAgUiMessage({
    type: "UI_DELTA",
    sessionId: "sess-eval",
    seq: 4,
    patch: "replace menubar",
  });
  cases.push(["parse rejects a non-array patch", badPatch === null]);

  const badOp = parseAgUiMessage({
    type: "UI_DELTA",
    sessionId: "sess-eval",
    seq: 4,
    patch: [
      {
        op: "explode",
        path: "/widgets/menubar-left/props/text",
        value: "🤖 Peer",
      },
    ],
  });
  cases.push(["parse rejects an invalid op", badOp === null]);

  const missingPath = parseAgUiMessage({
    type: "UI_DELTA",
    sessionId: "sess-eval",
    seq: 4,
    patch: [{ op: "replace", value: "🤖 Peer" }],
  });
  cases.push(["parse rejects a patch op without a path", missingPath === null]);

  const missingSession = parseAgUiMessage({
    type: "UI_DELTA",
    seq: 4,
    patch,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "UI_DELTA",
    sessionId: "sess-eval",
    seq: "4",
    patch,
  });
  cases.push(["parse rejects a non-number seq", badSeq === null]);

  const seed = createDocument(createSeedState());
  cases.push([
    "seed menubar starts as Universal",
    seed.ui.widgets["menubar-left"]?.props.text === "🤖 Universal",
  ]);
  if (parsed?.type === "UI_DELTA") {
    const applied = safeApplyPatches(seed, [], parsed.patch);
    cases.push([
      "parsed delta applies the peer ui patch",
      applied.ok &&
        applied.doc.ui.widgets["menubar-left"]?.props.text === "🤖 Peer" &&
        applied.doc.state.widgets["menubar-left"]?.props.text === "🤖 Peer",
    ]);

    const room = new SessionRoom("eval-ui-delta", "secret-token", true);
    const snap = room.applySnapshot("secret-token", 3, {
      state: seed.state,
      ui: seed.ui,
    });
    const next = room.applyDelta("secret-token", parsed.seq);
    cases.push([
      "room accepts the parsed delta",
      snap.ok === true && next.ok === true && room.seq === 4,
    ]);
  } else {
    cases.push(["parsed delta applies the peer ui patch", false]);
    cases.push(["room accepts the parsed delta", false]);
  }

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkAgUiStateSnapshot(): boolean {
  console.log("\n▶ ag-ui-state-snapshot");
  const cases: Array<[string, boolean]> = [];

  const seed = createDocument(createSeedState());
  const encoded = encodeStateSnapshot("sess-eval", 3, seed);
  const parsed = parseAgUiMessage(encoded);

  cases.push(["encode type is STATE_SNAPSHOT", encoded.type === "STATE_SNAPSHOT"]);
  cases.push([
    "encode keeps session seq state and ui",
    encoded.sessionId === "sess-eval" &&
      encoded.seq === 3 &&
      encoded.state === seed.state &&
      encoded.ui === seed.ui,
  ]);
  cases.push([
    "encode uses state+ui not document",
    !("document" in encoded) && encoded.state != null && encoded.ui != null,
  ]);
  cases.push(["parse accepts a valid snapshot", parsed?.type === "STATE_SNAPSHOT"]);
  cases.push([
    "parsed payload matches encode",
    parsed?.type === "STATE_SNAPSHOT" &&
      parsed.sessionId === "sess-eval" &&
      parsed.seq === 3 &&
      (parsed.state as { meta?: { theme?: string } }).meta?.theme ===
        seed.state.meta.theme &&
      parsed.ui.rootId === seed.ui.rootId,
  ]);

  const missingSeq = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    sessionId: "sess-eval",
    state: seed.state,
    ui: seed.ui,
  });
  cases.push(["parse rejects a missing seq", missingSeq === null]);

  const missingState = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    sessionId: "sess-eval",
    seq: 3,
    ui: seed.ui,
  });
  cases.push(["parse rejects a missing state", missingState === null]);

  const missingUi = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    sessionId: "sess-eval",
    seq: 3,
    state: seed.state,
  });
  cases.push(["parse rejects a missing ui", missingUi === null]);

  const nullState = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    sessionId: "sess-eval",
    seq: 3,
    state: null,
    ui: seed.ui,
  });
  cases.push(["parse rejects a null state", nullState === null]);

  const uiWithoutRoot = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    sessionId: "sess-eval",
    seq: 3,
    state: seed.state,
    ui: { widgets: seed.ui.widgets },
  });
  cases.push(["parse rejects ui without a rootId", uiWithoutRoot === null]);

  const missingSession = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    seq: 3,
    state: seed.state,
    ui: seed.ui,
  });
  cases.push(["parse rejects a missing session", missingSession === null]);

  const badSeq = parseAgUiMessage({
    type: "STATE_SNAPSHOT",
    sessionId: "sess-eval",
    seq: "3",
    state: seed.state,
    ui: seed.ui,
  });
  cases.push(["parse rejects a non-number seq", badSeq === null]);

  cases.push(["seed starts on cupertino", seed.state.meta.theme === "cupertino"]);
  if (parsed?.type === "STATE_SNAPSHOT") {
    const state = parsed.state as { meta?: { theme?: string } };
    const ui = parsed.ui as { rootId?: string };
    cases.push([
      "parsed snapshot keeps the seed theme and ui root",
      state?.meta?.theme === "cupertino" && ui?.rootId === seed.ui.rootId,
    ]);

    const room = new SessionRoom("eval-snap", "secret-token", true);
    const applied = room.applySnapshot("secret-token", parsed.seq, {
      state: parsed.state,
      ui: parsed.ui,
    });
    cases.push([
      "room accepts the parsed snapshot",
      applied.ok === true && room.seq === 3,
    ]);
  } else {
    cases.push(["parsed snapshot keeps the seed theme and ui root", false]);
    cases.push(["room accepts the parsed snapshot", false]);
  }

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkPlannerContextPack(): boolean {
  console.log("\n▶ planner-context-pack");
  const cases: Array<[string, boolean]> = [];
  const expectedDock = [
    "dock-calendar",
    "dock-notes",
    "dock-settings",
    "dock-files",
    "dock-terminal",
    "dock-docs",
  ];

  const seed = createSeedState();
  const empty = buildPlannerContext(seed, [
    { type: "click", targetId: "dock-notes" },
  ]);
  cases.push(["seed has no focused window", empty.focus.window === undefined]);
  cases.push(["seed has no focused widget", empty.focus.widget === undefined]);
  cases.push(["seed theme is cupertino", empty.theme === "cupertino"]);
  cases.push(["seed has no open apps", empty.openApps.length === 0]);
  cases.push(["seed has no windows", empty.windows.length === 0]);
  cases.push(["seed tokens used is 0", empty.budget.tokensUsed === 0]);
  cases.push(["seed token limit is 50000", empty.budget.tokenLimit === 50_000]);
  cases.push(["seed prefetch is enabled", empty.budget.prefetchEnabled === true]);
  cases.push([
    "seed lists the dock apps",
    JSON.stringify(empty.dock) === JSON.stringify(expectedDock),
  ]);
  cases.push(["seed keeps a recent event", empty.recentEvents.length === 1]);
  cases.push([
    "seed recent event target",
    empty.recentEvents[0]?.targetId === "dock-notes",
  ]);

  const openEvent = createSemanticEvent({
    type: "instruction",
    value: "open calendar",
  });
  const plan = planMock(seed, openEvent);
  const response = executePlan(plan, seed);
  const opened = safeApplyPatches(
    createDocument(seed),
    response.statePatch,
    response.uiPatch,
  );
  if (!opened.ok) {
    console.log("  ✗ could not open calendar for context pack");
    return false;
  }

  const overflow: RecentEventSummary[] = [
    { type: "click", targetId: "dock-files" },
    { type: "click", targetId: "dock-notes" },
    { type: "instruction", value: "open calendar" },
    { type: "click", targetId: "dock-settings" },
    { type: "instruction", value: "open notes" },
    { type: "instruction", value: "focus the calendar" },
  ];
  const ctx = buildPlannerContext(opened.doc.state, overflow);
  cases.push(["calendar window id", ctx.focus.window?.id === "win-calendar"]);
  cases.push(["calendar window title", ctx.focus.window?.title === "Calendar"]);
  cases.push(["dock widget type", ctx.focus.widget?.type === "button"]);
  cases.push(["dock widget label", ctx.focus.widget?.label === "📅"]);
  cases.push(["dock widget title", ctx.focus.widget?.title === "Calendar"]);
  cases.push(["recent events capped at 5", ctx.recentEvents.length === 5]);
  cases.push([
    "recent events are the last 5",
    ctx.recentEvents[0]?.targetId === "dock-notes" &&
      ctx.recentEvents[4]?.value === "focus the calendar",
  ]);
  cases.push(["calendar keeps cupertino theme", ctx.theme === "cupertino"]);
  cases.push([
    "calendar is the only open app",
    ctx.openApps.length === 1 && ctx.openApps[0] === "calendar",
  ]);
  cases.push([
    "calendar window is listed",
    ctx.windows.length === 1 &&
      ctx.windows[0]?.id === "win-calendar" &&
      ctx.windows[0]?.title === "Calendar" &&
      ctx.windows[0]?.minimized === false &&
      ctx.windows[0]?.maximized === false,
  ]);
  cases.push([
    "calendar keeps the dock apps",
    JSON.stringify(ctx.dock) === JSON.stringify(expectedDock),
  ]);

  const themeEvent = createSemanticEvent({
    type: "instruction",
    value: "switch to dark theme",
  });
  const themePlan = planMock(opened.doc.state, themeEvent);
  const themeResponse = executePlan(themePlan, opened.doc.state);
  const themed = safeApplyPatches(
    opened.doc,
    themeResponse.statePatch,
    themeResponse.uiPatch,
  );
  if (!themed.ok) {
    console.log("  ✗ could not switch theme for context pack");
    return false;
  }
  const dark = buildPlannerContext(themed.doc.state);
  cases.push(["dark theme in context pack", dark.theme === "dark"]);
  cases.push([
    "dark theme still lists calendar",
    dark.openApps.length === 1 && dark.openApps[0] === "calendar",
  ]);
  cases.push([
    "dark theme still lists the dock",
    JSON.stringify(dark.dock) === JSON.stringify(expectedDock),
  ]);
  cases.push([
    "dark theme still lists the calendar window",
    dark.windows.length === 1 &&
      dark.windows[0]?.id === "win-calendar" &&
      dark.windows[0]?.minimized === false &&
      dark.windows[0]?.maximized === false,
  ]);

  const minEvent = createSemanticEvent({
    type: "instruction",
    value: "minimize calendar",
  });
  const minPlan = planMock(themed.doc.state, minEvent);
  const minResponse = executePlan(minPlan, themed.doc.state);
  const minimized = safeApplyPatches(
    themed.doc,
    minResponse.statePatch,
    minResponse.uiPatch,
  );
  if (!minimized.ok) {
    console.log("  ✗ could not minimize calendar for context pack");
    return false;
  }
  const hidden = buildPlannerContext(minimized.doc.state);
  cases.push([
    "minimized calendar window",
    hidden.windows.length === 1 &&
      hidden.windows[0]?.id === "win-calendar" &&
      hidden.windows[0]?.minimized === true &&
      hidden.windows[0]?.maximized === false,
  ]);

  const maxEvent = createSemanticEvent({
    type: "instruction",
    value: "maximize calendar",
  });
  const maxPlan = planMock(minimized.doc.state, maxEvent);
  const maxResponse = executePlan(maxPlan, minimized.doc.state);
  const maximized = safeApplyPatches(
    minimized.doc,
    maxResponse.statePatch,
    maxResponse.uiPatch,
  );
  if (!maximized.ok) {
    console.log("  ✗ could not maximize calendar for context pack");
    return false;
  }
  const full = buildPlannerContext(maximized.doc.state);
  cases.push([
    "maximized calendar window",
    full.windows.length === 1 &&
      full.windows[0]?.id === "win-calendar" &&
      full.windows[0]?.minimized === false &&
      full.windows[0]?.maximized === true,
  ]);
  cases.push([
    "maximized still has the seed budget",
    full.budget.tokensUsed === 0 &&
      full.budget.tokenLimit === 50_000 &&
      full.budget.prefetchEnabled === true,
  ]);

  const budgetEvent = createSemanticEvent({
    type: "instruction",
    value: "set the token limit to 1",
  });
  const budgetPlan = planMock(maximized.doc.state, budgetEvent);
  const budgetResponse = executePlan(budgetPlan, maximized.doc.state);
  const budgeted = safeApplyPatches(
    maximized.doc,
    budgetResponse.statePatch,
    budgetResponse.uiPatch,
  );
  if (!budgeted.ok) {
    console.log("  ✗ could not set token limit for context pack");
    return false;
  }
  const tight = buildPlannerContext(budgeted.doc.state);
  cases.push(["token limit in context pack", tight.budget.tokenLimit === 1]);
  cases.push(["set budget keeps tokens used at 0", tight.budget.tokensUsed === 0]);
  cases.push([
    "set budget keeps prefetch enabled",
    tight.budget.prefetchEnabled === true,
  ]);

  const charged = safeApplyPatches(
    budgeted.doc,
    [
      { op: "replace", path: "/meta/budget/tokensUsed", value: 42 },
      { op: "replace", path: "/meta/budget/prefetchEnabled", value: false },
    ],
    [],
  );
  if (!charged.ok) {
    console.log("  ✗ could not update remaining budget fields for context pack");
    return false;
  }
  const spent = buildPlannerContext(charged.doc.state);
  cases.push(["tokens used in context pack", spent.budget.tokensUsed === 42]);
  cases.push([
    "prefetch disabled in context pack",
    spent.budget.prefetchEnabled === false,
  ]);
  cases.push(["spent budget keeps token limit", spent.budget.tokenLimit === 1]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

async function checkPackedOpenRouterPrompt(): Promise<boolean> {
  console.log("\n▶ openrouter-packed-prompt");
  const captured: OpenRouterChatRequest[] = [];
  const prevKey = process.env.VITE_OPENROUTER_API_KEY;
  process.env.VITE_OPENROUTER_API_KEY = "eval-mock";
  setOpenRouterChat(async (req) => {
    captured.push(req);
    if (req.title.includes("planner")) {
      return {
        ok: true,
        content: JSON.stringify({
          action: "set_theme",
          theme: "dark",
          rationale: "Switch to dark.",
        }),
      };
    }
    return {
      ok: true,
      content: JSON.stringify({
        statePatch: [{ op: "replace", path: "/meta/theme", value: "dark" }],
        uiPatch: [],
        rationale: "Applying dark theme.",
      }),
    };
  });

  try {
    const seed = createSeedState();
    const openEvent = createSemanticEvent({
      type: "instruction",
      value: "open calendar",
    });
    const openedPlan = executePlan(planMock(seed, openEvent), seed);
    const opened = safeApplyPatches(
      createDocument(seed),
      openedPlan.statePatch,
      openedPlan.uiPatch,
    );
    if (!opened.ok) {
      console.log("  ✗ could not open calendar for packed prompt");
      return false;
    }

    const recentEvents: RecentEventSummary[] = [
      { type: "click", targetId: "dock-files" },
      { type: "click", targetId: "dock-calendar" },
      { type: "instruction", value: "open calendar" },
    ];
    const event = createSemanticEvent({
      type: "instruction",
      value: "switch to dark theme",
    });
    const plan = await planLive(opened.doc.state, event, recentEvents);
    const live = await executeLive(plan, opened.doc.state, event, recentEvents);
    if (!live) {
      console.log("  ✗ live executor did not run");
      return false;
    }

    const planner = captured.find((req) => req.title.includes("planner"));
    const executor = captured.find((req) => req.title.includes("executor"));
    const plannerCtx = planner ? parsePackedUser(planner)?.context : undefined;
    const executorCtx = executor ? parsePackedUser(executor)?.context : undefined;

    const cases: Array<[string, boolean]> = [
      ["planner called", planner !== undefined],
      ["executor called", executor !== undefined],
      ["planner focus window", plannerCtx?.focus.window?.id === "win-calendar"],
      ["planner focus widget", plannerCtx?.focus.widget?.id === "dock-calendar"],
      [
        "planner recent events",
        plannerCtx?.recentEvents.some((e) => e.targetId === "dock-calendar") ===
          true,
      ],
      ["planner theme", plannerCtx?.theme === "cupertino"],
      [
        "planner openApps",
        plannerCtx?.openApps.length === 1 && plannerCtx.openApps[0] === "calendar",
      ],
      [
        "planner dock",
        JSON.stringify(plannerCtx?.dock) ===
          JSON.stringify([
            "dock-calendar",
            "dock-notes",
            "dock-settings",
            "dock-files",
            "dock-terminal",
            "dock-docs",
          ]),
      ],
      [
        "planner windows",
        plannerCtx?.windows.length === 1 &&
          plannerCtx.windows[0]?.id === "win-calendar" &&
          plannerCtx.windows[0]?.title === "Calendar" &&
          plannerCtx.windows[0]?.minimized === false &&
          plannerCtx.windows[0]?.maximized === false,
      ],
      [
        "planner budget",
        plannerCtx?.budget.tokensUsed === 0 &&
          plannerCtx.budget.tokenLimit === 50_000 &&
          plannerCtx.budget.prefetchEnabled === true,
      ],
      [
        "executor focus widget",
        executorCtx?.focus.widget?.id === "dock-calendar",
      ],
      [
        "executor recent events",
        executorCtx?.recentEvents.some((e) => e.value === "open calendar") ===
          true,
      ],
      ["executor theme", executorCtx?.theme === "cupertino"],
      [
        "executor openApps",
        executorCtx?.openApps.length === 1 &&
          executorCtx.openApps[0] === "calendar",
      ],
      [
        "executor dock",
        JSON.stringify(executorCtx?.dock) ===
          JSON.stringify([
            "dock-calendar",
            "dock-notes",
            "dock-settings",
            "dock-files",
            "dock-terminal",
            "dock-docs",
          ]),
      ],
      [
        "executor windows",
        executorCtx?.windows.length === 1 &&
          executorCtx.windows[0]?.id === "win-calendar" &&
          executorCtx.windows[0]?.title === "Calendar" &&
          executorCtx.windows[0]?.minimized === false &&
          executorCtx.windows[0]?.maximized === false,
      ],
      [
        "executor budget",
        executorCtx?.budget.tokensUsed === 0 &&
          executorCtx.budget.tokenLimit === 50_000 &&
          executorCtx.budget.prefetchEnabled === true,
      ],
      ["live executor applied theme", live.source === "live"],
    ];

    let passed = 0;
    for (const [name, ok] of cases) {
      console.log(`  ${ok ? "✓" : "✗"} ${name}`);
      if (ok) passed++;
    }
    console.log(`  ${passed}/${cases.length} passed`);
    return passed === cases.length;
  } finally {
    setOpenRouterChat(undefined);
    if (prevKey === undefined) delete process.env.VITE_OPENROUTER_API_KEY;
    else process.env.VITE_OPENROUTER_API_KEY = prevKey;
  }
}

function checkSessionConflictPolicy(): boolean {
  console.log("\n▶ session-conflict-policy");
  const cases: Array<[string, boolean]> = [];

  cases.push([
    "delta accepts next seq",
    decideDelta(1, 0).accept === true && decideDelta(1, 0).reason === "next",
  ]);
  cases.push(["delta rejects stale", decideDelta(1, 1).accept === false]);
  cases.push(["delta rejects gap", decideDelta(3, 1).reason === "gap"]);
  cases.push([
    "snapshot catch-up",
    decideSnapshot(5, 2).accept === true,
  ]);
  cases.push(["snapshot stale", decideSnapshot(1, 4).accept === false]);

  const room = new SessionRoom("eval-room", "secret-token", true);
  const snap = room.applySnapshot("secret-token", 0, {
    state: { ok: true },
    ui: { rootId: "x", widgets: {} },
  });
  cases.push(["room accepts initial snapshot", snap.ok === true]);

  const stale = room.applyDelta("secret-token", 0);
  cases.push(["room rejects stale delta", stale.ok === false]);

  const next = room.applyDelta("secret-token", 1);
  cases.push(["room accepts next delta", next.ok === true && room.seq === 1]);

  const gap = room.applyDelta("secret-token", 4);
  cases.push(["room rejects gap delta", gap.ok === false]);

  const unauth = room.applyDelta("wrong", 2);
  cases.push(["room rejects bad token", unauth.ok === false]);

  const newerSnap = room.applySnapshot("secret-token", 2, {
    state: { ok: true, theme: "dark" },
    ui: { rootId: "x", widgets: {} },
  });
  cases.push(["room snapshot catch-up", newerSnap.ok === true && room.seq === 2]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkObservability(): boolean {
  console.log("\n▶ session-health-observability");
  const cases: Array<[string, boolean]> = [];
  const health = new SessionHealth();
  health.record("reflex", 2);
  health.record("agent-big", 240);
  health.record("compiled", 12);
  const snap = health.snapshot();
  cases.push(["records last sample first", snap.lastMs === 12]);
  cases.push(["tracks three samples", snap.samples.length === 3]);
  cases.push(["counts total events past the sample window", snap.totalEvents === 3]);
  const buckets = histogram(snap.samples);
  cases.push([
    "histogram has a <5ms bucket",
    buckets.some((b) => b.label === "<5ms" && b.count === 1),
  ]);
  cases.push([
    "histogram has a 200ms+ bucket",
    buckets.some((b) => b.label === "200ms+" && b.count === 1),
  ]);
  const budget = explainFailure("budget", "Used 0 of 1 tokens.");
  cases.push(["budget failure is recoverable", budget.recoverable]);
  cases.push([
    "budget recovery label",
    budget.recoveryLabel.includes("Raise"),
  ]);
  const patch = explainFailure("patch", "cannot add /widgets/nope");
  cases.push(["patch failure explains the op", patch.detail.includes("nope")]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkWidgetA11y(): boolean {
  console.log("\n▶ widget-a11y");
  const cases: Array<[string, boolean]> = [];
  const seed = createSeedState();
  const html = renderTree({
    doc: { ui: { rootId: seed.desktop.rootId, widgets: seed.widgets } },
    windows: seed.windows,
  });
  cases.push(["desktop is an application", html.includes('role="application"')]);
  cases.push(["dock is a toolbar", html.includes('aria-label="Applications"')]);
  cases.push(["calendar dock has accessible name", html.includes('aria-label="Calendar"')]);
  cases.push(["dock icons are buttons", html.includes("dock-calendar") && html.includes("<button")]);

  const plan = planMock(
    seed,
    createSemanticEvent({ type: "instruction", value: "open files" }),
  );
  const response = executePlan(plan, seed);
  const opened = safeApplyPatches(
    createDocument(seed),
    response.statePatch,
    response.uiPatch,
  );
  if (!opened.ok) {
    console.log("  ✗ could not open files for a11y");
    return false;
  }
  const filesHtml = renderTree({
    doc: {
      ui: {
        rootId: opened.doc.ui.rootId,
        widgets: opened.doc.state.widgets,
      },
    },
    windows: opened.doc.state.windows,
  });
  cases.push(["window is a labeled dialog", filesHtml.includes('aria-label="Files"')]);
  cases.push(["close control is a button", filesHtml.includes('aria-label="Close Files"')]);
  cases.push(["minimize control is a button", filesHtml.includes('aria-label="Minimize Files"')]);
  cases.push(["maximize control is a button", filesHtml.includes('aria-label="Maximize Files"')]);
  cases.push(["file list is a listbox", filesHtml.includes('role="listbox"')]);
  cases.push(["file rows are options", filesHtml.includes('role="option"')]);

  const minPlan = planMock(
    opened.doc.state,
    createSemanticEvent({ type: "instruction", value: "minimize files" }),
  );
  const minResponse = executePlan(minPlan, opened.doc.state);
  const hidden = safeApplyPatches(
    opened.doc,
    minResponse.statePatch,
    minResponse.uiPatch,
  );
  if (!hidden.ok) {
    console.log("  ✗ could not minimize files for a11y");
    return false;
  }
  const hiddenHtml = renderTree({
    doc: {
      ui: {
        rootId: hidden.doc.ui.rootId,
        widgets: hidden.doc.state.widgets,
      },
    },
    windows: hidden.doc.state.windows,
  });
  cases.push([
    "minimized window is omitted",
    hidden.doc.state.windows["win-files"]?.minimized === true &&
      !hiddenHtml.includes('data-window-id="win-files"') &&
      !hiddenHtml.includes('aria-label="Close Files"') &&
      !hiddenHtml.includes('aria-label="Minimize Files"') &&
      !hiddenHtml.includes('aria-label="Maximize Files"'),
  ]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkVirtualLists(): boolean {
  console.log("\n▶ virtual-lists");
  const cases: Array<[string, boolean]> = [];
  const long = Array.from({ length: VIRTUALIZE_AFTER + 5 }, (_, i) => ({
    id: `item-${i}`,
    label: `Item ${i}`,
  }));
  cases.push(["short lists stay complete", !shouldVirtualize([{ id: "a", label: "A" }])]);
  cases.push(["long lists virtualize", shouldVirtualize(long)]);
  cases.push(["files list is long enough", FILE_ITEMS.length > VIRTUALIZE_AFTER]);
  const windowed = visibleSlice(long, 0);
  cases.push(["visible window is bounded", windowed.items.length === VIRTUAL_WINDOW]);

  const seed = createSeedState();
  const plan = planMock(
    seed,
    createSemanticEvent({ type: "instruction", value: "open files" }),
  );
  const response = executePlan(plan, seed);
  const opened = safeApplyPatches(
    createDocument(seed),
    response.statePatch,
    response.uiPatch,
  );
  if (!opened.ok) {
    console.log("  ✗ could not open files for virtualization");
    return false;
  }
  const filesHtml = renderTree({
    doc: {
      ui: {
        rootId: opened.doc.ui.rootId,
        widgets: opened.doc.state.widgets,
      },
    },
    windows: opened.doc.state.windows,
  });
  const liCount = filesHtml.match(/class="uw-list-item/g)?.length ?? 0;
  cases.push(["virtual attr is present", filesHtml.includes('data-virtual-list="1"')]);
  cases.push(["DOM rows stay in the window", liCount <= VIRTUAL_WINDOW]);
  cases.push(["DOM rows are fewer than files", liCount < FILE_ITEMS.length]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

function checkPatchBudget(): boolean {
  console.log("\n▶ viewport-patch-budget");
  const cases: Array<[string, boolean]> = [];
  cases.push(["budget is 8", VIEWPORT_PATCH_BUDGET === 8]);

  const prev: Record<string, WidgetNode> = {};
  const next: Record<string, WidgetNode> = {};
  for (let i = 0; i < VIEWPORT_PATCH_BUDGET + 1; i++) {
    const id = `n${i}`;
    prev[id] = { id, type: "text", props: { text: "a" } };
    next[id] = { id, type: "text", props: { text: "b" } };
  }
  const over = diffWidgets(prev, {
    doc: { ui: { rootId: "n0", widgets: next } },
    windows: {},
  });
  cases.push(["over budget forces a full render", over.fullRender]);

  const smallPrev: Record<string, WidgetNode> = {
    n0: { id: "n0", type: "text", props: { text: "a" } },
  };
  const smallNext: Record<string, WidgetNode> = {
    n0: { id: "n0", type: "text", props: { text: "b" } },
  };
  const under = diffWidgets(smallPrev, {
    doc: { ui: { rootId: "n0", widgets: smallNext } },
    windows: {},
  });
  cases.push(["under budget stays a patch", !under.fullRender && under.patches.length === 1]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

async function checkEndurance(): Promise<boolean> {
  console.log("\n▶ endurance-200");
  const result = await runEnduranceSession(200);
  const cases: Array<[string, boolean]> = [
    ["ran 200+ events", result.events >= 200],
    ["p95 stays under 50ms", result.p95 <= 50],
    ["recovered from budget miss", result.recovered],
    ["no endurance failures", result.ok],
  ];
  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  if (!result.ok) {
    for (const failure of result.failures) console.log(`      ${failure}`);
  }
  console.log(
    `  ${passed}/${cases.length} passed (p50 ${result.p50.toFixed(1)}ms, p95 ${result.p95.toFixed(1)}ms, last ${result.lastMs.toFixed(1)}ms)`,
  );
  return passed === cases.length;
}

function checkNarrowLayout(): boolean {
  console.log("\n▶ narrow-layout");
  const cases: Array<[string, boolean]> = [];
  cases.push(["stacks at 390", shouldStackWindows(390)]);
  cases.push(["stacks at breakpoint", shouldStackWindows(NARROW_BREAKPOINT)]);
  cases.push(["does not stack at 800", !shouldStackWindows(800)]);
  cases.push([
    "viewport CSS has narrow media query",
    VIEWPORT_CSS.includes(`@container desktop (max-width: ${NARROW_BREAKPOINT}px)`),
  ]);
  cases.push([
    "narrow CSS stacks windows",
    VIEWPORT_CSS.includes("position: relative !important"),
  ]);
  cases.push(["narrow CSS wraps dock", VIEWPORT_CSS.includes("flex-wrap: wrap")]);

  let passed = 0;
  for (const [name, ok] of cases) {
    console.log(`  ${ok ? "✓" : "✗"} ${name}`);
    if (ok) passed++;
  }
  console.log(`  ${passed}/${cases.length} passed`);
  return passed === cases.length;
}

const seqDir = join(__dirname, "sequences");
const sequences = readdirSync(seqDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => join(seqDir, f));

let allOk =
  checkAgUiPrefetchHit() &&
  checkAgUiRunFinished() &&
  checkAgUiConnected() &&
  checkAgUiJoin() &&
  checkAgUiStateSnapshot() &&
  checkAgUiStateDelta() &&
  checkAgUiUiDelta() &&
  checkAgUiEvent() &&
  checkPlannerContextPack() &&
  (await checkPackedOpenRouterPrompt()) &&
  checkSessionConflictPolicy() &&
  checkObservability() &&
  checkWidgetA11y() &&
  checkNarrowLayout() &&
  checkVirtualLists() &&
  checkPatchBudget() &&
  (await checkEndurance());
for (const file of sequences) {
  const ok = await runSequence(file);
  allOk = allOk && ok;
}

process.exit(allOk ? 0 : 1);
