import { createInterface } from "node:readline";
import { Runtime, UserError } from "./runtime";

/**
 * Openhood as an MCP server (Model Context Protocol) over stdio, for coding agents such as
 * Claude Code, Codex or Cursor. Newline-delimited JSON-RPC 2.0: initialize, tools/list,
 * tools/call, ping. Kept dependency-free on purpose; stdout carries only protocol messages.
 */

import { FROM_NPM, VERSION } from "./command";
import { isNewer, latestVersion } from "./update-check";
import { openInBrowser, siteDir, startWatchServer } from "./watch-server";

const INSTRUCTIONS = `Openhood reads cars through a KKL cable or an ELM327 adapter, or a simulator when no car is connected.
Typical flow: list_profiles, list_ports, connect, read_faults, read_live. Use traffic to see the raw conversation.
It is read-only: request only sends read services, and clear_faults needs the person's yes (confirm: true).
Values marked confidence "guess" or "community" are not proven; compare them with the car's own dashboard
before calling them right. Remind the person to test with the car parked.
The first connect opens a live view in the person's browser, and connect returns its link (liveView): give the
link to the person once, in case no window opened, so they can watch the readings, fault codes and traffic. It shows what you read; read_live with seconds
makes the dials move. The person can also run Openhood's test there themselves (Start, Stop, Skip, Reconnect): list_checks
says which checks are done or skipped, and only one check runs at a time.
Openhood's test comes first on cars it isn't proven on: when connect returns test.recommended, say why in plain
words and, with the person's okay, run it before anything else: list_checks, then each check with run_check one at a
time (tell the person what to do and wait until they're ready; for a check with the engine running, until the engine
is running), then test_report with make, model and year. Say the
safety note before any check with the engine running. The test is how readings get verified, so ask the person whether
the car's own gauges agree with the readings not verified yet. Connecting again with the same profile and port keeps
the checks already done. Each test run is saved on this computer only: ask the person what to call the car ("My
Defender", never a VIN or registration) and pass it to connect as car; test_history has the earlier runs to compare with.`;

type Json = Record<string, unknown>;

interface Tool {
  name: string;
  description: string;
  inputSchema: Json;
  run: (rt: Runtime, args: Json) => Promise<unknown> | unknown;
}

const str = (description: string) => ({ type: "string", description });

