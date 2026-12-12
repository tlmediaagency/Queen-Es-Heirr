/* Christmas snow (home page only). Flakes fall at different sizes and speeds, bounce off mouse/touch points,
   and pile up on buttons and the holiday photo frame. Switches itself off after Jan 31, 2027 (Central) and for
   visitors who prefer reduced motion. Delete this file and its <script> tag in index.html after the season. */
(function () {
  "use strict";
  var END = Date.UTC(2027, 1, 1, 6, 0, 0); // after Jan 31, 2027 (Central)
  if (Date.now() >= END) return;
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  var cv = document.createElement("canvas");
  cv.setAttribute("aria-hidden", "true");
  cv.style.cssText = "position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:40";
  document.body.appendChild(cv);
  var ctx = cv.getContext("2d");
  if (!ctx) return;

  var W = 0, H = 0, dpr = 1;
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth; H = window.innerHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  resize();
  window.addEventListener("resize", resize);

  var small = W < 700;
  var COUNT = small ? 55 : 110;
  var COL = 6;            // pile column width in px
  var MAXH = 11;          // tallest pile in px
  var RADIUS = 80;        // pointer push radius
  var flakes = [];

  function spawn(f, anywhere) {
    f.r = 1.2 + Math.random() * Math.random() * 3.6;       // mostly small, a few big
    f.vy = 22 + f.r * 15 + Math.random() * 14;              // bigger flakes fall faster
    f.x = Math.random() * W;
    f.y = anywhere ? Math.random() * H : -10 - Math.random() * 60;
    f.ph = Math.random() * 6.28; f.sw = 8 + Math.random() * 18; f.fr = 0.6 + Math.random() * 1.1;
    f.bx = 0; f.by = 0;                                     // bounce velocity (decays)
    f.a = 0.55 + f.r / 8;
    return f;
  }
  for (var i = 0; i < COUNT; i++) flakes.push(spawn({}, true));

  // Pointer and touch points that flakes bounce off.
  var pts = {};
  function setPt(e) { pts[e.pointerId] = { x: e.clientX, y: e.clientY }; }
  window.addEventListener("pointermove", setPt, { passive: true });
  window.addEventListener("pointerdown", setPt, { passive: true });
  function dropPt(e) { delete pts[e.pointerId]; }
  window.addEventListener("pointerup", dropPt, { passive: true });
  window.addEventListener("pointercancel", dropPt, { passive: true });
  document.addEventListener("pointerleave", function () { pts = {}; });
  document.addEventListener("mouseleave", function () { pts = {}; });

  // Things snow can sit on. Each gets a row of pile heights.
  var SEL = ".btn, button.btn, .holiday-flex figure";
  var targets = [];
  function refreshTargets() {
    var els = document.querySelectorAll(SEL), keep = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i], t = null;
      for (var j = 0; j < targets.length; j++) if (targets[j].el === el) { t = targets[j]; break; }
      if (!t) t = { el: el, h: [] };
      keep.push(t);
    }
    targets = keep;
  }
  refreshTargets();
  window.addEventListener("load", refreshTargets);

  function topCovered(x, y, el) {
    var hit = document.elementFromPoint(x, y);
    return !(hit && (hit === el || el.contains(hit) || hit.contains(el)));
  }

  var done = false;
  var last = performance.now(), t0 = last, frame = 0;
  function step(now) {
    if (done) return;
    var dt = Math.min((now - last) / 1000, 0.05); last = now; frame++;
    var time = (now - t0) / 1000;
    ctx.clearRect(0, 0, W, H);

    // Measure targets once per frame.
    var rects = [];
    for (var k = 0; k < targets.length; k++) {
      var tg = targets[k], r = tg.el.getBoundingClientRect();
      if (r.width < 4 || r.bottom < 0 || r.top > H) { rects.push(null); continue; }
      var n = Math.max(1, Math.ceil(r.width / COL));
      while (tg.h.length < n) tg.h.push(0);
      tg.h.length = n;
      rects.push(r);
      // Pile slowly melts; a finger or the mouse brushes it away.
      for (var c = 0; c < n; c++) {
        if (tg.h[c] > 0) tg.h[c] = Math.max(0, tg.h[c] - dt * 0.07);
        for (var id in pts) {
          var p = pts[id], cx = r.left + c * COL + COL / 2;
          if (Math.abs(p.x - cx) < 26 && p.y > r.top - MAXH - 28 && p.y < r.top + 20 && tg.h[c] > 0) tg.h[c] = Math.max(0, tg.h[c] - dt * 18);
        }
      }
    }

    ctx.fillStyle = "#fff"; ctx.strokeStyle = "rgba(95,130,170,0.55)"; ctx.lineWidth = 0.9;
    for (var i = 0; i < flakes.length; i++) {
      var f = flakes[i], py = f.y;

      // Push away from pointers (they bounce off like a ball).
      for (var id2 in pts) {
        var q = pts[id2], dx = f.x - q.x, dy = f.y - q.y, d2 = dx * dx + dy * dy;
        if (d2 < RADIUS * RADIUS) {
          var d = Math.sqrt(d2) || 1, s = (1 - d / RADIUS) * 520;
          f.bx += (dx / d) * s * dt * 6; f.by += (dy / d) * s * dt * 6 - 20 * dt;
        }
      }
      var damp = Math.exp(-2.2 * dt);
      f.bx *= damp; f.by *= damp;

      f.x += (Math.sin(time * f.fr + f.ph) * f.sw + 6) * dt + f.bx * dt;
      f.y += f.vy * dt + f.by * dt;

      // Landing on a button or frame: build the pile; bounce if the pile is already tall there.
      if (f.y > py) {
        for (var m = 0; m < targets.length; m++) {
          var rc = rects[m]; if (!rc) continue;
          var tg2 = targets[m], col = Math.floor((f.x - rc.left) / COL);
          if (col < 0 || col >= tg2.h.length || f.x < rc.left + 12 || f.x > rc.right - 12) continue;
          var top = rc.top - tg2.h[col];
          if (py <= top && f.y >= top && !topCovered(f.x, rc.top - 1, tg2.el)) {
            if (tg2.h[col] >= MAXH - 0.5) {
              f.by = -Math.abs(f.vy) * 0.8; f.bx += (Math.random() - 0.5) * 70; f.y = top - 1;
            } else {
              var add = 0.7 + f.r * 0.55;
              tg2.h[col] += add; if (col > 0) tg2.h[col - 1] += add * 0.6; if (col < tg2.h.length - 1) tg2.h[col + 1] += add * 0.6; if (col > 1) tg2.h[col - 2] += add * 0.25; if (col < tg2.h.length - 2) tg2.h[col + 2] += add * 0.25;
              // spread to lower neighbours so the pile slumps into a mound
              if (col > 0 && tg2.h[col - 1] < tg2.h[col] - 1.5) { tg2.h[col - 1] += add * 0.5; tg2.h[col] -= add * 0.5; }
              if (col < tg2.h.length - 1 && tg2.h[col + 1] < tg2.h[col] - 1.5) { tg2.h[col + 1] += add * 0.5; tg2.h[col] -= add * 0.5; }
              spawn(f, false); f.y = -10;
            }
            break;
          }
        }
      }

      if (f.y > H + 10 || f.x < -30 || f.x > W + 30) { spawn(f, false); if (f.x < 0) f.x = Math.random() * W; }

      ctx.globalAlpha = Math.min(1, f.a);
      ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.2832); ctx.fill(); ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Draw the piles as soft white mounds.
    for (var u = 0; u < targets.length; u++) {
      var rr = rects[u]; if (!rr) continue;
      var hs = targets[u].h, any = false;
      for (var z = 0; z < hs.length; z++) if (hs[z] > 0.3) { any = true; break; }
      if (!any) continue;
      ctx.beginPath(); ctx.moveTo(rr.left, rr.top + 1);
      for (var w = 0; w < hs.length; w++) {
        var x0 = rr.left + w * COL, x1 = Math.min(rr.right, x0 + COL), hh = Math.min(hs[w], MAXH);
        var prev = w ? Math.min(hs[w - 1], MAXH) : 0, next = w < hs.length - 1 ? Math.min(hs[w + 1], MAXH) : 0;
        var edge = (hh + prev) / 2, edge2 = (hh + next) / 2;
        ctx.lineTo(x0, rr.top - edge); ctx.quadraticCurveTo((x0 + x1) / 2, rr.top - hh - 1.5, x1, rr.top - edge2);
      }
      ctx.lineTo(rr.right, rr.top + 1); ctx.closePath();
      ctx.fillStyle = "#fff"; ctx.strokeStyle = "rgba(95,130,170,0.6)"; ctx.lineWidth = 1;
      ctx.fill(); ctx.stroke();
    }

    if (frame % 90 === 0) refreshTargets();
    requestAnimationFrame(step);
  }
  requestAnimationFrame(step);

  // Stop at the end of the season even if the page stays open.
  setTimeout(function () { if (cv.parentNode) cv.parentNode.removeChild(cv); done = true; }, Math.min(END - Date.now(), 2147483000));
})();
