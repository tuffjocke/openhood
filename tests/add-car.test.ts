import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { ADD_CAR_PROMPT, addCarPrompt, explainProblemPrompt, readCarPrompt, requestCarUrl } from "@/core/add-car";

describe("add your car prompt", () => {
  it("matches the copy in docs/adding-a-vehicle.md", () => {
    const doc = readFileSync(new URL("../docs/adding-a-vehicle.md", import.meta.url), "utf8");
    assert.ok(doc.includes(ADD_CAR_PROMPT), "docs/adding-a-vehicle.md and core/add-car.ts have drifted apart");
  });

  it("fills in the car", () => {
    const p = addCarPrompt({ make: "Volvo", model: "V70", year: 2003 });
    assert.ok(p.endsWith("My car is: Volvo V70, model year 2003. Ask me for the engine if you need it."));
  });

  it("links a pre-filled request", () => {
    const u = new URL(requestCarUrl({ make: "Škoda", model: "Octavia", year: 2004 }));
    assert.equal(u.searchParams.get("title"), "Add Škoda Octavia 2004");
    assert.equal(u.searchParams.get("template"), "new-vehicle.md");
  });

  const defender = { name: "1999 Land Rover Defender", details: { make: "Land Rover", model: "Defender", year: 1999 }, profile: "land-rover-td5" };

  it("gives the agent ready-made commands for the car, with the adapter found by itself", () => {
    const p = readCarPrompt(defender);
    for (const cmd of [
      "npx -y openhood@latest faults --profile land-rover-td5 --port auto",
      'npx -y openhood@latest record --profile land-rover-td5 --port auto --make "Land Rover" --model "Defender" --year 1999',
    ])
      assert.ok(p.includes(cmd), cmd);
    assert.ok(p.includes("My car: 1999 Land Rover Defender. Openhood profile: land-rover-td5."));
    assert.ok(!p.includes("profiles (generic-obd2"), "the profile is known: nothing to look up");
    assert.ok(readCarPrompt({ name: "" }).includes("ask me which car"));
    assert.ok(readCarPrompt({ name: "1997 Volvo 850" }).includes("npx -y openhood@latest profiles"), "no profile: the agent picks one");
    assert.ok(!readCarPrompt(defender).includes("watch"));
    // No MCP server to add first: one added now only loads in a new session.
    assert.ok(!readCarPrompt(defender).includes("openhood@latest mcp"));
  });

  it("runs Openhood's test first on a car it isn't proven on, on the live view page", () => {
    const p = readCarPrompt(defender, { untried: true });
    assert.ok(p.includes('npx -y openhood@latest watch --profile land-rover-td5 --port auto --car "1999 Land Rover Defender"'));
    assert.ok(p.indexOf(" watch ") < p.indexOf(" faults "), "the test before the codes");
    const add = readCarPrompt(defender, { goal: "add" });
    assert.ok(add.startsWith("Help me add my car to Openhood"));
    assert.ok(add.includes(" watch ") && add.includes("Then add my car"));
    assert.ok(add.length < 5000, `${add.length} characters`);
  });

  it("hands over what went wrong on the website", () => {
    const p = readCarPrompt({ name: "2002 Land Rover Defender" }, { untried: true, problem: { message: "The car didn't answer.", profile: "land-rover-td5" } });
    assert.ok(p.includes(`It said: "The car didn't answer."`));
    assert.ok(p.includes("the profile land-rover-td5"));
    assert.ok(p.includes("faults --profile land-rover-td5 --port auto"), "the website's profile");
    assert.ok(p.includes("--traffic"));
    assert.ok(p.includes("look at the open ones"), "adds to an open issue instead of a duplicate");
    // Claude Code links take up to 5,000 characters; the desktop app more.
    assert.ok(p.length < 5000, `${p.length} characters`);

    // The traffic shows how the website woke the car, cut to fit the link.
    const long = readCarPrompt(defender, {
      untried: true,
      problem: {
        message: "The car didn't answer.",
        profile: "land-rover-td5",
        traffic: [...Array.from({ length: 30 }, () => "  0.100  <-  " + "00 ".repeat(40)), "  0.400  ->  fast init: 0x00 at 360 baud, reopen 40 ms, echo after 30 ms, then high 300 ms"],
      },
      demoFailed: "x".repeat(2000),
    });
    assert.ok(long.includes("fast init: 0x00 at 360 baud"));
    assert.ok(long.length < 5000, `${long.length} characters`);
  });

  it("says when the demo car failed in the browser too", () => {
    assert.ok(!readCarPrompt({ name: "1997 Volvo 850" }).includes("demo car"));
    const p = readCarPrompt({ name: "1997 Volvo 850" }, { demoFailed: "Simulator stopped." });
    assert.ok(p.includes("demo car also failed to start in this browser"));
    assert.ok(p.includes(`It said: "Simulator stopped."`));
    const both = readCarPrompt(defender, { problem: { message: "The car didn't answer.", profile: "land-rover-td5" }, demoFailed: "x".repeat(2000) });
    assert.ok(both.includes("demo car also failed") && both.includes("The car didn't answer."));
    assert.ok(both.length < 5000, `${both.length} characters`);
    const phone = explainProblemPrompt("2006 Volvo V70", { message: "No answer from the car.", profile: "generic-obd2" }, "Simulator stopped.");
    assert.ok(phone.includes("demo car also failed") && !phone.includes("npx"));
  });

  it("tells the AI a Bluetooth Low Energy adapter is out of its reach", () => {
    const p = explainProblemPrompt("2009 BMW 1 Series", { message: "The Bluetooth adapter disconnected.", profile: "generic-obd2", bluetoothLe: true });
    assert.ok(p.includes("Bluetooth Low Energy") && !p.includes("npx"));
  });

  it("gives a phone AI what happened and the traffic, no commands", () => {
    const p = explainProblemPrompt("2006 Volvo V70", {
      message: "No answer from the car.",
      profile: "generic-obd2",
      adapter: "ELM327 adapter, ISO 15765-4",
      traffic: ["    0.120 -> 0100", "    1.120 <- NO DATA"],
    });
    assert.ok(p.includes(`What it said: "No answer from the car."`));
    assert.ok(p.includes("<- NO DATA"));
    assert.ok(p.includes("Connected through: ELM327 adapter"));
    assert.ok(!p.includes("npx"), "a phone can't run commands");
  });
});
