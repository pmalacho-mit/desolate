// Harness for the in-source tests of release/shared/exec.ts.
import { frame, unframe } from "../shared/exec.ts";

/** Three frames, their bytes handed over `cut` at a time: what was heard. */
export const framesHeard = (cut: number) => {
  const all = Buffer.concat([frame(4, "one"), frame(5), frame(4, "three")]);
  const heard: [number, string][] = [];
  const take = unframe((what, body) => void heard.push([what, body.toString()]));
  for (let at = 0; at < all.length; at += cut) take(all.subarray(at, at + cut));
  return heard;
};

/** The head of a frame that says its body is `length` bytes, and no body. */
export const hearsLength = (length: number) => {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(length, 1);
  unframe(() => {})(head);
};