export const TOOLS: Tool[] = [
  {
    name: "list_profiles",
    description: "Vehicle profiles Openhood knows, with the cars they cover and which adapters they run on.",
    inputSchema: { type: "object", properties: {} },
    run: (rt) => rt.profiles(),
  },
  {
    name: "list_ports",
    description: "Serial ports on this computer: USB adapters and KKL cables, and paired Bluetooth adapters. adapter: true marks the ones that look like one.",
    inputSchema: { type: "object", properties: {} },
    run: (rt) => rt.ports(),
  },
  {
    name: "connect",
    description:
      "Connect to the car with a profile. Give port for real hardware (the adapter is detected), or leave it out for the simulator. Ignition must be on.",
    inputSchema: {
      type: "object",
      properties: {
        profile: str('Profile id from list_profiles, e.g. "generic-obd2".'),
        port: str('Serial port path from list_ports, e.g. /dev/ttyUSB0 or COM3, or "auto" to find the one adapter plugged in. Leave out for the simulator.'),
        adapter: { type: "string", enum: ["auto", "kkl", "elm327"], description: 'Default "auto": detect it.' },
        simulateElmCan: {
          type: "boolean",
          description: "Simulator only: go through a simulated ELM327 on a CAN car (true) or a K-line car (false).",
        },
        car: str('Optional: the name the person gives the car, e.g. "My Defender", so its test runs are saved under it on this computer. Never a VIN or registration.'),
      },
      required: ["profile"],
    },
    run: (rt, a) =>
      rt.connect({
        profile: String(a.profile),
        port: a.port ? String(a.port) : undefined,
        adapter: a.adapter as "auto" | "kkl" | "elm327" | undefined,
        simulateElmCan: typeof a.simulateElmCan === "boolean" ? a.simulateElmCan : undefined,
        car: typeof a.car === "string" ? a.car : undefined,
      }),
  },
  {
    name: "disconnect",
    description: "Close the connection.",
    inputSchema: { type: "object", properties: {} },
    run: (rt) => rt.disconnect(),
  },
  {
    name: "read_faults",
    description: "Stored fault codes with plain-language explanations, urgency and what to check first, plus readiness.",
    inputSchema: { type: "object", properties: { pending: { type: "boolean", description: "Also read pending codes." } } },
    run: (rt, a) => rt.faults({ pending: a.pending === true }),
  },
  {
    name: "freeze_frame",
    description: "The snapshot of sensor values the ECU saved when a fault was set, if it keeps one.",
    inputSchema: { type: "object", properties: { code: str("Fault code or id from read_faults.") }, required: ["code"] },
    run: (rt, a) => rt.freezeFrame(String(a.code)),
  },
  {
    name: "read_live",
    description: "Read every supported value once, or keep reading for some seconds and report min, max and last.",
    inputSchema: { type: "object", properties: { seconds: { type: "number", description: "0 to 30. Default 0: one pass." } } },
    run: (rt, a) => rt.live({ seconds: typeof a.seconds === "number" ? a.seconds : 0 }),
  },
  {
    name: "request",
    description:
      'Send one raw diagnostic request and get the answers, e.g. "01 0C" or "21 09". Only read services are allowed. For finding out what an ECU answers while writing a profile.',
    inputSchema: {
      type: "object",
      properties: {
        hex: str("Request payload in hex: service id then data, no header or checksum."),
        many: { type: "boolean", description: "Collect every answer (several ECUs or frames), not just the first." },
      },
      required: ["hex"],
    },
    run: (rt, a) => rt.request({ hex: String(a.hex), many: a.many === true }),
  },
  {
    name: "traffic",
    description: "The last lines of raw traffic with the car (requests, answers, wake-up), for debugging a profile.",
    inputSchema: { type: "object", properties: { last: { type: "number", description: "How many lines. Default 60." } } },
    run: (rt, a) => rt.trafficLines(typeof a.last === "number" ? a.last : 60),
  },
  {
    name: "list_checks",
    description:
      "The test steps for the connected car (faults, ignition on, idle, rev test, charging, wiggle, warm-up and the car's own), each with what the person does. Read-only. Run them one at a time with run_check.",
    inputSchema: { type: "object", properties: {} },
    run: (rt) => rt.listChecks(),
  },
  {
    name: "run_check",
    description:
      "Run one test step from list_checks, after telling the person what to do and hearing they're ready. Reads for the step's seconds (up to 120), shows it on the live view and returns findings: ok, look or unclear, each with a plain sentence. A check with steps (rev test, pedals) shows one action at a time, moves on when the car's readings show it done and ends after the last (seconds is then the time limit; steps says how many were done). If the car stops answering, the check ends with connectionLost and what to do next.",
    inputSchema: {
      type: "object",
      properties: {
        id: str('Check id from list_checks, e.g. "idle".'),
        seconds: { type: "number", description: "Read for less time than the check says, for a quick look. Default: the check's own." },
      },
      required: ["id"],
    },
    run: (rt, a) => rt.runCheck(String(a.id), { seconds: typeof a.seconds === "number" ? a.seconds : undefined }),
  },
  {
    name: "test_report",
    description:
      "What the checks found, with a link to a ready-made public GitHub test report. Fault codes are left out unless includeFaults is true: ask the person first.",
    inputSchema: {
      type: "object",
      properties: {
        car: str('The car as the person says it, e.g. "Land Rover Defender 1999 2.5 Td5". No VIN or registration.'),
        make: str('Official make, e.g. "Land Rover". With model and year it also returns carReport: a link adding the car to the shared list, as tested.'),
        model: str('Model without engine or trim, e.g. "Defender".'),
        year: { type: "number", description: "Model year." },
        engine: str('e.g. "2.5 Td5".'),
        adapterModel: str('What the adapter is sold as, e.g. "VAG-COM KKL 409.1".'),
        includeFaults: { type: "boolean", description: "Put fault codes in the report. Only if the person agreed." },
      },
    },
    run: (rt, a) =>
      rt.testReport({
        car: typeof a.car === "string" ? a.car : undefined,
        make: typeof a.make === "string" ? a.make : undefined,
        model: typeof a.model === "string" ? a.model : undefined,
        year: typeof a.year === "number" ? a.year : undefined,
        engine: typeof a.engine === "string" ? a.engine : undefined,
        adapterModel: typeof a.adapterModel === "string" ? a.adapterModel : undefined,
        includeFaults: a.includeFaults === true,
      }),
  },
  {
    name: "test_history",
    description:
      "Earlier runs of Openhood's test, saved on this computer only (never sent anywhere): the connected car's, or every car's when not connected. Each has the date, each check's findings and key readings, to compare with today's. The person deletes it with the history --delete command.",
    inputSchema: { type: "object", properties: {} },
    run: (rt) => rt.testHistory(),
  },
  {
    name: "clear_faults",
    description:
      "Clear stored fault codes. Only after the person said yes: clearing erases the codes without fixing anything and can reset readiness checks.",
    inputSchema: { type: "object", properties: { confirm: { type: "boolean", description: "Must be true." } }, required: ["confirm"] },
    run: (rt, a) => rt.clearFaults({ confirm: a.confirm === true }),
  },
  {
    name: "explain_code",
    description: "Explain a fault code in plain words, without a car. Works for standard codes like P0171.",
    inputSchema: { type: "object", properties: { code: str("e.g. P0420") }, required: ["code"] },
    run: (rt, a) => rt.explain(String(a.code)),
  },
];

