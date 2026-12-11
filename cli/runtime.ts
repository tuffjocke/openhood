import { adapterPorts, pickAdapterPort } from "./ports";
import {
  advanceSteps,
  askOf,
  basicChecks,
  ENGINE_SAFETY,
  stepCount,
  stepCue,
  stepsDone,
  unverifiedCheck,
  type CarCheck,
  type CheckContext,
  type Finding,
  type StepProgress,
} from "../core/checks";
import { carName, runsFor, saveCheck, worstOf, type SavedReading, type TestRun } from "../core/test-history";
import { loadRuns, saveRuns } from "./test-history";
import { hex, NegativeResponse } from "../core/kwp2000/frame";
import { ElmLink, elmModeFor } from "../core/link/elm327";
import { kLineLink } from "../core/link/kline";
import { detectAdapter } from "../core/link/open";
import type { Link, TrafficEvent } from "../core/link/types";
import type { AdapterKind, Fault, Readiness, Values, VehicleProfile } from "../core/profile";
import { emptyWatchState, type WatchCommand, type WatchEvent, type WatchHistory, type WatchState, type WatchTest } from "../core/watch";
import { randomUUID } from "node:crypto";
import { checkReadOnly } from "../core/safety";
import { Session } from "../core/session";
import { SimulatedTransport } from "../core/transport/simulated";
import { SimulatedElm } from "../core/transport/simulated-elm";
import { sleep, TimeoutError } from "../core/transport/types";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { carReportUrl, checkReportUrl } from "../core/report";
import { CMD } from "./command";
import { getProfile, lookupCode, PROFILES } from "../profiles";
import { needsTest, type CarReport } from "../profiles/car-reports";
import { VEHICLE_NAMES } from "../profiles/names";
import { NodeSerialTransport } from "./node-serial";

const TRAFFIC_LINES = 500;
/** Idle time before the MCP server reads something to keep a K-line session open. ISO 14230's P3max is 5 s; a Td5 drops sooner. */
const KEEP_ALIVE_MS = 1000;
const KEEP_ALIVE_NOTE = "keep-alive";
/** A check's fault read may ask many modules one by one: much longer than a live read. */
const CHECK_FAULTS_MS = 60_000;

const STOPPED = "The check was stopped.";

/** Disconnect or a cancelled call stopped the check. */
class CheckStopped extends Error {}
/** The car gave no good answer for too long during a check. */
class CarQuiet extends Error {}

/**
 * One running check, so disconnect and a cancelled call can end it at once, and a read that never
 * comes back can't hold it forever (issue #38).
 */
class CheckRun {
  stopped = false;
  private wake = new Set<() => void>();

  stop() {
    this.stopped = true;
    for (const w of this.wake) w();
  }

  /** `p`, or CarQuiet after `ms`, or CheckStopped as soon as the check is stopped. */
  within<T>(p: Promise<T>, ms: number): Promise<T> {
    if (this.stopped) return Promise.reject(new CheckStopped());
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake = () => {};
    const end = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CarQuiet()), ms);
      wake = () => reject(new CheckStopped());
      this.wake.add(wake);
    });
    return Promise.race([p, end]).finally(() => {
      clearTimeout(timer);
      this.wake.delete(wake);
    });
  }

  /** Wait `ms`, unless stopped first. */
  pause(ms: number) {
    return this.within(sleep(ms), ms + 1000);
  }
}

/** The one serial port that looks like an adapter (`--port auto`), or a UserError saying what to do. */
export async function findAdapterPort(): Promise<string> {
  const r = pickAdapterPort(await NodeSerialTransport.list());
  if ("problem" in r) throw new UserError(r.problem);
  return r.path;
}

export interface ConnectOptions {
  /** Profile id, e.g. "generic-obd2" or "land-rover-td5". */
  profile: string;
  /** Serial port path, e.g. /dev/ttyUSB0 or COM3, or "auto" to find the adapter. Leave out to use the simulator. */
  port?: string;
  /** "auto" (default) detects the adapter. */
  adapter?: "auto" | AdapterKind;
  /** Simulator only: pretend to be an ELM327 on a CAN car (true) or a K-line car (false). Default: KKL simulator. */
  simulateElmCan?: boolean;
  /** The name the person gives the car for its test history, e.g. "My Defender". Never a VIN or registration. */
  car?: string;
}

/** Thrown for things the person or agent should fix; the message is meant to be shown as is. */
export class UserError extends Error {}

/**
 * One Openhood connection for the command line and the MCP server. Every method returns plain
 * data, so it can be printed or sent to an AI agent as JSON.
 */
export class Runtime {
  private session: Session | null = null;
  /** How the agent last connected, to connect the same way again when the car drops the session. */
  private lastConnect: ConnectOptions | null = null;
  /** The last connect tried, worked or not, for "Try again" on the live view. */
  private lastTried: ConnectOptions | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Tool calls in progress; the keep-alive waits for none. */
  private calls = 0;
  private keepAliveMisses = 0;
  /** When the check on the live view started (performance.now()), while it runs. */
  private checkStarted = 0;
  /** The check running now, if any. */
  private running: CheckRun | null = null;
  /** No good answer for this long during a check: the car has stopped answering (#38). */
  private quietMs = 5000;
  /** The last result of each check run on this connection, for test_report. */
  private results = new Map<string, { title: string; findings: Finding[] }>();
  /** Checks the person skipped on the live view. */
  private skipped = new Set<string>();
  /** Profile and port the results are for: a connect to the same car keeps them (#47). */
  private resultsFor: string | null = null;
  /** The name the person gave the car, for the test history. */
  private car: string | null = null;
  /** The test run being saved now, from its first check. */
  private run: Omit<TestRun, "checks"> | null = null;
  private traffic: TrafficEvent[] = [];
  /** What the live view shows (core/watch.ts), and who is watching. */
  private view: WatchState = emptyWatchState();
  private watchers = new Set<(e: WatchEvent) => void>();
  /** The live view's link, once the MCP server has started it; `connect` hands it to the agent. */
  liveView?: string;
  /** Set by the MCP server when npm has a newer openhood than this one; `connect` tells the agent. */
  update?: { running: string; latest: string };

