// Loaded into the Mac's side when its box is on the same machine (t2/28-box-ports): a port of a
// workspace's that the daemon takes on 127.0.0.1 it takes on 127.0.0.2, where the box's own daemon,
// which has the same port on 127.0.0.1, is not in its way; and on 127.0.0.3 for ::1.
import net from "node:net";
const listen = net.Server.prototype.listen;
const OTHERS = { "127.0.0.1": "127.0.0.2", "::1": "127.0.0.3" };
net.Server.prototype.listen = function (at, ...rest) {
  const theirs = at?.port === 5173 || at?.port === 5432 || (at?.port >= 20000 && at?.port < 21000);
  if (!theirs || !OTHERS[at.host]) return listen.call(this, at, ...rest);
  return listen.call(this, { ...at, host: OTHERS[at.host], ipv6Only: false }, ...rest);
};
