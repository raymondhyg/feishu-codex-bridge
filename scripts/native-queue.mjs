import { setTimeout as delay } from "node:timers/promises";
import { openCodexDesktopThreadDeepLink } from "./codex-desktop-ipc.mjs";
import {
  FixedControllerRelayError, normalizeInput, verifyFixedControllerTarget,
} from "./fixed-controller-relay.mjs";

export const NATIVE_QUEUE = "native-queue";

function fail(code) {
  throw new FixedControllerRelayError(code, code);
}

async function page(server, method, params) {
  const result = await server.request(method, params);
  if (!Array.isArray(result?.data) ||
      (result.nextCursor != null && typeof result.nextCursor !== "string")) {
    fail("native_queue_incompatible");
  }
  return result;
}

export async function probeNativeQueue(server, threadId, historyMode) {
  try {
    await page(server, "thread/queue/list", { threadId, limit: 1 });
    const latest = await page(server, "thread/turns/list", { threadId, itemsView: "full", limit: 1 });
    if (historyMode === "paginated" && latest.data[0]?.id) {
      await page(server, "thread/metadata/list", { threadId, turnId: latest.data[0].id, limit: 1 });
    }
  } catch (cause) {
    throw new FixedControllerRelayError("native_queue_unavailable",
      "Cannot read Codex queue or turn history. Check the configured CLI and thread.", { cause });
  }
  return true;
}

async function* pages(server, method, params, signal) {
  let cursor;
  const seen = new Set();
  do {
    if (signal?.aborted) fail("aborted");
    const result = await page(server, method, { ...params, cursor });
    if (method === "thread/metadata/list" && result.unavailableTurnIds?.includes(params.turnId)) {
      fail("turn_correlation_ambiguous");
    }
    yield result.data;
    cursor = result.nextCursor;
    if (cursor && seen.has(cursor)) fail("native_queue_invalid_cursor");
    seen.add(cursor);
  } while (cursor);
}

async function pendingSubmission(server, threadId, record, signal) {
  let found;
  for await (const data of pages(server, "thread/queue/list", { threadId }, signal)) {
    for (const item of data) {
      if (!item?.id || !item.clientUserMessageId) fail("native_queue_incompatible");
      if (item.clientUserMessageId !== record.clientUserMessageId) continue;
      if (found || (record.submissionId && record.submissionId !== item.id)) {
        fail("turn_correlation_ambiguous");
      }
      found = item;
    }
  }
  return found;
}

// An independent reader reports live Desktop turns as interrupted without
// a completion timestamp. A real interruption has a completion timestamp.
function isSettled(turn) {
  return turn.status === "completed" ||
    (["failed", "interrupted"].includes(turn.status) && turn.completedAt != null);
}

// Full turn pages can omit steering metadata. Check the completed turn
// separately so a late desktop instruction cannot change the outgoing reply.
async function verifyTurnMetadata(server, threadId, turnId, signal) {
  const params = { threadId, turnId };
  for await (const entries of pages(server, "thread/metadata/list", params, signal)) {
    if (entries.some(e => e.turnId !== turnId ||
        ["steer", "steerInlineImage"].includes(e.record?.type))) {
      fail("turn_correlation_ambiguous");
    }
  }
}

function assertIndependentInput(item, record, atOrBeforeAnchor) {
  const users = item.items.filter(i => i.type === "userMessage");
  if (!users.some(i => i.clientId === record.clientUserMessageId)) return false;
  // Even when a reconstructed turn exposes only one userMessage, earlier
  // tool work or an existing turn ID cannot belong to this submission.
  const steered = item.metadata?.data?.some(entry =>
    ["steer", "steerInlineImage"].includes(entry.record?.type));
  if (atOrBeforeAnchor || item.items[0] !== users[0] || users.length !== 1 ||
      steered || (record.turnId && record.turnId !== item.id)) {
    fail("turn_correlation_ambiguous");
  }
  return true;
}

// The newest pre-dispatch turn bounds history scans even across a restart.
// A turn ID alone never authorizes returning its text.
async function history(server, threadId, record, signal) {
  let newest;
  let busy = false;
  let turn;
  const params = { threadId, itemsView: "full", limit: 8 };
  for await (const data of pages(server, "thread/turns/list", params, signal)) {
    let reachedAnchor = false;
    for (const item of data) {
      if (!item?.id || !Array.isArray(item.items)) fail("native_queue_incompatible");
      if (!newest) {
        newest = item.id;
        busy = !isSettled(item);
      }
      if (item.id === record.historyAnchor) reachedAnchor = true;
      if (!assertIndependentInput(item, record, reachedAnchor)) continue;
      if (turn && turn.id !== item.id) fail("turn_correlation_ambiguous");
      turn = item;
    }
    if (reachedAnchor || !record.dispatchingAt) break;
  }
  return { newest, busy, turn };
}

