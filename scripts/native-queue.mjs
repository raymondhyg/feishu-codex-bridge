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

export async function probeNativeQueue(server, threadId) {
  try {
    await page(server, "thread/queue/list", { threadId, limit: 1 });
    await page(server, "thread/turns/list", { threadId, itemsView: "full", limit: 1 });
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

// The newest pre-dispatch turn bounds history scans even across a restart.
// A turn ID alone never authorizes returning its text.
async function history(server, threadId, record, signal) {
  let newest;
  let turn;
  const params = { threadId, itemsView: "full", limit: 8 };
  for await (const data of pages(server, "thread/turns/list", params, signal)) {
    let reachedAnchor = false;
    for (const item of data) {
      if (!item?.id || !Array.isArray(item.items)) fail("native_queue_incompatible");
      newest ??= item.id;
      if (item.id === record.historyAnchor) reachedAnchor = true;
      const users = item.items.filter(i => i.type === "userMessage");
      if (!users.some(i => i.clientId === record.clientUserMessageId)) continue;
      if (users.length !== 1 || (turn && turn.id !== item.id) ||
          (record.turnId && record.turnId !== item.id)) fail("turn_correlation_ambiguous");
      turn = item;
    }
    if (reachedAnchor || !record.dispatchingAt) break;
  }
  return { newest, turn };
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
  async function mark(phase, fields = {}) {
    Object.assign(record, fields, { phase, updatedAt: Date.now() });
    await save(phase);
  }
  const checkTarget = () => verifyFixedControllerTarget(server, { threadId, expectedCwd });
  await checkTarget();
  while (true) {
    if (signal?.aborted) fail("aborted");
    const pending = await pendingSubmission(server, threadId, record, signal);
    const { newest, turn } = await history(server, threadId, record, signal);
    if (pending || turn) missingSince = undefined;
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
          dispatchingAt: record.dispatchingAt || Date.now(), turnTransport: NATIVE_QUEUE,
          startOutcomeUnknown: true });
      }
      if (!record.desktopActivationAttempted && Date.now() - record.dispatchingAt >= wakeAfterMs) {
        await checkTarget();
        await mark("activation_requested", { desktopActivationAttempted: true });
        try {
          await openThread({ threadId, signal });
        } catch {
          if (signal?.aborted) fail("aborted");
          await mark("activation_failed");
        }
      }
    } else if (!record.dispatchingAt && !record.turnId && !record.startOutcomeUnknown) {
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
      await mark("enqueued", { submissionId: queuedSubmission.id });
    } else if (!record.turnId) {
      missingSince ??= Date.now();
      if (Date.now() - missingSince >= reconcileMs) fail("native_queue_delivery_unknown");
    }
    if (missingSince === undefined && Date.now() - started >= timeoutMs) {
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
