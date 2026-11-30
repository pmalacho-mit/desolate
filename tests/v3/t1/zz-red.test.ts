// Temporary: shows that the pull request check goes red when T1 does. Removed before merge.
import assert from "node:assert/strict";
import { test } from "node:test";

test("the check is red when a test fails", () => {
  assert.equal(1, 2);
});