export async function runNativeQueueRelay(server, options) {
  const { threadId, expectedCwd, record, signal, save,
    openThread = openCodexDesktopThreadDeepLink, wakeAfterMs = 12000,
    pollMs = 1500, timeoutMs = 1800000, reconcileMs = 60000 } = options;
  const { clientUserMessageId } = record;
  if (!clientUserMessageId || (record.threadId && record.threadId !== threadId)) {
    fail("native_queue_binding_changed");
  }
  const started = Date.now();
  let missingSince;
  let idleCandidate;
  async function mark(phase, fields = {}) {
    Object.assign(record, fields, { phase, updatedAt: Date.now() });
    await save(phase);
  }
  const checkTarget = () => verifyFixedControllerTarget(server, { threadId, expectedCwd });
  const target = await checkTarget();
  while (true) {
    if (signal?.aborted) fail("aborted");
    const pending = await pendingSubmission(server, threadId, record, signal);
    const { newest, busy, turn } = await history(server, threadId, record, signal);
    if (pending || turn) missingSince = undefined;
    const canDispatch = !record.dispatchingAt && !record.submissionId &&
      !record.turnId && !record.startOutcomeUnknown;
    if (turn) {
      // The owner can consume between the two reads. Confirm any overlap.
      if (pending && await pendingSubmission(server, threadId, record, signal)) {
        fail("turn_correlation_ambiguous");
      }
      if (!record.turnId) {
        await mark("started", { turnId: turn.id, receiptVerified: true,
          startOutcomeUnknown: false, turnTransport: NATIVE_QUEUE, threadId });
      }
      if (turn.status === "completed") {
        if (target.historyMode === "paginated") {
          await verifyTurnMetadata(server, threadId, turn.id, signal);
        }
        const final = turn.items.findLast(i => i.type === "agentMessage" && i.phase === "final_answer");
        return { status: turn.status, finalText: final?.text || "" };
      }
      // A detached reader may report an unfinished desktop turn as interrupted.
      if (["failed", "interrupted"].includes(turn.status) && turn.completedAt != null) {
        return { status: turn.status, finalText: "" };
      }
    } else if (pending) {
      if (record.turnId) fail("turn_correlation_ambiguous");
      if (!record.submissionId) {
        await mark("enqueued", { submissionId: pending.id, threadId,
          dispatchingAt: record.dispatchingAt || Date.now(), enqueuedAt: Date.now(), turnTransport: NATIVE_QUEUE,
          startOutcomeUnknown: true });
      }
      if (!busy && !record.desktopActivationAttempted && Date.now() - record.dispatchingAt >= wakeAfterMs) {
        await checkTarget();
        await mark("activation_requested", { desktopActivationAttempted: true });
        try {
          await openThread({ threadId, signal });
        } catch {
          if (signal?.aborted) fail("aborted");
          await mark("activation_failed", { activationFailed: true });
        }
      }
    } else if (canDispatch && (busy || idleCandidate !== (newest ?? null))) {
      // Two consistent reads avoid treating a changing history page as idle.
      idleCandidate = busy ? undefined : (newest ?? null);
      if (busy && record.phase !== "waiting_for_desktop") {
        await mark("waiting_for_desktop", { turnTransport: NATIVE_QUEUE, threadId });
      }
    } else if (canDispatch) {
      if (Date.now() - started >= timeoutMs) fail("desktop_busy_before_dispatch");
      await checkTarget();
      const input = normalizeInput(record.input);
      // queue/add does not deduplicate client IDs. Persist before the only write.
      await mark("dispatching", { threadId, historyAnchor: newest ?? null,
        turnTransport: NATIVE_QUEUE, dispatchingAt: Date.now(),
        startOutcomeUnknown: true, desktopLiveVisible: null });
      if (signal?.aborted) fail("aborted");
      const { queuedSubmission } = await server.request("thread/queue/add",
        { threadId, input, clientUserMessageId });
      if (!queuedSubmission?.id || queuedSubmission.clientUserMessageId !== clientUserMessageId) {
        fail("native_queue_receipt_unknown");
      }
      await mark("enqueued", { submissionId: queuedSubmission.id, enqueuedAt: Date.now() });
    } else if (!record.turnId) {
      missingSince ??= Date.now();
      if (Date.now() - missingSince >= reconcileMs) fail("native_queue_delivery_unknown");
    }
    if (missingSince === undefined && Date.now() - started >= timeoutMs) {
      if (!record.dispatchingAt && canDispatch && !turn && !pending) {
        fail("desktop_busy_before_dispatch");
      }
      fail("native_queue_wait_timeout");
    }
    try {
      await delay(pollMs, undefined, { signal });
    } catch (error) {
      if (signal?.aborted) fail("aborted");
      throw error;
    }
  }
}