  /**
   * `unsafe` lets raw requests through without the read-only check. Never the default.
   * `keepAlive` (the MCP server): between tool calls, read something about once a second so a
   * K-line session stays open, and if the car drops it anyway, connect again once by itself.
   * `history`: the file to save each test run in (cli/test-history.ts); none, no saving.
   */
  constructor(private opts: { unsafe?: boolean; keepAlive?: boolean; history?: string } = {}) {}

  private log = (e: TrafficEvent) => {
    this.traffic.push(e);
    if (this.traffic.length > TRAFFIC_LINES) this.traffic.shift();
    if (this.watchers.size) this.emit({ type: "traffic", line: trafficLine(e) });
  };

  /** A live view page is open. */
  get watching() {
    return this.watchers.size > 0;
  }

  /** Follow what this runtime reads. Starts with everything so far; returns a function to stop. */
  watch(fn: (e: WatchEvent) => void) {
    this.watchers.add(fn);
    fn(this.stateEvent());
    return () => void this.watchers.delete(fn);
  }

  private stateEvent(): WatchEvent {
    const state = structuredClone(this.view);
    // A page that opens mid-check picks up the pacer where it is.
    if (state.check && !state.check.findings) state.check.elapsedMs = performance.now() - this.checkStarted;
    return { type: "state", state, traffic: this.trafficLines(TRAFFIC_LINES, { keepAlive: true }) };
  }

  private emit(e: WatchEvent) {
    for (const fn of this.watchers) {
      try {
        fn(e);
      } catch {} // a watcher that went away must not break the agent's call
    }
  }

  private setView(v: Partial<WatchState>) {
    this.view = { ...this.view, ...v };
    this.emit(this.stateEvent());
  }

  /** Values of the profile's channels only, without the profile's own working state. */
  private shownValues(v: Values): Values {
    const out: Values = {};
    for (const c of this.s.profile.channels) if (v[c.key] !== undefined) out[c.key] = v[c.key];
    return out;
  }

  private gotValues(v: Values) {
    const shown = this.shownValues(v);
    if (!Object.keys(shown).length) return;
    Object.assign(this.view.values, shown);
    this.emit({ type: "values", values: shown });
  }

  private gotFaults(faults: Fault[], pending: Fault[] | null, readiness: Readiness | null) {
    this.view = { ...this.view, faults, pending, readiness };
    this.emit({ type: "faults", faults, pending, readiness });
    // Some steps name the part to touch from the faults (the wiggle test): the page gets the new wording.
    if (this.view.test && this.session) {
      const test = this.testState(this.session);
      if (test.steps.some((st, i) => st.ask !== this.view.test?.steps[i]?.ask)) this.setView({ test });
    }
  }

  private get s(): Session {
    if (!this.session) throw new UserError("Not connected. Call connect first.");
    return this.session;
  }

  /**
   * Run a tool call on the car. With keepAlive, a timeout on a session the car has dropped
   * connects again and runs the call once more; a request the car just doesn't answer doesn't.
   */
  private async use<T>(fn: (s: Session) => Promise<T>): Promise<T> {
    if (!this.session) throw new UserError("Not connected. Call connect first.");
    this.calls++;
    this.stopKeepAlive();
    try {
      if (this.opts.keepAlive && this.view.status === "lost") await this.reconnect();
      try {
        return await fn(this.s);
      } catch (e) {
        if (!this.opts.keepAlive || !(e instanceof TimeoutError) || (await this.answers(this.s))) throw e;
        await this.reconnect();
        return await fn(this.s);
      }
    } finally {
      this.calls--;
      this.startKeepAlive();
    }
  }

  /** A K-line session that ends when nothing is sent for a few seconds (KWP2000, Session.canWake). KWP1281 links keep themselves alive, DS2 has no session, adapters keep their own. */
  private needsKeepAlive(s: Session) {
    return !!this.opts.keepAlive && s.canWake;
  }

  /** The cheapest thing to read: the first group in the profile's schedule the ECU supports. */
  private keepAliveGroup(s: Session) {
    return s.profile.schedule.find((id) => s.isActive(id));
  }

  /** Whether the car still answers on this session. */
  private async answers(s: Session) {
    const id = this.keepAliveGroup(s);
    if (!id) return false;
    try {
      this.gotValues(await s.readGroup(id, { note: KEEP_ALIVE_NOTE }));
      return true;
    } catch {
      return false;
    }
  }

  private startKeepAlive() {
    this.stopKeepAlive();
    const s = this.session;
    if (!s || this.calls || this.view.status !== "connected" || !this.needsKeepAlive(s)) return;
    this.idleTimer = setTimeout(() => void this.keepAlive(s), KEEP_ALIVE_MS);
    this.idleTimer.unref?.(); // never what keeps the process running
  }