/** Handle one JSON-RPC message. Returns the reply, or null for notifications. Exported for tests. */
export async function handle(rt: Runtime, msg: Json): Promise<Json | null> {
  const id = msg.id as string | number | undefined;
  const method = String(msg.method ?? "");
  const params = (msg.params ?? {}) as Json;
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  if (id === undefined) return null; // notifications/initialized and friends need no answer

  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "openhood", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool ${String(params.name)}` } };
      try {
        const result = await tool.run(rt, (params.arguments ?? {}) as Json);
        return reply({ content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      } catch (e) {
        // Tool failures are results the agent can read and act on, not protocol errors.
        const text = e instanceof UserError ? e.message : `${e instanceof Error ? e.message : String(e)}\n\nRecent traffic:\n${rt.trafficLines(20).join("\n")}`;
        return reply({ content: [{ type: "text", text }], isError: true });
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

export async function serve(opts: { unsafe?: boolean; watch?: boolean; open?: boolean; updateCheck?: boolean; history?: string }) {
  const rt = new Runtime({ unsafe: opts.unsafe, keepAlive: true, history: opts.history });
  // From npm only (a clone is as new as its checkout). In the background: the agent never waits for it.
  if (FROM_NPM && opts.updateCheck !== false)
    void latestVersion().then((latest) => {
      if (!latest || !isNewer(latest, VERSION)) return;
      rt.update = { running: VERSION, latest };
      console.error(`openhood: ${latest} is out, this is ${VERSION}. Run it with: npx -y openhood@latest mcp`);
    });
  if (opts.unsafe) console.error("openhood: raw requests are NOT limited to read services (--unsafe-allow-any-request).");
  if (opts.watch !== false) {
    // The live view is a nice extra: if it can't start, the agent still gets every tool.
    try {
      const view = await startWatchServer(rt, { dir: siteDir(FROM_NPM) });
      rt.liveView = view.url;
      console.error(`openhood: live view at ${view.url}`);
    } catch (e) {
      console.error(`openhood: no live view (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  // The live view pops up the first time the agent connects to a car, not when the server starts:
  // agents start their MCP servers with every session, car or not. Once per run, and not if a page is open.
  let opened = opts.open === false;
  const send = (m: Json) => process.stdout.write(JSON.stringify(m) + "\n");
  const lines = createInterface({ input: process.stdin });
  // One message at a time, in order: the car can only do one thing at a time anyway.
  let chain = Promise.resolve();
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      chain = chain.then(() => void send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    // A cancelled call or a disconnect can't wait its turn behind a running check: stop it now (#38).
    if (msg.method === "notifications/cancelled" || (msg.method === "tools/call" && (msg.params as Json | undefined)?.name === "disconnect")) rt.stopCheck();
    chain = chain.then(async () => {
      if (!opened && rt.liveView && msg.method === "tools/call" && (msg.params as Json | undefined)?.name === "connect") {
        opened = true;
        if (!rt.watching) openInBrowser(rt.liveView);
      }
      const out = await handle(rt, msg);
      if (out) send(out);
    });
  });
  lines.on("close", () => void chain.then(() => rt.disconnect()).then(() => process.exit(0)));
}
