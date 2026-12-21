# T1 (run by tests/v3/t1/proxy.test.ts): the add-on's streams, without mitmproxy. A value or a
# placeholder cut at any place between two chunks is still seen whole; a request body that
# names a secret past the bound is refused, and one held whole gets its value. And a request
# held whole, through the add-on's own request hook: a switched-off secret's name passes.
import os, sys, types

stub = types.ModuleType("mitmproxy")
stub.http = types.ModuleType("mitmproxy.http")
stub.http.HTTPFlow = object
stub.http.Response = types.SimpleNamespace(make=lambda code, body, headers: (code, body))
sys.modules["mitmproxy"], sys.modules["mitmproxy.http"] = stub, stub.http
sys.path.insert(0, sys.argv[1])
import secrets_addon as a  # noqa: E402

VALUE, NAME = "s3cr3t-value-0f9e8d7c", "MYAPP-API-KEY"
body = b"x" * 50 + VALUE.encode() + b"y" * 50
want = body.replace(VALUE.encode(), NAME.encode())
for cut in range(len(body) + 1):
    for parts in ([body[:cut], body[cut:]], [body[:cut], b"", body[cut:]]):
        s = a.Scrub([(VALUE, NAME)])
        out = b"".join(b"".join(s(p)) for p in parts if p) + b"".join(s(b""))
        assert out == want, (cut, out)
# control: the value is there to be taken out
assert VALUE.encode() in body

import gzip, zlib
packed = gzip.compress(body * 100)
s = a.Scrub([(VALUE, NAME)], "gzip")
out = b"".join(b"".join(s(packed[i:i + 7])) for i in range(0, len(packed), 7)) + b"".join(s(b""))
assert out == want * 100, "a gzip body is undone and scrubbed"

def watch(chunks, bound, holding, rule):
    refused, put = [], []
    w = a.Watch([NAME], rule, lambda data, names: (put.append(names), data.replace(NAME.encode(), VALUE.encode()))[1],
                lambda reason, names: refused.append(reason), bound, holding, "acme")
    out = b"".join(b"".join(w(c)) for c in chunks if c) + b"".join(w(b""))
    return out, refused, put

named = b"a" * 30 + NAME.encode() + b"b" * 30
for cut in range(len(named) + 1):
    # streamed (fixed length, over the bound): a name that would be put in is refused, masked
    out, refused, _ = watch([named[:cut], named[cut:]], 10, False, lambda n: "hold")
    assert refused and NAME.encode() not in out and len(out) == len(named), (cut, out)
    # held whole (no fixed length, under the bound): the value is put in
    out, refused, put = watch([named[:cut], named[cut:]], 1000, True, lambda n: "hold")
    assert not refused and out == named.replace(NAME.encode(), VALUE.encode()), (cut, out)
    # a placeholder toward a host its secret does not name: passed as it is
    out, refused, _ = watch([named[:cut], named[cut:]], 10, False, lambda n: None)
    assert not refused and out == named, cut
# held, then over the bound: streams from the start, the held part first, and refuses a name
out, refused, _ = watch([b"z" * 8, b"z" * 8, named], 12, True, lambda n: "hold")
assert refused and out.startswith(b"z" * 16) and NAME.encode() not in out
# control: under the bound the same body is held and gets its value
out, refused, _ = watch([b"z" * 8, b"z" * 8, named], 1000, True, lambda n: "hold")
assert not refused and VALUE.encode() in out
# a body that names nothing streams whole, at any bound
out, refused, _ = watch([b"q" * 100, b"r" * 100], 10, True, lambda n: "hold")
assert not refused and out == b"q" * 100 + b"r" * 100
# An empty chunk in the middle of a body of fixed length (an empty HTTP/2 DATA frame) is not
# its end: a value cut there is still taken out whole.
s = a.Scrub([(VALUE, NAME)], "", len(body))
out = b"".join(b"".join(s(p)) for p in (body[:60], b"", body[60:], b""))
assert out == want, out
# control: without a fixed length the empty chunk is taken for the end, and the cut value goes
s = a.Scrub([(VALUE, NAME)], "", None)
out = b"".join(b"".join(s(p)) for p in (body[:60], b"", body[60:], b""))
assert out != want
# the same for a request body: an empty chunk does not end what is held
out, refused, put = [], [], []
w = a.Watch([NAME], lambda n: "hold", lambda d, n: d.replace(NAME.encode(), VALUE.encode()),
            lambda r, n: refused.append(r), 1000, True, "acme", size=len(named))
out = b"".join(b"".join(w(c)) for c in (named[:40], b"", named[40:], b""))
assert not refused and out == named.replace(NAME.encode(), VALUE.encode()), out

# A body that undoes to more than the bound is refused, not undone: a few KiB of gzip of zeros
# stand for many MiB.
bomb = gzip.compress(b"\0" * (64 * 1024 * 1024))
assert len(bomb) < 128 * 1024
try:
    a.decoded(bomb, "gzip", 8 * 1024 * 1024)
    raise AssertionError("a body undone past the bound was undone")
except ValueError as error:
    assert "over the 8 MiB" in str(error), error