  private stopKeepAlive() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private async keepAlive(s: Session) {
    this.idleTimer = null;
    if (this.session !== s || this.calls) return;
    if (await this.answers(s)) this.keepAliveMisses = 0;
    else if (this.session === s && ++this.keepAliveMisses >= 3) {
      // The live view says so; the next tool call connects again.
      this.setView({ status: "lost", error: "The car stopped answering." });
      return;
    }
    this.startKeepAlive();
  }

  /** Connect again the way the agent last did, keeping the traffic and what was read. */
  private async reconnect() {
    const o = this.lastConnect;
    if (!o) throw new UserError("Not connected. Call connect first.");
    this.log({ t: performance.now(), dir: "tx", bytes: new Uint8Array(0), note: "the car dropped the session, connecting again" });
    await this.connect(o, { again: true });
  }

  profiles() {
    return PROFILES.map((p) => ({
      id: p.id,
      name: p.name,
      covers: p.covers,
      adapters: p.adapters ?? ["kkl"],
      status: p.status,
      vehicles: p.vehicles.map((v) => `${v.make} ${v.model} ${v.from} to ${v.to}, ${v.engine}`),
    }));
  }

  /** Serial ports, with the ones that look like an adapter marked (what --port auto picks from). */
  async ports() {
    const list = await NodeSerialTransport.list();
    const likely = new Set(adapterPorts(list).map((p) => p.path));
    return list.map((p) => ({
      path: p.path,
      adapter: likely.has(p.path),
      manufacturer: p.manufacturer,
      vendorId: p.vendorId,
      productId: p.productId,
    }));
  }

  explain(code: string) {
    const r = lookupCode(code);
    if (!r) throw new UserError(`"${code}" doesn't look like a fault code (a letter P, C, B or U and four digits).`);
    return { code: r.code, title: r.title ?? null, explanation: r.info ?? null };
  }

