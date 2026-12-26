// The held connection to a box, for a stand-in ssh (t2/28-box-ports): `ssh -f -N` leaves a process
// that answers `-O check|forward|cancel|exit` on its control socket, and carries each forward's
// connections to the socket that at-<box> names. Its command names the control socket, as ssh's.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
const [dir, ...args] = process.argv.slice(2);
const serving = args[0] === "--serve";
const ctl = args.find((a) => a.startsWith("ControlPath=")).slice("ControlPath=".length);
const box = path.basename(path.dirname(path.dirname(ctl)));
const THERE = "/var/lib/desolate/.desolate/state/daemon.sock";
if (serving) {
  // Nothing of a test outlives it: its folder goes with it.
  setInterval(() => fs.existsSync(dir) || process.exit(0), 1000);
  const forwards = new Map();
  const open = (socket) => {
    const far = net.connect(fs.readFileSync(path.join(dir, `at-${box}`), "utf8"));
    for (const [a, b] of [
      [socket, far],
      [far, socket],
    ])
      a.pipe(b).on("error", () => (a.destroy(), b.destroy()));
  };
  net
    .createServer((c) =>
      c.once("data", (asked) => {
        const { op, local } = JSON.parse(String(asked));
        const done = () => c.end(String(process.pid));
        if (op === "forward") {
          forwards.set(local, net.createServer(open).listen(local, done));
          return;
        }
        if (op === "cancel") forwards.get(local)?.close();
        done();
        if (op === "exit") {
          fs.rmSync(ctl, { force: true });
          setTimeout(() => process.exit(0), 20);
        }
      }),
    )
    .listen(ctl);
} else if (args.at(-1) === "true") {
  process.exit(0);
} else if (!args.includes("-O")) {
  spawn(process.execPath, [process.argv[1], dir, "--serve", "-o", `ControlPath=${ctl}`], {
    ...{ detached: true, stdio: "ignore" },
  }).unref();
  const wait = () => (fs.existsSync(ctl) ? process.exit(0) : setTimeout(wait, 5));
  wait();
} else {
  const spec = args[args.indexOf("-L") + 1] ?? "";
  const [local, there] = [spec.slice(0, spec.indexOf(":")), spec.slice(spec.indexOf(":") + 1)];
  if (args.includes("-L") && there !== THERE) {
    console.error(`asked for ${there}`);
    process.exit(255);
  }
  const c = net.connect(ctl, () =>
    c.write(JSON.stringify({ op: args[args.indexOf("-O") + 1], local })),
  );
  c.on("error", (e) => {
    const why = e.code === "ENOENT" ? "No such file or directory" : "Connection refused";
    console.error(`Control socket connect(${ctl}): ${why}`);
    process.exit(255);
  });
  c.on("data", (pid) => {
    console.error(`Master running (pid=${pid})`);
    process.exit(0);
  });
}