assert len(a.decoded(bomb, "gzip", 64 * 1024 * 1024)) == 64 * 1024 * 1024, "control: under it, whole"
s = a.Scrub([(VALUE, NAME)], "gzip", None, 8 * 1024 * 1024)
assert s(bomb) == [] and s.failed, "streamed, it is withheld"
# deflate without its zlib header (what some servers send) is undone too
raw = zlib.compressobj(wbits=-15)
assert a.decoded(raw.compress(body) + raw.flush(), "deflate", 1 << 20) == body

# A request held whole, through the add-on's request hook, against a settings file.
import json, tempfile, time


class Headers:
    def __init__(self, pairs):
        self.pairs = list(pairs)

    def get_all(self, key):
        return [v for k, v in self.pairs if k.lower() == key]

    def get(self, key, default=""):
        return (self.get_all(key) or [default])[0]

    def items(self, multi=False):
        return list(self.pairs)

    def __setitem__(self, key, value):
        self.pairs = [(k, v) for k, v in self.pairs if k.lower() != key.lower()] + [(key, value)]


def held(addon, host, header):
    request = types.SimpleNamespace(
        method="GET", path="/v1", url=f"https://{host}/v1", host="93.184.216.34", authority="",
        raw_content=b"", headers=Headers([("host", host), ("authorization", header)]))
    flow = types.SimpleNamespace(request=request, response=None, metadata={},
                                 client_conn=types.SimpleNamespace(id=host, sni=host), server_conn=None)
    addon.tunnels[host] = {"workspace": "w1", "host": host}
    addon._request(flow)
    return flow


home = tempfile.mkdtemp()
a.SETTINGS_PATH = os.path.join(home, "secrets.json")
entry = lambda value, **switch: {"value": value, "hosts": ["api.example.test"], "headers": ["authorization"], **switch}
with open(a.SETTINGS_PATH, "w") as handle:
    json.dump({"domain": "acme", "secrets": {
        "MYAPP-API-KEY": entry(VALUE, off=True),
        "MYAPP-TOKEN-TWO": entry("value-two-5a4b3c"),
        "MYAPP-EXPIRED-KEY": entry("value-expired-9d8e", until=time.time() - 5),
        "MYAPP-LATER-KEY": entry("value-later-1f2e", until=time.time() + 3600)}}, handle)
addon = a.DesolateSecrets()
audited = []
addon.audit = lambda flow, verdict, host, secrets=(), reason=None: audited.append((verdict, sorted(secrets), reason))
# Off, or past its `until`: the name goes on as it is, never the value, and is audited so.
for name in ("MYAPP-API-KEY", "MYAPP-EXPIRED-KEY"):
    audited.clear()
    flow = held(addon, "api.example.test", f"Bearer {name}")
    assert flow.response is None, (name, flow.response)
    assert flow.request.headers.get("authorization") == f"Bearer {name}", flow.request.headers.pairs
    assert audited == [("passed", [name], "its secret is switched off; passed unsubstituted")], audited
# control: on, and on for a while, the same request gets the value
for name, value in (("MYAPP-TOKEN-TWO", "value-two-5a4b3c"), ("MYAPP-LATER-KEY", "value-later-1f2e")):
    audited.clear()
    flow = held(addon, "api.example.test", f"Bearer {name}")
    assert flow.response is None and flow.request.headers.get("authorization") == f"Bearer {value}"
    assert audited == [("substituted", [name], None)], audited
# A name toward a host its secret does not name is still audited as that, off or on.
audited.clear()
flow = held(addon, "other.example.test", "Bearer MYAPP-API-KEY MYAPP-TOKEN-TWO")
assert flow.response is None and flow.request.headers.get("authorization") == "Bearer MYAPP-API-KEY MYAPP-TOKEN-TWO"
assert [v for v, _, _ in audited] == ["leak-suspect"] and audited[0][1] == ["MYAPP-API-KEY", "MYAPP-TOKEN-TWO"], audited
# A streamed body's rule: an off name goes as it is (None); an on one is put in where held.
flow = held(addon, "api.example.test", "")
assert addon._verdict(flow, "api.example.test", {"MYAPP-API-KEY"}) == (None, set(), {"MYAPP-API-KEY"})
assert addon._verdict(flow, "api.example.test", {"MYAPP-TOKEN-TWO"}) == (None, {"MYAPP-TOKEN-TWO"}, set())
# A streamed body is audited at its end: an off name whose secret a reload removed meanwhile is
# still `passed`; the control, a name toward a host its secret does not name, `leak-suspect`.
for name, host, verdict in (("MYAPP-API-KEY", "api.example.test", "passed"),
                            ("MYAPP-TOKEN-TWO", "other.example.test", "leak-suspect")):
    flow = held(addon, host, "")
    _, _, passed = addon._verdict(flow, host, {name})
    kept = addon.secrets.pop(name)
    audited.clear()
    addon._audit_done(flow, host, set(), passed)
    addon.secrets[name] = kept
    assert [v for v, _, _ in audited] == [verdict], (name, audited)
print("ok")
