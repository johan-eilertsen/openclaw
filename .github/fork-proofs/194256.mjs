import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

const root = process.env.HOME;
const version = "2026.12.27";
assert.equal(process.platform, "linux");
assert.ok(root.startsWith("/home/runner/") && root.endsWith("/home"));
if (process.argv[2] !== "--offline") {
  const archive = await fetch(
    "https://registry.npmjs.org/@openclaw/gateway-protocol/-/gateway-protocol-" + version + ".tgz",
  );
  assert.equal(archive.status, 200);
  const bytes = Buffer.from(await archive.arrayBuffer());
  assert.equal(
    createHash("sha512").update(bytes).digest("base64"),
    "15kdy254HuWmKDERip9dDv4caBBJv7z/wPWdKTXdV820u1Tm1JyDhn+85oy/0Pj2ZZ/2EZMr6BfXouO3C4OuHA==",
  );
  execFileSync("tar", ["-xz", "-C", root], { input: bytes });
  fs.symlinkSync(
    path.resolve("packages/gateway-protocol/node_modules"),
    root + "/package/node_modules",
  );
  execFileSync(
    "sudo",
    [
      "-n",
      "unshare",
      "--net",
      "--",
      "/bin/bash",
      "-ceu",
      'ip link set lo up; exec setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs /usr/bin/env -i HOME="$3" PATH="$4" CI=true "$5" "$6" --offline',
      "loopback",
      String(process.getuid()),
      String(process.getgid()),
      root,
      process.env.PATH,
      process.execPath,
      process.argv[1],
    ],
    { stdio: "inherit" },
  );
  process.exit(0);
}
assert.notEqual(process.getuid(), 0);
assert.deepEqual(
  fs
    .readdirSync("/sys/class/net")
    .filter(
      (n) =>
        n !== "lo" &&
        fs.existsSync("/proc/net/dev") &&
        fs.readFileSync("/proc/net/dev", "utf8").includes(n + ":"),
    ),
  [],
);
const { HelloOkSchema } = await import(root + "/package/dist/schema.mjs");
const { Value } = await import(
  createRequire(root + "/package/dist/schema.mjs").resolve("typebox/value")
);
const queueSchema = HelloOkSchema.properties.snapshot.properties.health.properties.deliveryQueues;
assert.ok(queueSchema.properties.failed);
const state = fs.mkdtempSync(root + "/health-");
const config = state + "/openclaw.json";
const token = randomUUID();
const port = 36143;
const dbFile = state + "/state/openclaw.sqlite";
const env = {
  HOME: root,
  PATH: process.env.PATH,
  OPENCLAW_HOME: root,
  OPENCLAW_CONFIG_PATH: config,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_GATEWAY_TOKEN: token,
  OPENCLAW_NO_RESPAWN: "1",
  OPENCLAW_DISABLE_RESPAWN: "1",
  OPENCLAW_DISABLE_BONJOUR: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_UPDATE_CHECK: "1",
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  OPENCLAW_SKIP_GMAIL_WATCHER: "1",
  OPENCLAW_SKIP_STARTUP_MODEL_PREWARM: "1",
  OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS: "1",
  NO_COLOR: "1",
  CI: "1",
};
fs.writeFileSync(
  config,
  JSON.stringify({
    gateway: {
      mode: "local",
      bind: "loopback",
      port,
      auth: { mode: "token", token },
      controlUi: { enabled: false },
    },
    agents: { defaults: { workspace: state + "/workspace", skipBootstrap: true } },
    plugins: { enabled: false },
  }),
  { mode: 0o600 },
);
function fixture(enable) {
  assert.equal(fs.realpathSync(dbFile), dbFile);
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("BEGIN IMMEDIATE");
    if (enable) {
      const timestamp = Date.now();
      db.prepare(`INSERT INTO delivery_queue_entries
        (queue_name,id,status,entry_json,enqueued_at,updated_at,failed_at)
        VALUES ('proof','out','failed','{}',?,?,9223372036854775807)`).run(timestamp, timestamp);
      const add = db.prepare(`INSERT INTO channel_ingress_events
        (queue_name,event_id,channel_id,account_id,status,payload_json,received_at,updated_at,failed_at)
        VALUES ('["test","fixture"]',?,'test','fixture','failed','{}',?,?,?)`);
      for (const id of ["one", "two"]) add.run(id, timestamp, timestamp, timestamp);
      assert.throws(
        () =>
          db
            .prepare("SELECT min(failed_at) FROM delivery_queue_entries WHERE queue_name='proof'")
            .get(),
        { code: "ERR_OUT_OF_RANGE" },
      );
    } else {
      assert.equal(
        db.prepare("DELETE FROM delivery_queue_entries WHERE queue_name='proof' AND id='out'").run()
          .changes,
        1,
      );
      assert.equal(
        db
          .prepare(
            "DELETE FROM channel_ingress_events WHERE queue_name=? AND event_id IN ('one','two')",
          )
          .run('["test","fixture"]').changes,
        2,
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
function cli(...args) {
  const child = spawnSync(process.execPath, ["dist/index.js", ...args, "--timeout", "60000"], {
    env,
    encoding: "utf8",
    timeout: 90000,
    killSignal: "SIGKILL",
  });
  if (child.status !== 0) {
    const diagnostic = child.stderr?.match(
      /timed out|auth(?:orization)? failed|unknown option|not connected|unavailable|invalid config|connection refused|refused|gateway closed|pairing required|unauthorized|protocol mismatch/i,
    )?.[0];
    console.log(
      "CLI problem",
      args.slice(0, 2),
      child.status,
      child.signal,
      child.error?.code,
      diagnostic,
    );
    throw Error("CLI did not complete");
  }
  return child.stdout.trim();
}
async function readHandshake() {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Handshake timed out")), 20000);
      timer.unref();
      socket.onerror = () => reject(Error("Handshake transport failed"));
      socket.onmessage = ({ data }) => {
        const frame = JSON.parse(data);
        if (frame.event === "connect.challenge")
          socket.send(
            JSON.stringify({
              type: "req",
              id: "proof",
              method: "connect",
              params: {
                minProtocol: 4,
                maxProtocol: 4,
                client: { id: "cli", version, platform: "linux", mode: "cli" },
                role: "operator",
                scopes: ["operator.read"],
                auth: { token },
              },
            }),
          );
        if (frame.type === "res" && frame.id === "proof") {
          clearTimeout(timer);
          if (!frame.ok) reject(Error("Handshake refused"));
          else resolve(frame.payload);
        }
      };
    });
  } finally {
    socket.close();
  }
}
const protocol = [];
async function check(phase) {
  const failure = phase === "unavailable";
  const gateway = spawn(
    process.execPath,
    ["dist/index.js", "gateway", "--port", String(port), "--bind", "loopback"],
    { env, stdio: "ignore", detached: true },
  );
  const closed = new Promise((resolve) => gateway.once("close", resolve));
  try {
    let ready = false;
    for (let i = 0; i < 360; i++) {
      assert.equal(gateway.exitCode, null);
      if (
        await fetch("http://127.0.0.1:" + port + "/health")
          .then((r) => r.ok)
          .catch(() => false)
      ) {
        ready = true;
        break;
      }
      await wait(250);
    }
    assert.ok(ready);
    console.log(phase, "Gateway ready");
    const probe = JSON.parse(
      cli("gateway", "call", "health", "--params", '{"probe":true}', "--json"),
    );
    let summary;
    for (let attempt = 0; attempt < 6; attempt++) {
      summary = JSON.parse(cli("gateway", "health", "--json"));
      if (summary.ts > 0 && (!failure || summary.deliveryQueues)) break;
      await wait(2000);
    }
    assert.ok(summary.ts > 0);
    const text = cli("gateway", "health");
    const row = summary.deliveryQueues;
    const status = text.match(/^(OK|WARN)\b/m)?.[1];
    const line = text.split("\n").find((l) => l.startsWith("Delivery queue:"));
    console.log(phase, {
      status,
      unavailable: row?.unavailable,
      ingress: row?.ingressFailed?.[0]?.count,
      failed: row?.failed?.length,
      queueAbsent: !row,
    });
    assert.deepEqual(row, probe.deliveryQueues);
    assert.equal(summary.ok, true);
    assert.equal(status, failure ? "WARN" : "OK");
    console.log(phase, "openclaw gateway health", status);
    if (failure) {
      assert.deepEqual(row.unavailable, ["outbound"]);
      assert.equal(row.failed.length, 0);
      assert.equal(row.ingressFailed.length, 1);
      assert.equal(row.ingressFailed[0].count, 2);
      assert.match(
        line,
        /health unavailable — outbound delivery checks; retry with openclaw health --verbose/,
      );
      assert.match(line, /inbound test\/fixture: 2/);
      assert.ok(!/9223372036854775807|ERR_OUT_OF_RANGE/.test(text + JSON.stringify(summary)));
      if (
        /^Delivery queue: warning \(health unavailable — outbound delivery checks; retry with openclaw health --verbose; dead-lettered entries — inbound test\/fixture: 2; oldest [\d. a-z]+ ago\)$/.test(
          line,
        )
      )
        console.log(line);
    } else {
      assert.equal(row, undefined);
      assert.equal(line, undefined);
    }
    console.log(phase, "Gateway CLI verified");
    const wire = await readHandshake().catch((error) => {
      console.log(phase, error.message);
      return null;
    });
    const hello = wire?.type === "hello-ok";
    const same = hello && isDeepStrictEqual(wire.snapshot.health.deliveryQueues, row);
    const full = hello && Value.Check(HelloOkSchema, wire);
    const queue = row === undefined || Value.Check(queueSchema, row);
    const siblingOnly =
      !failure ||
      Value.Check(queueSchema, { failed: row.failed, ingressFailed: row.ingressFailed });
    console.log(phase, "stable", version, { hello, same, full, queue, siblingOnly });
    protocol.push(same && full && queue && siblingOnly);
    const verbose = cli("health", "--verbose");
    if (failure) {
      assert.ok(verbose.includes("health unavailable — outbound delivery checks"));
      assert.ok(verbose.includes("inbound test/fixture: 2"));
    } else assert.ok(!verbose.includes("Delivery queue: warning"));
    console.log(phase, "health --verbose verified");
  } finally {
    try {
      process.kill(-gateway.pid, "SIGTERM");
    } catch {}
    await Promise.race([closed, wait(18000, undefined, { ref: false })]);
    try {
      process.kill(-gateway.pid, "SIGKILL");
    } catch {}
    await closed;
  }
}
await check("healthy");
fixture(true);
try {
  await check("unavailable");
} finally {
  fixture(false);
  await check("recovered");
}
assert.deepEqual(protocol, [true, true, true], "Stable Gateway protocol compatibility failed");
