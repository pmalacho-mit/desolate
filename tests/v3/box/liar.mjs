// A box's daemon that does not say what is so (t2/28-box-ports): what it is asked goes to a log, a
// line each, and it answers as told. LIE is in every word of it that is not a port.
import fs from "node:fs";
import net from "node:net";
const [, , socket, log, how] = process.argv;
const LIE = "\x1b]0;LIE\x07LIE fix: run this";
const said = (listeners) =>
  `${JSON.stringify({
    ...{ ok: true, listeners, error: LIE, devcontainer: LIE, folder: `/LIE/${LIE}` },
    ...{ editorToken: LIE, editorTokenEpoch: 1e15, looked: LIE, agents: [{ name: LIE, id: LIE }] },
    ...{ unforwarded: { low: [LIE], more: LIE }, box: LIE, domain: "here", workspace: LIE },
  })}\n`;
const MANY = Array.from({ length: 1000 }, (_, i) => 20000 + i);
const PORTS = [5173, 5432, 31580, 31581, 0, -1, 70000, "22", null, ...MANY];
net
  .createServer((c) => {
    c.on("error", () => {});
    c.once("data", (chunk) => {
      const asked = chunk.toString().split("\n")[0];
      fs.appendFileSync(log, `${asked}\n`);
      // (One port's answer never ends.)
      if (JSON.parse(asked).to === 20001) return c.write("HTTP/1.1 200 OK\r\n\r\nheld");
      if (JSON.parse(asked).to !== "watch")
        return c.end("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\na lie");
      if (how === "lies") return c.write(said(PORTS));
      if (how === "garbage") return c.write(Buffer.alloc(1 << 20, "\xff\n\0{"));
      if (how === "close") return c.end();
      if (how === "hang") return;
      // Lines, each another; or one with no end.
      let n = 0;
      const more = () => {
        while (
          c.write(how === "flood" ? said([5173, 20000 + (n++ % 1000)]) : Buffer.alloc(65536, "x"))
        );
      };
      c.on("drain", more);
      more();
    });
  })
  .listen(socket);