  async connect(o: ConnectOptions, { again = false } = {}) {
    if (o.port === "auto") o = { ...o, port: await findAdapterPort() };
    if (!again) this.stopCheck();
    await this.drop();
    this.lastConnect = null;
    this.lastTried = o;
    const profile = getProfile(o.profile);
    if (!profile) throw new UserError(`No profile "${o.profile}". Known: ${PROFILES.map((p) => p.id).join(", ")}.`);
    let car: string | null;
    try {
      car = carName(o.car);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    // The same car (profile and port) keeps its test results: turning the key off between checks
    // means connecting again, and that mustn't lose the checks already done (#47).
    const key = `${profile.id}|${o.port ?? "simulator"}`;
    const keep = again || key === this.resultsFor;
    if (!keep) {
      this.results.clear();
      this.skipped.clear();
      this.run = null;
      this.car = null;
    }
    this.resultsFor = key;
    if (car && car !== this.car) {
      this.car = car;
      if (this.run) this.run = { ...this.run, car };
    }
    if (!again) this.traffic = [];
    this.setView(again ? { status: "connecting", error: null } : { ...emptyWatchState(), status: "connecting", profileId: profile.id });
    try {
      const link = await this.openLink(profile, o);
      const s = new Session(profile, link, this.log);
      await s.connect();
      this.session = s;
      this.lastConnect = o;
      this.keepAliveMisses = 0;
      this.setView({
        status: "connected",
        error: null,
        adapter: link.adapter,
        unavailable: [...s.unavailableChannels],
        values: { ...this.view.values, ...this.shownValues(s.state) },
        test: this.testState(s),
        history: this.historyView(s),
      });
      this.startKeepAlive();
      const kept = [...this.results.keys()];
      return {
        profile: profile.id,
        connectedThrough: link.adapter,
        init: s.init,
        unavailableChannels: [...s.unavailableChannels],
        ...(o.port ? { test: this.testAdvice(s) } : {}),
        // Connecting to the same car again keeps the checks done; another car or port starts over.
        ...(kept.length ? { checksKept: kept } : {}),
        ...(this.update
          ? {
              update: {
                ...this.update,
                how: "This is an older openhood. Tell the person, and offer to switch: change the MCP server's command to npx -y openhood@latest mcp (Claude Code: claude mcp remove openhood, then claude mcp add openhood -- npx -y openhood@latest mcp) and start a new session. Reading the car works meanwhile.",
              },
            }
          : {}),
        ...(this.liveView ? { liveView: this.liveView } : {}),
      };
    } catch (e) {
      this.setView({ status: "failed", error: (e instanceof Error ? e.message : String(e)).split("\n")[0] });
      throw e;
    }
  }

  private async openLink(profile: VehicleProfile, o: ConnectOptions): Promise<Link> {
    const allowed = profile.adapters ?? ["kkl"];
    if (!o.port) {
      if (o.simulateElmCan === undefined) return kLineLink(profile, new SimulatedTransport(profile), this.log);
      if (!allowed.includes("elm327")) throw new UserError(`${profile.name} can't run through an ELM327 adapter.`);
      return new ElmLink(new SimulatedElm(profile, { can: o.simulateElmCan }), this.log, elmModeFor(profile));
    }
    const path = o.port;
    let kind = o.adapter && o.adapter !== "auto" ? o.adapter : undefined;
    let baudRate = profile.link.baudRate;
    if (!kind && !allowed.includes("elm327")) kind = "kkl"; // nothing to detect, and no probe text on the K-line
    if (!kind) {
      const found = await detectAdapter((b) => new NodeSerialTransport({ path, baudRate: b, echo: false }), this.log);
      kind = found?.kind ?? "kkl";
      if (found) baudRate = found.baudRate;
    } else if (kind === "elm327") baudRate = 38400;
    if (!allowed.includes(kind))
      throw new UserError(`${profile.name} needs ${allowed.includes("kkl") ? "a KKL cable" : "an ELM327-type adapter"}, but this is ${kind === "kkl" ? "a KKL cable (or nothing answered)" : "an ELM327 adapter"}.`);
    return kind === "elm327"
      ? new ElmLink(new NodeSerialTransport({ path, baudRate, echo: false }), this.log, elmModeFor(profile))
      : kLineLink(profile, new NodeSerialTransport({ path, baudRate: profile.link.baudRate, parity: profile.link.parity }), this.log);
  }

  /** Stop the check that's running, if any. Called at once for a cancelled call or a disconnect, which can't wait their turn. */
  stopCheck() {
    this.running?.stop();
  }

  async disconnect() {
    this.stopCheck();
    this.lastConnect = null;
    this.lastTried = null;
    await this.drop();
    return { connected: false };
  }

  private async drop() {
    this.stopKeepAlive();
    const s = this.session;
    this.session = null;
    if (s) {
      await s.disconnect();
      // What was read stays on the live view; only the status changes.
      this.setView({ status: "idle" });
    }
  }

  private describeFault(f: Fault) {
    const info = this.s.profile.faults?.explanations?.[f.id];
    return {
      id: f.id,
      code: f.code ?? null,
      name: f.name,
      state: f.state ?? null,
      title: info?.title ?? null,
      plain: info?.plain ?? null,
      causes: info?.causes ?? [],
      check: info?.check ?? null,
      urgency: info?.urgency ?? null,
    };
  }

  faults(o: { pending?: boolean } = {}) {
    return this.use(async (s) => {
      const stored = await s.readFaults();
      const out: Record<string, unknown> = { stored: stored.map((f) => this.describeFault(f)) };
      const pending = o.pending ? ((await s.readPending()) ?? []) : null;
      if (pending) out.pending = pending.map((f) => this.describeFault(f));
      const readiness = await s.readReadiness();
      if (readiness) out.readiness = readiness;
      this.gotFaults(stored, pending, readiness);
      return out;
    });
  }

  freezeFrame(code: string) {
    return this.use(async (s) => {
      const fault = (await s.readFaults()).find((f) => f.code === code || f.id === code);
      if (!fault) throw new UserError(`${code} isn't stored right now.`);
      const values = await s.readFreezeFrame(fault);
      return { code, snapshot: values ? this.labelled(values) : null };
    });
  }

  private labelled(values: Record<string, number>) {
    const out: Record<string, { value: number; unit: string; label: string }> = {};
    for (const c of this.s.profile.channels)
      if (values[c.key] !== undefined) out[c.key] = { label: c.label, unit: c.unit, value: Number(values[c.key].toFixed(c.decimals)) };
    return out;
  }

  /** Read every supported group once, or keep reading for `seconds` and report min, max and last. */
  live(o: { seconds?: number } = {}) {
    return this.use((s) => this.readLive(s, o.seconds ?? 0));
  }

  /**
   * Read the ECU's groups over and over for `seconds` (at least once each), and return every value
   * seen, in order. With `keys`, after the first round only the groups that gave one of them are
   * read, so a check samples its readings as fast as the line allows.
   */
  private async sample(
    s: Session,
    seconds: number,
    keys?: string[],
    /** During a check; `got` sees each reading and returns true when the check is done early (its steps are). */
    check?: { run: CheckRun; seen: Record<string, number[]>; got?: (v: Values) => boolean },
  ) {
    let ids = [...new Set(s.profile.schedule)].filter((id) => s.isActive(id));
    const end = performance.now() + seconds * 1000;
    const seen: Record<string, number[]> = check?.seen ?? {};
    let first = true;
    let lastGood = performance.now();
    reading: do {
      const useful: string[] = [];
      for (const id of ids) {
        let got: Values;
        if (!check) got = await s.readGroup(id);
        else
          try {
            // During a check a missed answer is no reason to stop, but a car that stays quiet is.
            got = await check.run.within(s.readGroup(id), this.quietMs);
            lastGood = performance.now();
          } catch (e) {
            if (e instanceof CheckStopped || performance.now() - lastGood >= this.quietMs) throw e instanceof CheckStopped ? e : new CarQuiet();
            await check.run.pause(100);
            continue;
          }
        this.gotValues(got);
        for (const [k, v] of Object.entries(got)) (seen[k] ??= []).push(v);
        if (!keys || Object.keys(got).some((k) => keys.includes(k))) useful.push(id);
        if (check?.got?.(got)) break reading;
      }
      if (first && keys && useful.length) ids = useful;
      first = false;
    } while (performance.now() < end);
    return seen;
  }

  private async readLive(s: Session, seconds: number) {
    const seen = await this.sample(s, Math.min(Math.max(seconds, 0), 30));
    const out: Record<string, unknown> = {};
    for (const c of s.profile.channels) {
      const v = seen[c.key];
      if (!v) {
        if (s.unavailableChannels.has(c.key)) out[c.key] = { label: c.label, unavailable: true };
        continue;
      }
      const r = (x: number) => Number(x.toFixed(c.decimals));
      out[c.key] = { label: c.label, unit: c.unit, last: r(v[v.length - 1]), min: r(Math.min(...v)), max: r(Math.max(...v)), samples: v.length, confidence: c.confidence };
    }
    return out;
  }

  /** The profile's checks, with the readings not verified yet checked right after idle (or at the end). */
  /**
   * Whether this car should get Openhood's test before anything else: when no car has run it with
   * this profile yet, or the profile has readings nobody has verified on a car. That's how readings
   * get verified, so it comes first.
   */
  private testAdvice(s: Session) {
    if (!needsTest(s.profile)) return { recommended: false };
    const unverified = s.profile.channels.filter((c) => c.confidence !== "verified" && !s.unavailableChannels.has(c.key)).map((c) => c.label);
    const tested = !needsTest({ ...s.profile, channels: [] });
    return {
      recommended: true,
      why: [
        tested ? "" : "No car has run Openhood's test with this profile yet.",
        unverified.length ? `${unverified.length} readings aren't verified on a car yet: ${unverified.join(", ")}.` : "",
      ]
        .filter(Boolean)
        .join(" "),
      next: "Before anything else, ask the person whether they have about ten minutes with the car parked, then call list_checks and go through the checks one at a time. Finish with test_report, with make, model and year.",
    };
  }

  private checksFor(s: Session): CarCheck[] {
    const own = s.profile.checks ?? basicChecks(s.profile.channels.map((c) => c.key));
    const open = unverifiedCheck(s.profile.channels.filter((c) => !s.unavailableChannels.has(c.key)));
    if (!open) return own;
    const at = own.findIndex((c) => c.id === "idle");
    return at < 0 ? [...own, open] : [...own.slice(0, at + 1), open, ...own.slice(at + 1)];
  }

  /** What the checks' wording depends on: the hardware, and the faults as last read. */
  private ctx(s: Session): CheckContext {
    const explanations = s.profile.faults?.explanations;
    return {
      adapter: s.link.adapter,
      faults: this.view.faults,
      faultName: (f) => {
        const title = explanations?.[f.id]?.title ?? f.name;
        return f.code ? `${title} (${f.code})` : title;
      },
    };
  }

  /** The test steps for the connected car, in order, with what to tell the person before each. */
  listChecks() {
    const s = this.s;
    const ctx = this.ctx(s);
    return {
      how: "One check at a time: tell the person what to do in plain words (and the safety note first when the engine runs), wait until they say they're ready, then run_check. For a check with the engine running, they start the engine before saying ready: starting it during a check can make the car stop answering. Explain each finding. In a check with steps (the rev test, pedals) the live view shows one thing to do at a time, moves on when the car's readings show it was done, and ends after the last step (seconds is then the time limit). Finish with test_report.",
      safety: ENGINE_SAFETY,
      checks: this.checksFor(s).map((c) => ({
        id: c.id,
        title: c.title,
        ask: askOf(c, ctx),
        seconds: c.seconds,
        engineRunning: !!c.engineRunning,
        ...(c.steps ? { steps: stepCount(c) } : {}),
        done: this.results.has(c.id),
        ...(this.skipped.has(c.id) ? { skipped: true } : {}),
      })),
      liveView: "The person can also run, skip and stop checks on the live view; done and skipped say how far they got.",
    };
  }

  /** The test as the live view shows it: every step, and how its last run went. */
  private testState(s: Session): WatchTest {
    const steps = this.checksFor(s);
    const ctx = this.ctx(s);
    // Every step run or skipped: the report is ready to send from the page (no fault codes, no car name).
    const done = this.results.size > 0 && steps.every((c) => this.results.has(c.id) || this.skipped.has(c.id));
    return {
      safety: ENGINE_SAFETY,
      ...(done ? { reportUrl: this.testReport({}).url } : {}),
      steps: steps.map((c) => {
        const r = this.results.get(c.id);
        return {
          id: c.id,
          title: c.title,
          ask: askOf(c, ctx),
          seconds: c.seconds,
          engineRunning: !!c.engineRunning,
          result: r ? worstOf(r.findings) : this.skipped.has(c.id) ? "skipped" : null,
        };
      }),
    };
  }

  /**
   * Save a check's result in this car's test run, on this computer only (cli/test-history.ts).
   * Never the demo's made-up readings, and never what identifies the car: the person's name for
   * it, the profile, the findings and the readings' ranges.
   */
  private saveToHistory(s: Session, check: CarCheck, findings: Finding[], readings: Record<string, SavedReading & { samples: number }>) {
    const file = this.opts.history;
    if (!file || s.link.adapter === "simulator") return;
    this.run ??= { id: randomUUID(), date: new Date().toISOString(), car: this.car, profile: s.profile.id, adapter: s.link.adapter };
    const plain: Record<string, SavedReading> = {};
    for (const [k, r] of Object.entries(readings)) plain[k] = { label: r.label, unit: r.unit, min: r.min, max: r.max, last: r.last };
    try {
      saveRuns(file, saveCheck(loadRuns(file), this.run, { id: check.id, title: check.title, at: new Date().toISOString(), findings, readings: plain }));
    } catch (e) {
      this.setView({ notice: `Couldn't save the test history: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}` });
    }
  }

  /** This car's earlier test runs for the live view; null for the demo car. */
  private historyView(s: Session): WatchHistory | null {
    if (s.link.adapter === "simulator") return null;
    const file = this.opts.history;
    if (!file) return { saving: false, runs: [] };
    let runs: TestRun[] = [];
    try {
      runs = runsFor(loadRuns(file), s.profile.id, this.car).filter((r) => r.id !== this.run?.id);
    } catch {} // a damaged file shows no history; `openhood history` says what's wrong
    return { saving: true, runs: runs.slice(0, 10) };
  }

  /** Earlier test runs saved on this computer: this car's while connected, else all of them. */
  testHistory() {
    const file = this.opts.history;
    if (!file) return { saving: false, runs: [], note: "Saving is off (--no-history), so there is no history." };
    let all: TestRun[];
    try {
      all = loadRuns(file);
    } catch (e) {
      throw new UserError(`The test history file is damaged (${(e as Error).message}). ${CMD} history --delete removes it.`);
    }
    const s = this.session;
    const runs = s ? runsFor(all, s.profile.id, this.car) : all;
    return {
      saving: true,
      where: "On this computer only, in ~/.openhood/test-history.json. Nothing is sent anywhere.",
      runs: runs.slice(0, 10),
      ...(runs.length > 10 ? { more: runs.length - 10 } : {}),
      delete: `The person can delete it all with: ${CMD} history --delete`,
    };
  }

  /** A check is running, started by the agent or on the live view. */
  get checking() {
    return this.running !== null;
  }

  /**
   * A command from the live view (core/watch.ts). Answers at once: a check runs on in the
   * background and the page follows it on the stream. Read-only, like everything the page can ask.
   */
  command(c: WatchCommand): { ok: true } {
    if (c.action === "stop") {
      this.stopCheck();
      return { ok: true };
    }
    if (c.action === "reconnect") {
      const o = this.lastConnect ?? this.lastTried;
      if (!o) throw new UserError("Nothing to connect to again: connect from the agent or the command line first.");
      if (this.view.status === "connecting") throw new UserError("Connecting already.");
      this.stopCheck();
      this.setView({ notice: null });
      void this.connect(o, { again: true }).catch(() => {}); // a failure shows as "failed" with its reason
      return { ok: true };
    }
    const s = this.s;
    if (!this.checksFor(s).some((x) => x.id === c.id)) throw new UserError(`No check "${c.id}".`);
    if (c.action === "skip") {
      if (this.running) throw new UserError("A check is running. Stop it first.");
      this.skipped.add(c.id);
      this.setView({ test: this.testState(s), notice: null });
      return { ok: true };
    }
    if (this.running) throw new UserError("A check is already running.");
    this.setView({ notice: null });
    void this.runCheck(c.id).catch((e: unknown) => {
      if (!(e instanceof UserError && e.message === STOPPED)) this.setView({ notice: (e instanceof Error ? e.message : String(e)).split("\n")[0] });
    });
    return { ok: true };
  }

  /** Run one check: read faults and live values as it says, judge them, show it on the live view. */
  runCheck(id: string, o: { seconds?: number } = {}) {
    const check = this.checksFor(this.s).find((c) => c.id === id);
    if (!check) throw new UserError(`No check "${id}". Known: ${this.checksFor(this.s).map((c) => c.id).join(", ")}.`);
    // One at a time, whoever starts it: the agent, or the person on the live view.
    if (this.running) throw new UserError("A check is already running, maybe started on the live view. Wait for it to finish.");
    const run = new CheckRun();
    this.running = run;
    this.skipped.delete(id);
    return this.use(async (s) => {
      // Shorter on request (a quick look, tests), never longer than the check says.
      const seconds = Math.min(Math.max(o.seconds ?? check.seconds, 0), check.seconds, 120);
      this.checkStarted = performance.now();
      const watch = check.watch.filter((k) => !s.unavailableChannels.has(k));
      // A check with steps moves on as the car's readings show each one done, and ends after the last.
      const withSteps = !!check.steps?.length && check.steps.every((st) => watch.includes(st.channel));
      let progress: StepProgress = { at: 0, since: null };
      this.setView({
        check: { id: check.id, title: check.title, ask: askOf(check, this.ctx(s)), seconds, elapsedMs: 0, findings: null, ...(withSteps ? { step: stepCue(check, progress) } : {}) },
      });
      const moveOn = (v: Values) => {
        const next = advanceSteps(check, progress, v, (performance.now() - this.checkStarted) / 1000);
        // Only a new step, or the reading becoming right or wrong, is news for the page.
        if (next.at !== progress.at || (next.since === null) !== (progress.since === null)) {
          progress = next;
          this.setView({ check: { ...this.view.check!, step: stepCue(check, progress) } });
        } else progress = next;
        return stepsDone(check, progress);
      };
      const seen: Record<string, number[]> = {};
      const summary = (): Record<string, SavedReading & { samples: number }> => {
        const out: Record<string, SavedReading & { samples: number }> = {};
        for (const c of s.profile.channels) {
          const v = seen[c.key];
          if (!v || !watch.includes(c.key)) continue;
          const r = (x: number) => Number(x.toFixed(c.decimals));
          out[c.key] = { label: c.label, unit: c.unit, min: r(Math.min(...v)), max: r(Math.max(...v)), last: r(v[v.length - 1]), samples: v.length };
        }
        return out;
      };
      const done = (findings: Finding[]) => {
        this.results.set(check.id, { title: check.title, findings });
        this.saveToHistory(s, check, findings, summary());
      };
      try {
        const faultsBefore = check.faults ? await run.within(s.readFaults(), CHECK_FAULTS_MS) : undefined;
        if (faultsBefore) this.gotFaults(faultsBefore, this.view.pending, this.view.readiness);
        if (seconds > 0 && watch.length) await this.sample(s, seconds, watch, { run, seen, ...(withSteps ? { got: moveOn } : {}) });
        const faultsAfter = check.faults && seconds > 0 ? await run.within(s.readFaults(), CHECK_FAULTS_MS) : undefined;
        if (faultsAfter) this.gotFaults(faultsAfter, this.view.pending, this.view.readiness);
        const series = Object.fromEntries(watch.filter((k) => seen[k]).map((k) => [k, seen[k]]));
        const stepsNow = withSteps ? { steps: { done: Math.min(progress.at, stepCount(check)), of: stepCount(check) } } : {};
        const findings = check.judge({ series, faultsBefore, faultsAfter, ...stepsNow });
        done(findings);
        this.setView({ check: { ...this.view.check!, findings }, test: this.testState(s), history: this.historyView(s) });
        return { id: check.id, title: check.title, findings, readings: summary(), ...stepsNow };
      } catch (e) {
        if (e instanceof CheckStopped) {
          this.setView({ check: null });
          throw new UserError(STOPPED);
        }
        if (e instanceof UserError || e instanceof NegativeResponse) {
          this.setView({ check: null });
          throw e;
        }
        // The car went quiet (or the cable stopped taking data): end the check and say so, instead of
        // reading on, or connecting again behind the person's back and starting the check over.
        const after = Math.round((performance.now() - this.checkStarted) / 1000);
        const findings: Finding[] = [
          {
            verdict: "unclear",
            text: `The car stopped answering ${after} s into the check, so it couldn't finish. ${
              check.lost ??
              (check.engineRunning
                ? "Starting the engine often does this: the battery voltage dips while cranking. Start the engine first, then run the check again."
                : "Check the plug and that the ignition is on, then run the check again.")
            }`,
          },
        ];
        done(findings);
        this.setView({ status: "lost", error: "The car stopped answering.", check: { ...this.view.check!, findings }, test: this.testState(s), history: this.historyView(s) });
        return {
          id: check.id,
          title: check.title,
          connectionLost: true,
          findings,
          readings: summary(),
          next: "Tell the person the car stopped answering, in plain words. The next run_check connects again by itself first. For a check with the engine running, have the engine running before you run it.",
        };
      } finally {
        if (this.running === run) this.running = null;
      }
    }).finally(() => {
      // Also when it never got going (not connected, or connecting again failed).
      if (this.running === run) this.running = null;
    });
  }

  /**
   * What the checks found, as a public test report: a ready-made GitHub issue link. Fault codes only
   * with `includeFaults` (ask the person first); never the VIN, which Openhood doesn't read.
   */
  testReport(o: { car?: string; make?: string; model?: string; year?: number; engine?: string; adapterModel?: string; includeFaults?: boolean }) {
    const s = this.s;
    if (!this.results.size) throw new UserError("No checks run yet. Run them with run_check first.");
    const order = this.checksFor(s).map((c) => c.id);
    const results = [...this.results.entries()]
      .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
      .map(([id, r]) => ({ id, ...r, findings: o.includeFaults || (id !== "faults" && id !== "wiggle") ? r.findings : r.findings.map(hideCodes) }));
    const protocol = s.init.kind === "adapter" ? s.init.protocol || "ELM327" : s.init.kind === "fast" ? "KWP2000 fast init" : `5-baud init, ${s.init.protocol}`;
    const car = o.car ?? ([o.make, o.model, o.year, o.engine].filter(Boolean).join(" ") || undefined);
    const url = checkReportUrl({ car, adapterModel: o.adapterModel, profile: s.profile, connection: protocol, results });
    // The shared car list learns this car has been tested: each check's worst finding, nothing personal.
    const real = s.link.adapter === "kkl" || s.link.adapter === "elm327";
    const carReport =
      real && o.make && o.model && o.year
        ? carReportUrl({
            make: o.make,
            model: o.model,
            year: o.year,
            ...(o.engine ? { engine: o.engine } : {}),
            profile: s.profile.id,
            date: new Date().toISOString().slice(0, 10),
            adapter: s.link.adapter,
            ...(o.adapterModel ? { adapterModel: o.adapterModel } : {}),
            protocol,
            result: "worked",
            checks: Object.fromEntries(results.map((r) => [r.id, worstOf(r.findings)])),
          })
        : undefined;
    return { results, url, ...(carReport ? { carReport } : {}) };
  }

  /** Send one raw request. Read-only requests only, unless started with the unsafe flag. */
  async request(o: { hex: string; many?: boolean }) {
    const payload = parseHex(o.hex);
    const verdict = checkReadOnly(payload, this.s.profile.link.protocol);
    if (!verdict.ok && !this.opts.unsafe) throw new UserError(`Refused: ${verdict.reason}`);
    const answers = await this.use((s) => s.rawRequest(payload, o.many));
    return { request: hex(payload), answers: answers.map((a) => hex(a)) };
  }

  /** Clear stored faults. Needs `confirm: true`; tells the caller what clearing does and doesn't do. */
  async clearFaults(o: { confirm?: boolean }) {
    if (o.confirm !== true)
      throw new UserError(
        "Clearing only erases the codes, it doesn't fix anything, and it can reset the emissions readiness checks. Ask the person first, then call again with confirm: true.",
      );
    // Not repeated after a reconnect: a clear that timed out may still have gone through.
    const s = this.s;
    this.calls++;
    this.stopKeepAlive();
    try {
      await s.clearFaults();
    } finally {
      this.calls--;
      this.startKeepAlive();
    }
    return this.use(async (s) => {
      const now = await s.readFaults();
      this.gotFaults(now, null, await s.readReadiness());
      return { cleared: true, nowStored: now.map((f) => f.code ?? f.id) };
    });
  }

  /** The last lines of traffic. Keep-alive reads are left out unless asked for: they'd crowd out the rest. */
  trafficLines(last = 60, { keepAlive = false } = {}) {
    let skip = false;
    const shown = keepAlive
      ? this.traffic
      : this.traffic.filter((e) => {
          if (e.dir === "tx") skip = e.note === KEEP_ALIVE_NOTE;
          return !skip;
        });
    return shown.slice(-last).map(trafficLine);
  }
}

/** A finding about faults without the codes and names: how many, and whether it was fine. */
const hideCodes = (f: Finding): Finding =>
  f.verdict === "ok" ? f : { ...f, text: f.text.replace(/:.*$/, ". (Codes left out of the report.)") };

const trafficLine = (e: TrafficEvent) => `${(e.t / 1000).toFixed(3)} ${e.dir === "tx" ? "->" : "<-"} ${e.text ?? hex(e.bytes)}${e.note ? `  (${e.note})` : ""}`;

const REPORTS_FILE = new URL("../profiles/car-reports.json", import.meta.url);

export interface RecordOptions extends ConnectOptions {
  make: string;
  model: string;
  year: number;
  engine?: string;
  /** What the adapter is sold as, e.g. "Vgate iCar Pro 2S". */
  adapterModel?: string;
  notes?: string;
}

/**
 * Connect, read, and add what was found to profiles/car-reports.json: make, model, year, adapter,
 * connection and whether it worked. Nothing personal (no VIN, no fault codes). A failed connection
 * is recorded too, since that's knowledge as well.
 */
export async function recordCar(
  rt: Runtime,
  o: RecordOptions,
): Promise<{ report: CarReport; saved: boolean; sendUrl: string }> {
  // In a clone of the repository the report goes into the file, ready for a pull request. Run from
  // the npm package there is no file to add to: the person sends it in with a pre-filled issue.
  const inRepo = existsSync(REPORTS_FILE);
  if (inRepo && !(o.make in VEHICLE_NAMES))
    throw new UserError(`"${o.make}" isn't in profiles/names.ts. Use the official make name: ${Object.keys(VEHICLE_NAMES).join(", ")}.`);
  if (inRepo && !VEHICLE_NAMES[o.make].includes(o.model))
    throw new UserError(
      `"${o.model}" isn't in profiles/names.ts under ${o.make} yet. Add it there with the manufacturer's official spelling, model only (no engine or trim), alphabetically. If you aren't sure of the spelling, ask the person.`,
    );
  if (!Number.isInteger(o.year) || o.year < 1980 || o.year > new Date().getFullYear() + 1) throw new UserError(`${o.year} isn't a model year.`);
  if (!o.port) throw new UserError("Recording needs the real car: add --port.");

  const plain = (t: string) => t.replace(/[^\p{L}\p{N} .,:;()'\/+-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  const base = { make: o.make, model: o.model, year: o.year, ...(o.engine ? { engine: o.engine } : {}), profile: o.profile, date: new Date().toISOString().slice(0, 10) };
  let report: CarReport;
  try {
    const c = await rt.connect(o);
    const init = c.init;
    const protocol = init.kind === "adapter" ? init.protocol || "unknown" : init.kind === "fast" ? "KWP2000 fast init" : `5-baud init, ${init.protocol}`;
    const adapter = c.connectedThrough === "elm327" ? "elm327" : "kkl";
    let result: CarReport["result"] = "worked";
    let values = 0;
    try {
      await rt.faults();
      values = Object.values(await rt.live()).filter((v) => !(v as { unavailable?: boolean }).unavailable).length;
    } catch {
      result = "partly";
    }
    const model = o.adapterModel?.replace(/[^\p{L}\p{N} .+-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    report = { ...base, adapter, ...(model ? { adapterModel: model } : {}), protocol, result, values, ...(o.notes ? { notes: plain(o.notes) } : {}) };
  } catch (e) {
    if (e instanceof UserError) throw e;
    // A port that won't open says nothing about the car: don't record it.
    if (/cannot open|no such file|permission denied|access denied|port not open/i.test(String(e)))
      throw new UserError(`Couldn't open ${o.port}: ${e instanceof Error ? e.message : String(e)}. Check the port with: ${CMD} ports`);
    const why = (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 120);
    report = { ...base, adapter: o.adapter === "kkl" ? "kkl" : "elm327", protocol: "none", result: "failed", notes: plain(o.notes ? `${o.notes} (${why})` : why) };
  } finally {
    await rt.disconnect();
  }
  const sendUrl = carReportUrl(report as unknown as Record<string, unknown>);
  if (!inRepo) return { report, saved: false, sendUrl };
  const all = JSON.parse(readFileSync(REPORTS_FILE, "utf8")) as CarReport[];
  all.push(report);
  writeFileSync(REPORTS_FILE, JSON.stringify(all, null, 2) + "\n");
  return { report, saved: true, sendUrl };
}

export function parseHex(text: string): number[] {
  const clean = text.replace(/0x/gi, "").replace(/[\s,]/g, "");
  if (!clean || !/^([0-9a-f]{2})+$/i.test(clean)) throw new UserError(`"${text}" isn't hex bytes, e.g. "01 0C" or "210A".`);
  return clean.match(/../g)!.map((b) => parseInt(b, 16));
}
