import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  VISUAL_RESOURCE_TIMEOUT_MS,
  buildVisualBridgeScript,
  formatVisualResourceNotice,
  parseVisualResourceNotice,
  type VisualResourceNotice,
} from "../src/components/markdown/htmlVisualFallback.ts";

type Listener = (ev?: any) => void;

function makeElement(tag: string, attrs: Record<string, string> = {}) {
  const listeners: Record<string, Listener[]> = {};
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ||= []).push(fn);
    },
    dispatch(type: string, ev: any = {}) {
      for (const fn of [...(listeners[type] ?? [])]) fn(ev);
    },
    querySelectorAll() {
      return [];
    },
  };
}

function createHarness(initialOnline: boolean) {
  const posted: Array<{ msg: any; target: string }> = [];
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimerId = 1;
  const elements: any[] = [];
  const docListeners: Record<string, Listener[]> = {};
  const winListeners: Record<string, Listener[]> = {};
  const themeEl = { textContent: "orig" };

  const document: any = {
    nodeType: 9,
    body: null,
    addEventListener(type: string, fn: Listener) {
      (docListeners[type] ||= []).push(fn);
    },
    getElementById(id: string) {
      return id === "clowder-theme-vars" ? themeEl : null;
    },
    querySelectorAll() {
      return elements.filter((el) => {
        if (el.tagName === "SCRIPT" && el.getAttribute("src") !== null) return true;
        if (el.tagName === "LINK" && el.getAttribute("rel") !== null) return true;
        return false;
      });
    },
  };
  const parent = {
    postMessage(msg: any, target: string) {
      posted.push({ msg, target });
    },
  };
  const win: any = {
    parent,
    addEventListener(type: string, fn: Listener) {
      (winListeners[type] ||= []).push(fn);
    },
  };
  const navigator = { onLine: initialOnline };
  let observerCallback: ((records: any[]) => void) | null = null;

  const sandbox: Record<string, any> = {
    window: win,
    document,
    navigator,
    console,
    setTimeout(fn: () => void, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    MutationObserver: class {
      constructor(cb: (records: any[]) => void) {
        observerCallback = cb;
      }
      observe() {}
    },
  };

  vm.runInNewContext(buildVisualBridgeScript("frame-1"), sandbox, { timeout: 1000 });

  return {
    posted,
    timers,
    document,
    win,
    parent,
    themeEl,
    setOnline(online: boolean) {
      navigator.onLine = online;
    },
    addElement(el: any) {
      elements.push(el);
      observerCallback?.([{ addedNodes: [el] }]);
    },
    emitWindow(type: string, ev?: any) {
      for (const fn of [...(winListeners[type] ?? [])]) fn(ev);
    },
    emitDocument(type: string, ev?: any) {
      for (const fn of [...(docListeners[type] ?? [])]) fn(ev);
    },
    fireTimers() {
      for (const [id, timer] of [...timers.entries()]) {
        timers.delete(id);
        timer.fn();
      }
    },
    resourceMessages() {
      return posted.filter((p) => p.msg?.type === "resource").map((p) => p.msg);
    },
  };
}

test("prelude bridge keeps clowder bridge ids and only accepts theme updates from parent", () => {
  const harness = createHarness(true);

  harness.emitWindow("message", {
    source: {},
    data: { __clowderTheme: true, css: "evil-theme" },
  });
  assert.equal(harness.themeEl.textContent, "orig");

  harness.emitWindow("message", {
    source: harness.parent,
    data: { __clowderTheme: true, css: ".ok {}" },
  });
  assert.equal(harness.themeEl.textContent, ".ok {}");

  harness.win.clowder.fill("hello");
  harness.win.clowder.send("go");
  const bridgePosts = harness.posted.map((p) => ({
    __clowderVisual: p.msg.__clowderVisual,
    id: p.msg.id,
    type: p.msg.type,
    text: p.msg.text,
  }));
  assert.deepEqual(bridgePosts, [
    { __clowderVisual: true, id: "frame-1", type: "fill", text: "hello" },
    { __clowderVisual: true, id: "frame-1", type: "send", text: "go" },
  ]);
  assert.ok(harness.posted.every((p) => p.target === "*"));
});

test("static inline-only HTML never triggers a resource warning, even offline", () => {
  const harness = createHarness(false);
  harness.addElement(makeElement("script"));
  harness.addElement(makeElement("link", { rel: "icon", href: "https://example.com/fav.ico" }));
  harness.addElement(
    makeElement("script", { type: "text/template", src: "https://example.com/tpl.js" }),
  );

  assert.equal(harness.timers.size, 0);
  harness.fireTimers();
  harness.emitWindow("error", {
    target: makeElement("img", { src: "https://example.com/static.png" }),
  });
  assert.deepEqual(harness.resourceMessages(), []);
});

test("external script load clears the timeout and failures report failed/offline", () => {
  const harness = createHarness(true);
  const script = makeElement("script", { src: "https://cdn.jsdelivr.net/npm/app.js" });
  harness.addElement(script);
  assert.equal(harness.timers.size, 1);
  assert.equal([...harness.timers.values()][0].delay, VISUAL_RESOURCE_TIMEOUT_MS);

  script.dispatch("load");
  assert.equal(harness.timers.size, 0);
  assert.deepEqual(harness.resourceMessages(), []);

  const style = makeElement("link", {
    rel: "stylesheet",
    href: "https://fonts.googleapis.com/css2?family=Noto+Sans+SC",
  });
  harness.addElement(style);
  style.dispatch("error");

  const messages = harness.resourceMessages();
  assert.equal(messages.length, 1);
  const msg = messages[0];
  assert.equal(msg.__clowderVisual, true);
  assert.equal(msg.id, "frame-1");
  assert.equal(msg.status, "failed");
  assert.equal(msg.kind, "style");
  assert.deepEqual(parseVisualResourceNotice(msg, "frame-1"), {
    status: "failed",
    kind: "style",
  });
  assert.equal(parseVisualResourceNotice(msg, "other-frame"), null);

  const offlineHarness = createHarness(false);
  const offlineScript = makeElement("script", { src: "https://unpkg.com/x.js" });
  offlineHarness.addElement(offlineScript);
  offlineScript.dispatch("error");
  assert.deepEqual(offlineHarness.resourceMessages().map((m) => [m.status, m.kind]), [
    ["offline", "script"],
  ]);
});

test("pending external resources time out and CSP-blocked resources report blocked", () => {
  const harness = createHarness(true);
  harness.addElement(makeElement("style"));
  harness.addElement(makeElement("script", { src: "https://cdnjs.cloudflare.com/ajax/libs/x.js" }));
  assert.equal(harness.timers.size, 1);
  harness.fireTimers();
  const timeoutMessages = harness.resourceMessages();
  assert.equal(timeoutMessages.length, 1);
  assert.equal(timeoutMessages[0].status, "timeout");
  assert.equal(timeoutMessages[0].kind, "script");
  assert.deepEqual(parseVisualResourceNotice(timeoutMessages[0], "frame-1"), {
    status: "timeout",
    kind: "script",
  });

  const blockedScript = createHarness(true);
  blockedScript.emitDocument("securitypolicyviolation", { effectiveDirective: "script-src-elem" });
  assert.deepEqual(blockedScript.resourceMessages().map((m) => [m.status, m.kind]), [
    ["blocked", "script"],
  ]);

  const blockedStyle = createHarness(true);
  blockedStyle.emitWindow("securitypolicyviolation", { violatedDirective: "style-src-elem" });
  assert.deepEqual(blockedStyle.resourceMessages().map((m) => [m.status, m.kind]), [
    ["blocked", "style"],
  ]);

  const unrelatedViolation = createHarness(true);
  unrelatedViolation.emitDocument("securitypolicyviolation", { effectiveDirective: "connect-src" });
  assert.deepEqual(unrelatedViolation.resourceMessages(), []);
});

test("parseVisualResourceNotice validates shape/id and formatVisualResourceNotice copy", () => {
  assert.equal(parseVisualResourceNotice(null, "frame-1"), null);
  assert.equal(parseVisualResourceNotice({}, "frame-1"), null);
  assert.equal(
    parseVisualResourceNotice(
      { __clowderVisual: true, id: "frame-1", type: "fill", kind: "script", status: "failed" },
      "frame-1",
    ),
    null,
  );
  assert.equal(
    parseVisualResourceNotice(
      { __clowderVisual: true, id: "frame-1", type: "resource", kind: "image", status: "failed" },
      "frame-1",
    ),
    null,
  );
  assert.equal(
    parseVisualResourceNotice(
      { __clowderVisual: true, id: "frame-1", type: "resource", kind: "script", status: "weird" },
      "frame-1",
    ),
    null,
  );

  const cases: Array<[VisualResourceNotice, string]> = [
    [
      { status: "offline", kind: "script" },
      "当前处于离线状态，外部脚本未能加载，预览可能不完整。",
    ],
    [{ status: "failed", kind: "style" }, "外部样式加载失败，预览可能不完整。"],
    [{ status: "blocked", kind: "script" }, "外部脚本被安全策略拦截，预览可能不完整。"],
    [{ status: "timeout", kind: "style" }, "外部样式加载超时，预览可能不完整。"],
  ];
  for (const [notice, expected] of cases) {
    assert.equal(formatVisualResourceNotice(notice), expected);
  }
});
