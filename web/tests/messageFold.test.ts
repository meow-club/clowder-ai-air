import assert from "node:assert/strict";
import test from "node:test";
import { messageFold } from "../src/lib/messageFold.ts";

test("only completed replies over the threshold need a toggle", () => {
  assert.equal(messageFold(340, true, false), "plain");
  assert.equal(messageFold(341, true, false), "collapsed");
  assert.equal(messageFold(800, false, false), "plain");
  assert.equal(messageFold(200, true, true, true), "plain");
});

test("fresh completion stays open and explicit choices take precedence", () => {
  assert.equal(messageFold(800, true, true), "expanded");
  assert.equal(messageFold(800, true, true, false), "collapsed");
  assert.equal(messageFold(800, true, false, true), "expanded");
});
