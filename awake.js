// Browsers stop drawing a page that is hidden or covered by another window, and the game stops with it. For a player in an online
// game that would freeze everybody else, so while one is running a worker's clock takes over from the screen's.
(() => {
  "use strict";
  const real = window.requestAnimationFrame.bind(window), realCancel = window.cancelAnimationFrame.bind(window);
  const waiting = new Map();
  let drawn = 0, count = 0, asked = 0, clock = null;             // drawn: when the screen last asked for a picture
  const tick = t => {
    const now = [...waiting.values()];
    waiting.clear();
    for (const f of now) try { f(t); } catch (e) { console.error(e); }
  };
  const ask = () => { if (!asked) asked = real(t => { asked = 0; drawn = performance.now(); tick(t); }); };
  window.requestAnimationFrame = f => { waiting.set(++count, f); ask(); return count; };
  window.cancelAnimationFrame = id => { waiting.delete(id); if (!waiting.size && asked) { realCancel(asked); asked = 0; } };
  const busy = () => !!(window.SumoLink && window.SumoLink.busy());
  try { clock = new Worker(URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 16)"], { type: "text/javascript" }))); } catch { return; }
  clock.onmessage = () => {
    const stalled = document.visibilityState === "hidden" || performance.now() - drawn > 500;
    if (stalled && waiting.size && busy()) tick(performance.now());
  };
})();
