import { test } from "node:test";
import assert from "node:assert/strict";
import { probeNativeQueue, runNativeQueueRelay } from "./native-queue.mjs";

const threadId = "target";
const expectedCwd = process.cwd();
const clientUserMessageId = "om_queue_test";
const submission = { id: "q1", clientUserMessageId };
const user = { type: "userMessage", clientId: clientUserMessageId };
const final = { type: "agentMessage", phase: "final_answer", text: "answer" };
const turn = { id: "turn", items: [user, final], status: "completed" };

function fixture() {
  const calls = [], saved = [];
  const data = { queued: [], turns: [], thread: { id: threadId, cwd: expectedCwd } };
  const server = {
    async request(method, params) {
      calls.push(method);
      assert.equal(params.threadId, threadId);
      if (method === "thread/read") return { thread: data.thread };
      if (method === "thread/metadata/list") return { data: [] };
      if (method === "thread/queue/list") return { data: data.queued };
      if (method === "thread/turns/list") {
        assert.equal(params.itemsView, "full");
        return { data: data.turns };
      }
      if (method === "thread/queue/add") {
        assert.equal(saved.at(-1).phase, "dispatching");
        assert.equal(saved.at(-1).threadId, threadId);
        assert.equal(params.clientUserMessageId, clientUserMessageId);
        assert.deepEqual(params.input, [{ type: "text", text: "hello", text_elements: [] }]);
        data.queued = [submission];
        return { queuedSubmission: submission };
      }
      assert.fail(method);
    },
  };
  const opts = {
    threadId, expectedCwd, pollMs: 1, wakeAfterMs: 0, timeoutMs: 500,
    record: { input: "hello", clientUserMessageId },
    save: async () => saved.push(structuredClone(opts.record)),
    openThread: async ({ threadId: id }) => {
      assert.equal(id, threadId);
      data.queued = [];
      data.turns = [turn];
    },
  };
  return { server, data, opts, saved, calls, run: () => runNativeQueueRelay(server, opts) };
}

test("startup probe uses read methods only and rejects missing capabilities", async () => {
  const { server, calls } = fixture();
  assert.equal(await probeNativeQueue(server, threadId), true);
  assert.deepEqual(calls, ["thread/queue/list", "thread/turns/list"]);
  await assert.rejects(probeNativeQueue({ request: async () => ({}) }, threadId),
    { code: "native_queue_unavailable" });
});

test("dispatch is durable before add and activation alone cannot prove receipt", async () => {
  const { run, saved, calls } = fixture();
  assert.equal((await run()).finalText, "answer");
  assert.deepEqual(saved.map(r => r.phase), ["dispatching", "enqueued", "activation_requested", "started"]);
  assert.equal(saved[2].desktopLiveVisible, null);
  assert.equal(saved[3].receiptVerified, true);
  assert.equal(calls.filter(m => m === "thread/queue/add").length, 1);
});

test("wrong workspace or changed binding cannot enqueue", async () => {
  const { run, data, opts, calls } = fixture();
  data.thread.cwd += "/other";
  await assert.rejects(run(), { code: "target_cwd_mismatch" });
  opts.record.threadId = "other";
  await assert.rejects(run(), { code: "native_queue_binding_changed" });
  assert(!calls.includes("thread/queue/add"));
});

test("legacy reads use full items without calling unsupported metadata RPC", async () => {
  const { data, run, calls } = fixture();
  data.thread.historyMode = "legacy";
  data.turns = [turn];
  assert.equal((await run()).finalText, "answer");
  assert(!calls.includes("thread/metadata/list"));
});

test("explicitly unavailable paginated metadata cannot certify an answer", async () => {
  const { data, run, server } = fixture();
  data.thread.historyMode = "paginated";
  data.turns = [turn];
  const request = server.request;
  server.request = async (m, p) => m !== "thread/metadata/list" ? request(m, p) :
    { data: [], unavailableTurnIds: [turn.id] };
  await assert.rejects(run(), { code: "turn_correlation_ambiguous" });
});

test("lost add response recovers pending submission across restart without re-enqueue", async () => {
  const { run, server, opts, calls, saved } = fixture();
  const request = server.request;
  server.request = async (...args) => {
    const response = await request(...args);
    if (args[0] === "thread/queue/add") throw Error("lost ack");
    return response;
  };
  await assert.rejects(run(), /lost ack/);
  opts.record = saved.at(-1);
  assert.equal((await run()).finalText, "answer");
  assert.equal(calls.filter(m => m === "thread/queue/add").length, 1);
});

test("missing receipt stays unknown and is never re-sent", async () => {
  const { run, opts, calls } = fixture();
  opts.record.dispatchingAt = Date.now();
  opts.reconcileMs = 0;
  await assert.rejects(run(), { code: "native_queue_delivery_unknown" });
  assert(!calls.includes("thread/queue/add"));
});

test("history pages correlate a recovered turn beyond newer conversations", async () => {
  const { run, server, opts, calls } = fixture();
  opts.record.dispatchingAt = Date.now();
  opts.record.historyAnchor = "old";
  const request = server.request;
  server.request = async (m, p) => m !== "thread/turns/list" ? request(m, p) :
    p.cursor ? { data: [turn, { id: "old", items: [] }] } :
      { data: [{ id: "new", items: [final] }], nextCursor: "page2" };
  assert.equal((await run()).finalText, "answer");
  assert(!calls.includes("thread/queue/add"));
});

