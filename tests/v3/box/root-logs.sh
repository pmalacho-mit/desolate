#!/bin/bash
# What a box's root VM says of its domains' secrets proxies: their logs, and what listens. (Every
# value there is made up: move.sh.)
sudo -u desolate env HOME=/var/lib/desolate PATH=/usr/local/lib/desolate/node/bin:/usr/local/bin:/usr/bin:/bin \
  node --disable-warning=ExperimentalWarning --input-type=module -e '
const { backend, ROOT_VM } = await import("/srv/desolate/release/host/stack.ts");
const look = "tail -n 40 /var/lib/desolate/proxy/logs/*; ps -eo pid,ppid,user:20,etimes,args | grep [m]itmdump | cut -c1-200; ss -ltn";
const r = await backend().exec(ROOT_VM, ["bash", "-c", look], { root: true, timeoutMs: 30_000 });
console.log(r.stdout, r.stderr);
' || true
