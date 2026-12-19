import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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

import { lastHumanIndex, isSettled } from "../src/lib/messageFold.ts";
import { focusWindow } from "../src/lib/historyWindow.ts";

test("redirected search expands history before consuming the focus request", () => {
  const items = Array.from({ length: 90 }, (_, i) => ({ kind: "message" as const, message: { id: String(i) } }));
  const redirects = new Map([["work", "4"]]);
  const first = focusWindow(items, 40, "work", redirects);
  assert.equal(first.target, "4");
  assert.ok(first.expandTo && first.expandTo >= 86);
  assert.deepEqual(focusWindow(items, first.expandTo, "work", redirects), { target: "4", expandTo: null });
});

test("parallel agents and private groups leave a fresh reply open until the next human turn", () => {
  const human = { kind: "message", message: { senderType: "user" } };
  const agent = { kind: "message", message: { senderType: "agent" } };
  const items = [human, agent, agent, { kind: "dm_group" }];
  assert.equal(messageFold(800, true, 1 > lastHumanIndex(items)), "expanded");
  assert.equal(messageFold(800, true, 1 > lastHumanIndex([...items, human])), "collapsed");
});

test("interrupted and failed long replies fold while active replies stay visible", () => {
  assert.equal(messageFold(800, isSettled("interrupted"), false), "collapsed");
  assert.equal(messageFold(800, isSettled("error"), false), "collapsed");
  assert.equal(messageFold(800, isSettled("streaming"), false), "plain");
});

test("agent actions live in bottom footer and fold toggle uses fade-edge expand + footer collapse", () => {
  const rowSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/components/ChatTimelineRow.tsx"),
    "utf8",
  );
  const bodySrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/components/CollapsibleMessageBody.tsx"),
    "utf8",
  );
  const paneCss = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/components/ChatPane.css"),
    "utf8",
  );

  assert.doesNotMatch(rowSrc, /msg-agent-head-right/);
  assert.match(rowSrc, /className="msg-footer-actions"/);
  assert.match(rowSrc, /footerSlot=\{/);

  const copyIdx = rowSrc.indexOf('onClick={() => onCopyContent(m.id, m.content)}');
  const branchIdx = rowSrc.indexOf('onClick={() => onSpawnFromMessage(m)}', copyIdx);
  const infoIdx = rowSrc.indexOf('className="msg-info-wrap"', copyIdx);
  assert.ok(copyIdx > 0 && branchIdx > copyIdx && infoIdx > branchIdx);

  assert.match(bodySrc, /className="reply-fade-zone"/);
  assert.match(bodySrc, /className="reply-fade-pill"/);
  assert.match(bodySrc, /className="msg-footer"/);
  assert.match(bodySrc, /className="reply-collapse-btn"/);

  const infoPopMatch = paneCss.match(/\.msg-info-pop\s*\{[^}]+\}/);
  assert.ok(infoPopMatch && /left:\s*0;/.test(infoPopMatch[0]));
  assert.ok(!/right:\s*0;/.test(infoPopMatch[0]));
});
