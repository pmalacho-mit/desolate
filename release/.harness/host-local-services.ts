// Harness for the in-source tests of release/host/local-services.ts: the rules as the judge is
// handed them (read from a file, which the tests' own plain objects stand in for), this
// stack's ports, and what a read of a file under scratch/ gave, as plain values.
import type { Rules } from "../host/local-services.ts";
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
