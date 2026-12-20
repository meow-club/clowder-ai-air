interface TickerOptions {
  clock?: Pick<Window, "setInterval" | "clearInterval">;
  document?: Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;
  matchMedia?: Window["matchMedia"];
}

type Indicator = Pick<SVGSVGElement, "isConnected"> & { style: Pick<CSSStyleDeclaration, "transform"> };

export function createWorkingTicker(opts: TickerOptions = {}) {
  const clock = opts.clock ?? window;
  const doc = opts.document ?? document;
  const motion = (opts.matchMedia ?? window.matchMedia.bind(window))("(prefers-reduced-motion: reduce)");
  const nodes = new Set<Indicator>();
  let timer: number | undefined;
  let step = 0;

  function paint(node: Indicator) {
    if (node.isConnected) node.style.transform = `rotate(${step * 60}deg)`;
  }

  function sync() {
    if (!nodes.size || doc.hidden || motion.matches) {
      if (timer !== undefined) clock.clearInterval(timer);
      timer = undefined;
      step = 0;
    } else if (timer === undefined) {
      timer = clock.setInterval(() => {
        step = (step + 1) % 6;
        nodes.forEach(paint);
      }, 150);
    }
    nodes.forEach(paint);
  }

  return (node: Indicator) => {
    nodes.add(node);
    if (nodes.size === 1) {
      doc.addEventListener("visibilitychange", sync);
      if (motion.addEventListener) motion.addEventListener("change", sync);
      else motion.addListener(sync);
      sync();
    } else {
      paint(node);
    }
    return () => {
      nodes.delete(node);
      node.style.transform = "";
      if (nodes.size) return;
      sync();
      doc.removeEventListener("visibilitychange", sync);
      if (motion.removeEventListener) motion.removeEventListener("change", sync);
      else motion.removeListener(sync);
    };
  };
}

let subscribe: ReturnType<typeof createWorkingTicker> | undefined;

export function subscribeWorkingTicker(el: SVGSVGElement) {
  subscribe ??= createWorkingTicker();
  return subscribe(el);
}
