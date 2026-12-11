# Openhood from the command line, and for AI agents

The website does everything most people need. This is for two other jobs:

- **Letting a coding agent read the car itself** while it writes or fixes a profile, through MCP
  (Model Context Protocol). No more copying traffic back and forth.
- **Scripting**: read faults or live values from a terminal.

It runs the same code as the website (`core/` and `profiles/`), with Node's serial port library instead
of Web Serial. Two ways to run it:

- **From npm**, nothing to install but Node.js: `npx -y openhood@latest <command>`. The package is one file with
  every car profile in it, plus serialport, about 4 MB in all.
- **From a clone** of the repository, after `npm install`: `npm run openhood -- <command>`. Use this
  when you work on a profile; `record` then writes into the repository's list of cars.

The examples below use `npx -y openhood@latest`; in a clone, write `npm run openhood --` instead.

## No terminal: let an agent do it

On the website, the AI button (**Add with AI** next to Continue for a car Openhood isn't proven on, or
**Ask Claude to fix it** when a read goes wrong) opens the Claude, Codex or Cursor desktop app with the
message typed in. Pick the app once; it is remembered. Then press Enter. The message has the commands
ready for the car: the profile, and `--port auto`, so the agent finds the adapter itself. The agent
checks Node.js is there (asking before installing it), reads the car and explains the faults. For a
car Openhood isn't proven on it first starts `watch`, and the page in the browser walks the person
through Openhood's test. No MCP server needs adding.

The web versions of these apps run in the cloud and can't reach the adapter. Neither can any agent
reach a Bluetooth Low Energy adapter (only the website can): then the message only asks why, with
the website's traffic.

## Commands

First time on a real car? Follow [first-read.md](first-read.md).

```
npx -y openhood@latest profiles                 # vehicle profiles and which adapters they run on
npx -y openhood@latest ports                    # USB adapters, KKL cables, paired Bluetooth adapters
npx -y openhood@latest explain P0171            # a fault code in plain words, no car needed

npx -y openhood@latest faults --profile generic-obd2 --port /dev/ttyUSB0
npx -y openhood@latest live   --profile generic-obd2 --port COM3 --seconds 5
npx -y openhood@latest request --profile generic-obd2 --port /dev/ttyUSB0 "01 0C"

# the live view in your browser, no agent or MCP setup: dials, charts, faults, traffic until Ctrl+C,
# and Openhood's test run from the page
npx -y openhood@latest watch --profile land-rover-td5 --port /dev/tty.usbserial-A50285BI --car "My Defender"

# the test runs saved on this computer only (~/.openhood/test-history.json): list, copy, delete
npx -y openhood@latest history
npx -y openhood@latest history --export openhood-tests.json
npx -y openhood@latest history --delete

# read the car and share what worked (from npm: prints a link to a ready-made GitHub issue;
# in a clone: adds it to profiles/car-reports.json for a pull request)
npx -y openhood@latest record --profile generic-obd2 --port /dev/ttyUSB0 --make Volvo --model V70 --year 2003 \
  --adapter-model "Vgate iCar Pro 2S"
```

## The shared list of cars

`profiles/car-reports.json` is Openhood's growing knowledge of real cars: make, model, year, which
adapter and connection worked, and whether faults could be read. The website shows it when someone
picks the same car ("Read by 3 people (2002 to 2004), with an ELM327 adapter").

- `record` makes an entry after reading the car, including when it couldn't connect, since that's
  useful too. From npm it prints a link to a pre-filled GitHub issue; in a clone it adds the entry to
  the file, to send in as a pull request.
- People using the website get an "Add your car to the shared list" link after a read, which opens a
  pre-filled GitHub issue instead.
- Nothing personal goes in: no VIN, no fault codes. Makes and models must be in `profiles/names.ts`
  with the official spelling; `record` says so if a model is missing. Tests check every entry.

- `--port auto` finds the adapter: the one USB serial port, or paired Bluetooth adapter, plugged in. With
  none or several it lists the ports and stops; then give the path. `ports` marks the likely ones.
- Leave out `--port` to use the simulator, which is handy to try things first. Add `--elm can` or
  `--elm kline` to go through a simulated ELM327 adapter.
- The adapter is detected (ELM327 or KKL cable). Skip that with `--adapter elm327` or `--adapter kkl`.
- Add `--traffic` to see the raw conversation with the car afterwards.
- Bluetooth Low Energy adapters aren't supported here, only in the website. Paired classic Bluetooth
  adapters show up as serial ports.

## As an MCP server for coding agents

