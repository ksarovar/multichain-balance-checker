/* Background effects for both pages:
 *  - #net: a slowly drifting node network, blue at the top shading to green at the bottom,
 *          with signals running along links and links reaching to the pointer
 *  - pointer parallax for the background rings (CSS variables --mx / --my)
 * Pauses while the tab is hidden; drawn once and kept still with "reduce motion".
 * Purely decorative: it never touches the form or the results. */
"use strict";
(() => {
  const canvas = document.getElementById("net");
  // Decoration only: without canvas support, simply skip it.
  try { if (!canvas || !canvas.getContext("2d")) return; } catch { return; }
  const reduced = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const BLUE = [10, 156, 255], GREEN = [0, 255, 176];
  const tint = (t) => BLUE.map((b, i) => Math.round(b + (GREEN[i] - b) * Math.min(1, Math.max(0, t))));
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
  const LINK = 140, POINTER = 180;
  const pointer = { x: -1e4, y: -1e4 };
  let ctx, w, h, nodes = [], signals = [], raf = 0;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
    ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.min(90, Math.round((w * h) / 17000));
    nodes = Array.from({ length: count }, () => ({
      x: Math.random() * w, y: Math.random() * h,
      vx: (Math.random() - 0.5) * 0.26, vy: (Math.random() - 0.5) * 0.26,
      r: Math.random() < 0.12 ? 2.4 + Math.random() * 1.8 : 0.9 + Math.random() * 1.3,
      phase: Math.random() * Math.PI * 2,
    }));
    signals = [];
  }

  function frame(t) {
    ctx.clearRect(0, 0, w, h);
    if (!reduced) for (const n of nodes) {
      n.x += n.vx; n.y += n.vy;
      if (n.x < -20) n.x = w + 20; else if (n.x > w + 20) n.x = -20;
      if (n.y < -20) n.y = h + 20; else if (n.y > h + 20) n.y = -20;
    }
    ctx.lineWidth = 1;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
        if (d2 > LINK * LINK) continue;
        ctx.strokeStyle = rgba(tint((a.y + b.y) / 2 / h), (1 - Math.sqrt(d2) / LINK) * 0.32);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        if (!reduced && signals.length < 30 && Math.random() < 0.0008) signals.push({ a, b, p: 0 });
      }
      const px = a.x - pointer.x, py = a.y - pointer.y, pd = Math.sqrt(px * px + py * py);
      if (pd < POINTER) {
        ctx.strokeStyle = rgba(tint(a.y / h), (1 - pd / POINTER) * 0.5);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(pointer.x, pointer.y); ctx.stroke();
      }
    }
    for (const n of nodes) {
      const c = tint(n.y / h), pulse = 0.55 + 0.45 * Math.sin(t / 900 + n.phase);
      ctx.fillStyle = rgba(c, 0.45 + 0.4 * pulse);
      ctx.beginPath(); ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2); ctx.fill();
      if (n.r > 2.3) {
        ctx.fillStyle = rgba(c, 0.07 * pulse);
        ctx.beginPath(); ctx.arc(n.x, n.y, n.r * 5, 0, Math.PI * 2); ctx.fill();
      }
    }
    for (let k = signals.length - 1; k >= 0; k--) {
      const s = signals[k];
      s.p += 0.018;
      if (s.p >= 1) { signals.splice(k, 1); continue; }
      const x = s.a.x + (s.b.x - s.a.x) * s.p, y = s.a.y + (s.b.y - s.a.y) * s.p, c = tint(y / h);
      ctx.fillStyle = rgba(c, 0.95); ctx.shadowColor = rgba(c, 1); ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.arc(x, y, 1.7, 0, Math.PI * 2); ctx.fill();
      ctx.shadowBlur = 0;
    }
  }

  function loop(t) { frame(t); raf = requestAnimationFrame(loop); }
  function start() { if (!reduced && !raf) raf = requestAnimationFrame(loop); }
  function stop() { cancelAnimationFrame(raf); raf = 0; }

  let timer;
  addEventListener("resize", () => { clearTimeout(timer); timer = setTimeout(() => { resize(); frame(0); }, 150); });
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));
  const root = document.documentElement;
  addEventListener("pointermove", (e) => {
    pointer.x = e.clientX; pointer.y = e.clientY;
    if (!reduced) {
      root.style.setProperty("--mx", ((e.clientX / innerWidth) * 2 - 1).toFixed(3));
      root.style.setProperty("--my", ((e.clientY / innerHeight) * 2 - 1).toFixed(3));
    }
  });
  document.addEventListener("pointerleave", () => { pointer.x = pointer.y = -1e4; });

  resize();
  frame(0);
  start();
})();