test("queue pagination checks later pages before attempting any write", async () => {
  const { run, server, data, calls } = fixture();
  const request = server.request;
  data.queued = [submission];
  server.request = async (m, p) => m === "thread/queue/list" && !p.cursor ?
    { data: [], nextCursor: "page2" } : request(m, p);
  assert.equal((await run()).finalText, "answer");
  assert(!calls.includes("thread/queue/add"));
});

test("duplicate, merged and conflicting turns never disclose a reply", async () => {
  for (const turns of [[turn, { ...turn, id: "another" }],
    [{ ...turn, items: [user, { ...user, clientId: "manual" }, final] }], [turn]]) {
    const { data, run, calls } = fixture();
    data.turns = turns;
    if (turns[0] === turn && turns.length === 1) data.queued = [submission];
    await assert.rejects(run(), { code: "turn_correlation_ambiguous" });
    assert(!calls.includes("thread/queue/add"));
  }
});

test("commentary and failed turns cannot become answers", async () => {
  for (const t of [{ ...turn, items: [user, { ...final, phase: "commentary" }] },
    { ...turn, status: "failed", completedAt: 10 }]) {
    const { run, data } = fixture();
    data.turns = [t];
    assert.equal((await run()).finalText, "");
  }
});

test("activation failures and shutdown preserve the one-write limit", async () => {
  const { run, opts, calls } = fixture();
  let launches = 0;
  opts.openThread = async () => { launches++; throw Error("not running"); };
  opts.record.dispatchingAt = Date.now() - 100;
  opts.record.submissionId = submission.id;
  const controller = new AbortController();
  opts.signal = controller.signal;
  const f = fixture();
  f.data.queued = [submission];
  opts.save = async phase => { if (phase === "activation_failed") controller.abort(); };
  await assert.rejects(runNativeQueueRelay(f.server, opts), { code: "aborted" });
  await assert.rejects(run(), { code: "aborted" });
  assert.equal(launches, 1);
  assert(!calls.concat(f.calls).includes("thread/queue/add"));
});

test("unfinished Desktop work stays local through changes in detached status", async () => {
  const { run, server, saved, calls, opts } = fixture();
  const request = server.request;
  let reads = 0;
  server.request = async (m, p) => {
    if (m === "thread/turns/list" && reads < 5) {
      const status = ["inProgress", "interrupted", "completed", "completed", "completed"][reads++];
      return { data: [{ id: reads > 3 ? "later" : "local", status, completedAt: null, items: [] }] };
    }
    if (m === "thread/queue/add") assert.equal(reads, 5);
    return request(m, p);
  };
  assert.equal((await run()).finalText, "answer");
  assert.equal(saved[0].phase, "waiting_for_desktop");
  assert.equal(opts.record.historyAnchor, "later");
  assert.equal(calls.filter(m => m === "thread/queue/add").length, 1);
});

test("busy timeout and shutdown never enqueue or launch", async () => {
  for (const abort of [true, false]) {
    const { run, data, opts, calls } = fixture();
    data.turns = [{ id: "local", status: "interrupted", completedAt: null, items: [] }];
    const controller = new AbortController();
    opts.signal = controller.signal;
    opts.timeoutMs = abort ? 500 : 0;
    opts.save = async () => { if (abort) controller.abort(); };
    await assert.rejects(run(), { code: abort ? "aborted" : "desktop_busy_before_dispatch" });
    assert(!calls.includes("thread/queue/add"));
    assert(!opts.record.desktopActivationAttempted);
  }
});

test("a confirmed interruption releases the queue", async () => {
  const { run, data, opts } = fixture();
  data.turns = [{ id: "local", status: "interrupted", completedAt: 23, items: [] }];
  assert.equal((await run()).finalText, "answer");
  assert.equal(opts.record.historyAnchor, "local");
});

test("never attribute an earlier tool, previous turn or steered input to Feishu", async () => {
  for (const invalid of [
    { ...turn, id: "anchor" },
    { ...turn, items: [{ type: "commandExecution" }, user, final] },
    { ...turn, items: [final, user] },
    { ...turn, metadata: { data: [{ record: { type: "steer" } }] } },
  ]) {
    const { run, data, opts, calls } = fixture();
    opts.record.historyAnchor = "anchor";
    opts.record.dispatchingAt = Date.now();
    data.turns = [invalid];
    await assert.rejects(run(), { code: "turn_correlation_ambiguous" });
    assert(!calls.includes("thread/queue/add"));
  }
});

test("no activation while a local turn starts after enqueue", async () => {
  const { run, data, opts, saved } = fixture();
  data.queued = [submission];
  data.turns = [{ id: "local", status: "inProgress", items: [] }];
  opts.timeoutMs = 0;
  await assert.rejects(run(), { code: "native_queue_wait_timeout" });
  assert.deepEqual(saved.map(s => s.phase), ["enqueued"]);
});

test("a later metadata page can disclose a steer omitted by full history", async () => {
  const { server, data, run, calls } = fixture();
  data.turns = [turn];
  data.thread.historyMode = "paginated";
  const request = server.request;
  server.request = async (m, p) => m !== "thread/metadata/list" ? request(m, p) :
    p.cursor ? { data: [{ turnId: turn.id, record: { type: "steer" } }] } :
      { data: [], nextCursor: "more" };
  await assert.rejects(run(), { code: "turn_correlation_ambiguous" });
  assert(!calls.includes("thread/queue/add"));
});
