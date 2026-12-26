// A dev server for the tests of a box's ports (t2/28-box-ports): a page that says whose it is and
// opens a WebSocket to where it came from, a long answer, one that drips, and that WebSocket, which says back what
// it hears. `raw`: a server that speaks first, as a database does.
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
const [, , name, port, mode] = process.argv;
if (mode === "raw")
  net
    .createServer((s) => (s.on("error", () => {}), s.write(`raw ${name}\n`)))
    .listen(Number(port), "0.0.0.0");
else {
  const page = `<!doctype html><title>from ${name}</title><script>
const ws = new WebSocket("ws://" + location.host + "/ws");
ws.onopen = () => ws.send("heard"); ws.onmessage = (e) => (document.title += ": " + e.data);
</script>`;
  /** 40 small writes, 10 ms apart. */
  const drip = (res, i = 0) =>
    i === 40 ? res.end() : (res.write("."), setTimeout(drip, 10, res, i + 1));
  const server = http.createServer((req, res) =>
    req.url === "/drip"
      ? drip(res)
      : res.end(req.url === "/long" ? Buffer.alloc(2_000_000, "x") : page),
  );
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.on("error", () => {});
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let held = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      held = Buffer.concat([held, chunk]);
      // (Short words only, each a frame of its own.)
      while (held.length >= 6 && held.length >= 6 + (held[1] & 127)) {
        const long = held[1] & 127;
        const word = Buffer.from(held.subarray(6, 6 + long).map((b, i) => b ^ held[2 + (i % 4)]));
        if ((held[0] & 15) === 8) return void socket.end();
        socket.write(Buffer.concat([Buffer.from([0x81, long]), word]));
        held = held.subarray(6 + long);
      }
    });
  });
  server.listen(Number(port), "0.0.0.0");
}
