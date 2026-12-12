import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { bridgeProcessIdentity } from "./bridge-service.mjs";
import { buildLaunchAgent } from "./launch-agent.mjs";
import { resolveSender } from "./prepare-macos.mjs";
import { queueHealth, readReadyRecord } from "./health-check.mjs";

test("health finds the latest readiness record for the live PID beyond 200 log lines", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bridge-health-"));
  const log = path.join(dir, "bridge.log.jsonl");
  const ready = { event: "listener_ready", bridgePid: 123, bridgeVersion: "0.14.1" };
  try {
    await writeFile(log, [
      JSON.stringify({ ...ready, bridgeVersion: "older" }),
      JSON.stringify(ready),
      ...Array(300).fill('{"event":"listener_diagnostic"}'),
      JSON.stringify({ ...ready, bridgePid: 456 }),
      '{"event":',
    ].join("\r\n"));
    assert.deepEqual(await readReadyRecord(log, 123), ready);
    assert.equal(await readReadyRecord(log, 789), null);
    assert.equal(await readReadyRecord(path.join(dir, "missing"), 123), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("macOS process identity accepts only node running the exact bridge script", async () => {
  const bridgeScript = "/Applications/Bridge/scripts/bridge.mjs";
  const runner = async (_command, args) => {
    assert.deepEqual(args, ["-p", "123", "-o", "command="]);
    return {
      code: 0,
      stdout: `/opt/homebrew/bin/node ${bridgeScript}\n`,
      stderr: "",
    };
  };
  assert.equal(
    await bridgeProcessIdentity(123, { run: runner, bridgeScript }),
    "bridge",
  );
  assert.equal(
    await bridgeProcessIdentity(123, {
      bridgeScript,
      run: async () => ({
        code: 0,
        stdout: "/opt/homebrew/bin/node /Applications/Bridge/scripts/other.mjs\n",
        stderr: "",
      }),
    }),
    "other",
  );
  assert.equal(
    await bridgeProcessIdentity(123, {
      bridgeScript,
      run: async () => ({
        code: 0,
        stdout: `/opt/homebrew/bin/node ${bridgeScript}.bak\n`,
        stderr: "",
      }),
    }),
    "other",
  );
});

test("LaunchAgent uses fixed absolute paths and private log files", () => {
  const plist = buildLaunchAgent({
    nodeExecutable: "/opt/homebrew/bin/node",
    bridgeScript: "/Users/test/Bridge/scripts/bridge.mjs",
    workingDirectory: "/Users/test/Bridge/scripts",
    runtimeDirectory: "/Users/test/.codex/private/lark-im-codex-bridge",
  });
  assert.match(plist, /com\.openai\.lark-codex-bridge/);
  assert.match(plist, /<string>\/usr\/bin\/caffeinate<\/string>\s*<string>-s<\/string>/);
  assert.match(plist, /<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(plist, /<string>\/Users\/test\/Bridge\/scripts\/bridge\.mjs<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /service\.stdout\.log/);
  assert.match(plist, /service\.stderr\.log/);
  assert.match(plist, /\/opt\/homebrew\/bin:\/usr\/local\/bin/);
  assert.doesNotMatch(plist, /USERPROFILE|powershell|wscript/i);
});

test("LaunchAgent XML escapes paths", () => {
  const plist = buildLaunchAgent({
    caffeinateExecutable: "/tmp/caffeinate&tool",
    nodeExecutable: "/tmp/node&tool",
    bridgeScript: "/tmp/<bridge>.mjs",
    workingDirectory: "/tmp/'workspace'",
    runtimeDirectory: '/tmp/"private"',
  });
  assert.match(plist, /node&amp;tool/);
  assert.match(plist, /caffeinate&amp;tool/);
  assert.match(plist, /&lt;bridge&gt;\.mjs/);
  assert.match(plist, /&apos;workspace&apos;/);
  assert.match(plist, /&quot;private&quot;/);
});

test("LaunchAgent installer documents first-install bootout tolerance", async () => {
  const source = await import("node:fs/promises").then(({ readFile }) =>
    readFile(new URL("launch-agent.mjs", import.meta.url), "utf8"),
  );
  assert.match(source, /Boot-out failed: \(3\|5\)/);
  assert.match(source, /Input\\\/output error/);
});

test("bot-only setup requires a known sender and never uses stale OAuth identity", () => {
  const status = { verified: true, identities: { bot: { status: "ready", verified: true },
    user: { status: "expired", openId: "ou_old" } } };
  assert.throws(() => resolveSender(status), /Verify one sender/);
  assert.throws(() => resolveSender(status, "ou_"), /Verify one sender/);
  assert.deepEqual(resolveSender(status, "ou_verified"),
    { allowedSenderId: "ou_verified", userReady: false });
  status.identities.user.status = "ready";
  assert.throws(() => resolveSender(status, "ou_other"), /differs/);
  assert.equal(resolveSender(status).allowedSenderId, "ou_old");
  status.identities.bot.verified = false;
  assert.throws(() => resolveSender(status), /bot identity/);
});

test("health distinguishes local backlog, native queue and unverified navigation", () => {
  const pendingFixedRelays = {
    a: { phase: "received", createdAt: 300 },
    b: { phase: "waiting_for_desktop", createdAt: 100 },
    c: { phase: "activation_requested", submissionId: "q", enqueuedAt: 400 },
    d: { phase: "started", submissionId: "q2", turnId: "t", enqueuedAt: 50 },
  };
  const fixedControllerRelay = { lastActivationResult: "requested_unverified" };
  assert.deepEqual(queueHealth({ pendingFixedRelays, fixedControllerRelay }, 500), {
    bridge_waiting: 2, bridge_wait_ms: 400, native_waiting: 1, native_wait_ms: 100,
    last_activation_result: "requested_unverified", last_bridge_wait_ms: null, last_native_wait_ms: null,
  });
  assert.equal(queueHealth({}).native_wait_ms, null);
});