Any agent (Claude Code, Claude Desktop, Codex, Cursor): add a stdio MCP server running
`npx -y openhood@latest mcp`. For Claude Code:

```
claude mcp add openhood -- npx -y openhood@latest mcp
```

In a clone of the repository, Claude Code also picks it up from `.mcp.json` (the clone's own code):
start `claude` in the repo folder and approve the "openhood" server when asked.

Keep `@latest` in the command: without it npx keeps running whatever copy it found first (a global
install, its cache), however old. The server also asks the npm registry for the latest version number
when it starts (nothing else is sent; `--no-update-check` turns it off), and if a newer one is out,
`connect` tells the agent, so it can offer to switch. Offline at the car, there's simply no notice.

Add it **before** starting the agent: agents load MCP servers when a session starts, so one added in
the middle of a session only shows up in the next. The commands above work without it.

Between tool calls the server keeps the car's session open: on a K-line car (KWP2000) it reads one value
about once a second while the agent is busy elsewhere, since a Td5 and many other ECUs end the session
after a few quiet seconds. If the car drops it anyway, the next tool call connects again once by itself.
`traffic` leaves these keep-alive reads out; the live view shows them.

The agent gets these tools:

| Tool | What it does |
| --- | --- |
| `list_profiles`, `list_ports` | What it can connect with |
| `connect`, `disconnect` | A profile on a port, or the simulator |
| `read_faults` | Fault codes with plain explanations, urgency, readiness, optionally pending |
| `freeze_frame` | The snapshot saved with a fault |
| `read_live` | Every value once, or min, max and last over a few seconds |
| `request` | One raw read request, e.g. `21 09`, and the answers |
| `traffic` | The last lines of raw traffic |
| `list_checks`, `run_check`, `test_report` | Test the car step by step, shown on the live view, and make a test report ([testing-a-car.md](testing-a-car.md)) |
| `test_history` | Earlier test runs of the car, saved on this computer only |
| `clear_faults` | Clear codes, only with `confirm: true` after the person said yes |
| `explain_code` | A code in plain words, no car needed |

### Live view: watch the agent in your browser

Without an agent, `npx -y openhood@latest watch --profile <id> --port <port>` shows the same page: it opens it,
connects, reads the faults once and then the live values until you press Ctrl+C. If the car stops
answering it tries again every 5 seconds. It holds the port, so stop it before running other commands.

While the MCP server runs, it also shows what the agent reads at **http://127.0.0.1:4848/watch/**:
the dials and charts, the fault codes and the raw traffic, the way the website shows them. It opens in
your browser the first time the agent connects to a car (not when the server starts, since agents start
it with every session), and `connect` also hands the agent the link. The next free port is used if 4848
is taken.

- It shows what the agent reads: the dials move while it runs `read_live` with `seconds`, and
  slowly between tool calls from the keep-alive reads. "Lost the car" means the car stopped answering:
  press Reconnect, or the next read connects again.
- Openhood's test runs from the page too: the steps, what to do, Start, Stop, Skip. The agent sees the
  same results, and only one check runs at a time. Connecting again to the same profile and port keeps
  the checks done.
- Each test run is saved on this computer only, in `~/.openhood/test-history.json` (yours to read only),
  under the name given to `connect` as `car` (or `watch --car`) and the profile: findings and key
  readings, never a VIN. The page lists earlier runs under "Earlier tests". `history` lists, exports and
  deletes them; `mcp --no-history` or `watch --no-history` stops saving.
- "Refused to connect" in the browser means the MCP server isn't running: the page only exists while
  the agent's session has it. Start the agent, then ask it to connect.
- It is on this computer only (127.0.0.1) and read-only: the page can only run, skip and stop the
  test's checks and reconnect, never clear codes or send its own requests. The server answers only
  requests addressed to itself, and only its own page can send it commands.
- The page is the website's own build, shipped in the npm package. In a clone, run
  `npm run build:npm` once to build it.
- Keep it but don't open it by itself with `npx -y openhood@latest mcp --no-open`; turn it off with `--no-watch`.

## Safety

- **Read-only, enforced.** `request` only sends services that read (standard OBD-II modes and the
  KWP2000 read services, see `core/safety.ts`). Writing, security access, programming sessions and
  clearing are refused. Clearing has its own tool that needs a confirmation.
- Profile code is not limited by this: a reviewed profile may unlock its ECU in `connect`.
- `npm run openhood -- mcp --unsafe-allow-any-request` lifts the limit, only in a clone: the npm package refuses the flag, for maintainers working on
  something approved in an issue. Don't use it to modify a car.
- Test with the car parked. If you test while driving, someone else drives.
