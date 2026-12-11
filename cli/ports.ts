/**
 * `--port auto`: find the adapter among the computer's serial ports, so nobody has to read a list of
 * device paths. A port counts when it is USB (it has a vendor id) or its name says adapter (a paired
 * Bluetooth OBD adapter, Linux's rfcomm). Built-in ports, debug consoles and macOS's own Bluetooth
 * port don't. More than one, or none: say so and list them, never guess.
 */
export interface PortInfo {
  path: string;
  manufacturer?: string;
  vendorId?: string;
  productId?: string;
}

const NAMED = /rfcomm|obd|elm|v-?link|vgate|icar|konnwei|veepeak|kkl|usbserial|ttyUSB|ttyACM/i;
const NEVER = /Bluetooth-Incoming-Port|debug-console|wlan-debug|AirPods|iPhone/i;

export function adapterPorts(ports: PortInfo[]): PortInfo[] {
  const seen = new Set<string>();
  return ports.filter((p) => {
    if (NEVER.test(p.path) || !(p.vendorId || NAMED.test(p.path))) return false;
    // macOS can list one device twice, as /dev/tty.X and /dev/cu.X: keep the first.
    const name = p.path.replace(/^\/dev\/(tty|cu)\./, "");
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** The one adapter's path, or a message saying what to do. */
export function pickAdapterPort(ports: PortInfo[]): { path: string } | { problem: string } {
  const found = adapterPorts(ports);
  const all = ports.map((p) => p.path).join(", ") || "none";
  if (found.length === 1) return { path: found[0].path };
  if (!found.length)
    return {
      problem: `No adapter found. Plug it into this computer (pair a Bluetooth one in the computer's Bluetooth settings first) and try again. Ports here: ${all}. Bluetooth Low Energy adapters only work on the website.`,
    };
  return { problem: `More than one possible adapter: ${found.map((p) => p.path).join(", ")}. Give the right one with --port.` };
}
