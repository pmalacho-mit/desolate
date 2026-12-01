// Harness for the in-source tests of release/host/local-services.ts: the rules as the judge is
// handed them (read from a file, which the tests' own plain objects stand in for), this
// stack's ports, and what a read of a file under scratch/ gave, as plain values.
import type { Rules } from "../host/local-services.ts";
import { writeRules } from "../host/local-services.ts";
import { scratch } from "./shared-files.ts";

/** Plain `{ domain: { name: port } }` as the Maps a read of the file gives. */
export const rulesMap = (rules: Record<string, Record<string, number>>): Rules["all"] =>
  new Map(Object.entries(rules).map(([domain, names]) => [domain, new Map(Object.entries(names))]));

/** The rules as the daemon hands them to the judge: read when asked, `error` if the file
 *  could not be. */
export const rulesOf =
  (rules: Record<string, Record<string, number>>, error: string | null = null) =>
  (): Rules => ({ all: error ? new Map() : rulesMap(rules), error });

/** This stack's own ports, as the daemon hands them to the judge. */
export const portsOf = (ports: number[]) => (): ReadonlySet<number> => new Set(ports);

/** A set of ports, sorted. */
export const listOf = (ports: Set<number>) => [...ports].sort((a, b) => a - b);

/** What `read` (readRules) gives for `name` under scratch/, its Maps as plain objects. */
export const rulesIn = (read: (file: string) => Rules, name: string) => {
  const { all, error } = read(scratch(name));
  return {
    rules: Object.fromEntries([...all].map(([d, names]) => [d, Object.fromEntries(names)])),
    error,
  };
};

/** This stack's own ports as a set, as the daemon reads them at the moment it asks. */
export const setOfPorts = (ports: number[]): ReadonlySet<number> => new Set(ports);

/** host/daemon-client.ts, its daemon stood in for by the rules' one writer: `setLocal` writes
 *  as the daemon's op `local` does (no port of this stack's own in the way), and nothing else
 *  is changed. */
export const daemonWritesRules = async (importOriginal: () => Promise<object>) => ({
  ...(await importOriginal()),
  setLocal: async (domain: string, name: string | null, port: number | null) =>
    writeRules(domain, name, port, new Set(), () => {}),
});

const ended: string[] = [];
/** A stand-in for the daemon's ending of a domain's connections to a name: kept, in order. */
export const recordEnd = (domain: string, name: string) => void ended.push(`${domain} ${name}`);
/** Every end asked for so far in this test, "domain name". */
export const endsRecorded = () => [...ended];

/** host/daemon-client.ts, its daemon refusing every change to the rules, as it does while the
 *  rules file cannot be read. */
export const daemonRefusesRules = async (importOriginal: () => Promise<object>) => ({
  ...(await importOriginal()),
  setLocal: async () => {
    throw new Error("state/local-services.json is not JSON, so no rule is changed");
  },
});
