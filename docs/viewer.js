/* Deep-zoom viewer for the boards: canvas renderer over a WebP tile pyramid.
   World units are full-resolution pixels; boards are stacked vertically. */
(function () {
  'use strict';

  var MAX_SCALE = 1.5;          // CSS px per full-resolution px
  var MAX_PIXEL_RATIO = 2;      // cap device pixel ratio: saves memory and data on phones
  var MAX_TILES = 140;          // decoded tiles kept in memory
  var MAX_LOADS = 6;
  var LEVEL_BIAS = 0.35;        // tolerate ~27% upscaling before fetching a finer level
  var WALL = '#e6dfde';

  var canvas = document.getElementById('stage');
  var ctx = canvas.getContext('2d', { alpha: false });
  var minimap = document.getElementById('minimap');
  var minimapView = document.getElementById('minimap-view');
  var notice = document.getElementById('notice');
  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var boards = [];
  var world = { w: 0, h: 0 };
  var tileSize = 512;
  var view = { s: 1, ox: 0, oy: 0 };   // screen = o + world * s   (CSS px)
  var vw = 0, vh = 0, ratio = 1;
  var cache = new Map();
  var loading = 0;
  var frame = 0;
  var dirty = false;
  var animation = null;

  fetch('tiles/manifest.json')
    .then(function (response) {
      if (!response.ok) throw new Error('manifest ' + response.status);
      return response.json();
    })
    .then(start)
    .catch(function () {
      notice.innerHTML = 'Não foi possível carregar as pranchas. Recarregue a página ou ' +
        '<a href="prancha-entre-cenas.pdf">baixe o PDF</a>.';
      notice.hidden = false;
    });

  function start(manifest) {
    tileSize = manifest.tileSize;
    var y = 0;
    manifest.boards.forEach(function (entry, index) {
      var top = entry.levels[0];
      var board = { id: entry.id, index: index, x: 0, y: y, w: top.width, h: top.height, levels: entry.levels };
      boards.push(board);
      world.w = Math.max(world.w, board.w);
      y += board.h + Math.round(board.h * 0.07);
    });
    var last = boards[boards.length - 1];
    world.h = last.y + last.h;

    minimap.style.setProperty('--world-ratio', world.w / world.h);
    boards.forEach(function (board) {
      var img = new Image();
      img.alt = '';
      img.src = 'tiles/' + board.id + '/thumb.webp';
      img.style.top = (board.y / world.h * 100) + '%';
      minimap.insertBefore(img, minimapView);
      var base = board.levels.length - 1;   // coarsest level stays loaded as fallback
      for (var c = 0; c < board.levels[base].cols; c++) {
        for (var r = 0; r < board.levels[base].rows; r++) {
          var tile = getTile(board, base, c, r);
          tile.pinned = true;
          load(tile);
        }
      }
    });

    resize();
    setView(openingView());
    window.addEventListener('resize', resize);
    bindPointer();
    bindWheel();
    bindKeys();
    bindMinimap();
    bindButtons();
    if (window.location.hash === '#debug') window.__viewer = { view: view, boards: boards, cache: cache, world: world };
  }

  /* ---------- view maths ---------- */

  function minScale() {
    return Math.min(vw / world.w, vh / world.h) * 0.92;
  }

  function clampView(v) {
    v.s = Math.min(MAX_SCALE, Math.max(minScale(), v.s));
    var w = world.w * v.s, h = world.h * v.s;
    // small worlds stay centred; large ones may be dragged until half a screen is empty
    v.ox = w <= vw ? Math.min(Math.max(v.ox, 0), vw - w) : Math.min(vw / 2, Math.max(vw / 2 - w, v.ox));
    v.oy = h <= vh ? Math.min(Math.max(v.oy, 0), vh - h) : Math.min(vh / 2, Math.max(vh / 2 - h, v.oy));
    if (w <= vw && v.s <= minScale() * 1.001) v.ox = (vw - w) / 2;
    if (h <= vh && v.s <= minScale() * 1.001) v.oy = (vh - h) / 2;
    return v;
  }

  function setView(v) {
    clampView(v);
    view.s = v.s; view.ox = v.ox; view.oy = v.oy;
    invalidate();
  }

  function fitView() {
    var s = minScale();
    return { s: s, ox: (vw - world.w * s) / 2, oy: (vh - world.h * s) / 2 };
  }

  // Opening: first board at a readable size, its title panel in view.
  function openingView() {
    var board = boards[0];
    var titlePanel = board.w * 0.115;
    var s = Math.min((vh * 0.78) / board.h, (vw * 0.94) / titlePanel);
    s = Math.max(s, minScale());
    var margin = Math.min(vw, vh) * 0.03;
    return { s: s, ox: margin, oy: Math.max(margin, (vh - board.h * s) / 2) - board.y * s };
  }

  function zoomAt(px, py, factor) {
    var s = Math.min(MAX_SCALE, Math.max(minScale(), view.s * factor));
    var wx = (px - view.ox) / view.s, wy = (py - view.oy) / view.s;
    setView({ s: s, ox: px - wx * s, oy: py - wy * s });
  }

  function animateTo(target, duration) {
    clampView(target);
    if (reducedMotion) { setView(target); return; }
    var from = { s: view.s, ox: view.ox, oy: view.oy };
    // interpolate the world point under the screen centre and the zoom (log space)
    var cx = vw / 2, cy = vh / 2;
    var fromWorld = { x: (cx - from.ox) / from.s, y: (cy - from.oy) / from.s };
    var toWorld = { x: (cx - target.ox) / target.s, y: (cy - target.oy) / target.s };
    var startTime = performance.now();
    animation = function (now) {
      var t = Math.min(1, (now - startTime) / (duration || 420));
      var e = 1 - Math.pow(2, -10 * t);
      if (t >= 1) e = 1;
      var s = from.s * Math.pow(target.s / from.s, e);
      var wx = fromWorld.x + (toWorld.x - fromWorld.x) * e;
      var wy = fromWorld.y + (toWorld.y - fromWorld.y) * e;
      view.s = s; view.ox = cx - wx * s; view.oy = cy - wy * s;
      if (t >= 1) { animation = null; setView(target); }
    };
    invalidate();
  }

  function animateZoom(px, py, factor) {
    var s = Math.min(MAX_SCALE, Math.max(minScale(), view.s * factor));
    var wx = (px - view.ox) / view.s, wy = (py - view.oy) / view.s;
    // keep the tapped point fixed: move it to the centre-relative position it already has
    var target = { s: s, ox: px - wx * s, oy: py - wy * s };
    clampView(target);
    if (reducedMotion) { setView(target); return; }
    var from = { s: view.s };
    var startTime = performance.now();
    animation = function (now) {
      var t = Math.min(1, (now - startTime) / 320);
      var e = t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
      var cur = from.s * Math.pow(target.s / from.s, e);
      view.s = cur; view.ox = px - wx * cur; view.oy = py - wy * cur;
      if (t >= 1) { animation = null; setView(target); }
    };
    invalidate();
  }

  /* ---------- tiles ---------- */

  function getTile(board, level, col, row) {
    var key = board.id + '/' + level + '/' + col + '_' + row;
    var tile = cache.get(key);
    if (!tile) {
      tile = { key: key, state: 'idle', img: null, used: frame, pinned: false, tries: 0 };
      cache.set(key, tile);
    }
    return tile;
  }

  function load(tile) {
    if (tile.state !== 'idle') return;
    tile.state = 'loading';
    tile.tries++;
    loading++;
    var img = new Image();
    img.decoding = 'async';
    img.onload = function () { loading--; tile.state = 'ready'; tile.img = img; invalidate(); };
    img.onerror = function () {
      loading--;
      tile.state = 'failed';
      if (tile.tries < 4) setTimeout(function () { tile.state = 'idle'; invalidate(); }, 1500 * tile.tries);
      invalidate();
    };
    img.src = 'tiles/' + tile.key + '.webp';
  }

  function evict() {
    if (cache.size <= MAX_TILES) return;
    var stale = [];
    cache.forEach(function (tile) {
      if (!tile.pinned && tile.state !== 'loading' && tile.used < frame) stale.push(tile);
    });
    stale.sort(function (a, b) { return a.used - b.used; });
    for (var i = 0; i < stale.length && cache.size > MAX_TILES; i++) {
      if (stale[i].img) stale[i].img.src = '';
      cache.delete(stale[i].key);
    }
  }

  /* ---------- rendering ---------- */

  function resize() {
    var centre = vw ? { x: (vw / 2 - view.ox) / view.s, y: (vh / 2 - view.oy) / view.s } : null;
    vw = window.innerWidth;
    vh = window.innerHeight;
    ratio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
    canvas.width = Math.round(vw * ratio);
    canvas.height = Math.round(vh * ratio);
    if (centre) setView({ s: view.s, ox: vw / 2 - centre.x * view.s, oy: vh / 2 - centre.y * view.s });
    invalidate();
  }

  function invalidate() {
    if (dirty) return;
    dirty = true;
    requestAnimationFrame(tick);
  }

  function tick(now) {
    dirty = false;
    if (animation) animation(now);
    if (inertia) inertia(now);
    draw();
    if (animation || inertia) invalidate();
  }

  function draw() {
    frame++;
    var k = view.s * ratio;   // device px per world px
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = WALL;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    var wanted = [];
    var centreX = (vw / 2 - view.ox) / view.s, centreY = (vh / 2 - view.oy) / view.s;

    boards.forEach(function (board) {
      var left = Math.round(view.ox * ratio);
      var top = Math.round((view.oy + board.y * view.s) * ratio);
      var width = Math.round(board.w * k), height = Math.round(board.h * k);
      ctx.save();
      ctx.shadowColor = 'rgba(74, 22, 34, 0.28)';
      ctx.shadowBlur = 22 * ratio;
      ctx.shadowOffsetY = 6 * ratio;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(left, top, width, height);
      ctx.restore();

      var x0 = Math.max(0, -view.ox / view.s);
      var x1 = Math.min(board.w, (vw - view.ox) / view.s);
      var y0 = Math.max(0, -view.oy / view.s - board.y);
      var y1 = Math.min(board.h, (vh - view.oy) / view.s - board.y);
      if (x1 <= x0 || y1 <= y0) return;

      var maxLevel = board.levels.length - 1;
      var level = Math.floor(Math.log2(1 / k) + LEVEL_BIAS);
      level = Math.min(maxLevel, Math.max(0, level));
      var info = board.levels[level];
      var fx = board.w / info.width, fy = board.h / info.height;   // world px per level px
      var c0 = Math.floor(x0 / fx / tileSize), c1 = Math.min(info.cols - 1, Math.floor((x1 / fx - 0.01) / tileSize));
      var r0 = Math.floor(y0 / fy / tileSize), r1 = Math.min(info.rows - 1, Math.floor((y1 / fy - 0.01) / tileSize));

      for (var c = c0; c <= c1; c++) {
        for (var r = r0; r <= r1; r++) {
          var wx = c * tileSize * fx, wy = r * tileSize * fy;
          var ww = Math.min(tileSize, info.width - c * tileSize) * fx;
          var wh = Math.min(tileSize, info.height - r * tileSize) * fy;
          // snap to device pixels so neighbouring tiles never leave a seam
          var dx0 = Math.round((view.ox + wx * view.s) * ratio);
          var dy0 = Math.round((view.oy + (board.y + wy) * view.s) * ratio);
          var dx1 = Math.round((view.ox + (wx + ww) * view.s) * ratio);
          var dy1 = Math.round((view.oy + (board.y + wy + wh) * view.s) * ratio);
          var tile = getTile(board, level, c, r);
          tile.used = frame;
          if (tile.state === 'ready') {
            ctx.drawImage(tile.img, dx0, dy0, dx1 - dx0, dy1 - dy0);
          } else {
            var ddx = wx + ww / 2 - centreX, ddy = board.y + wy + wh / 2 - centreY;
            if (tile.state === 'idle') wanted.push({ tile: tile, d: ddx * ddx + ddy * ddy });
            drawFallback(board, level, wx, wy, ww, wh, dx0, dy0, dx1 - dx0, dy1 - dy0);
          }
        }
      }
    });

    wanted.sort(function (a, b) { return a.d - b.d; });
    for (var i = 0; i < wanted.length && loading < MAX_LOADS; i++) load(wanted[i].tile);
    evict();
    updateMinimap();
    updateButtons();
  }

  // Draw the matching part of the nearest coarser tile that is already loaded.
  function drawFallback(board, level, wx, wy, ww, wh, dx, dy, dw, dh) {
    for (var l = level + 1; l < board.levels.length; l++) {
      var info = board.levels[l];
      var fx = board.w / info.width, fy = board.h / info.height;
      var col = Math.min(info.cols - 1, Math.floor((wx + ww / 2) / fx / tileSize));
      var row = Math.min(info.rows - 1, Math.floor((wy + wh / 2) / fy / tileSize));
      var tile = cache.get(board.id + '/' + l + '/' + col + '_' + row);
      if (!tile || tile.state !== 'ready') continue;
      tile.used = frame;
      var sx = Math.max(0, wx / fx - col * tileSize), sy = Math.max(0, wy / fy - row * tileSize);
      var sw = Math.min(tile.img.naturalWidth - sx, ww / fx), sh = Math.min(tile.img.naturalHeight - sy, wh / fy);
      if (sw > 0 && sh > 0) ctx.drawImage(tile.img, sx, sy, sw, sh, dx, dy, dw, dh);
      return;
    }
  }

  /* ---------- input ---------- */

  var pointers = new Map();
  var inertia = null;
  var samples = [];
  var tapStart = null;
  var lastTap = null;

  function markExploring() { document.body.classList.add('exploring'); }

  function bindPointer() {
    canvas.addEventListener('pointerdown', function (event) {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      animation = null;
      inertia = null;
      samples = [{ t: event.timeStamp, x: event.clientX, y: event.clientY }];
      tapStart = pointers.size === 1 ? { t: event.timeStamp, x: event.clientX, y: event.clientY } : null;
      canvas.classList.add('dragging');
      canvas.focus({ preventScroll: true });
    });

    canvas.addEventListener('pointermove', function (event) {
      var previous = pointers.get(event.pointerId);
      if (!previous) return;
      var current = { x: event.clientX, y: event.clientY };
      if (pointers.size === 1) {
        setView({ s: view.s, ox: view.ox + current.x - previous.x, oy: view.oy + current.y - previous.y });
        samples.push({ t: event.timeStamp, x: current.x, y: current.y });
        if (samples.length > 8) samples.shift();
        if (tapStart && Math.hypot(current.x - tapStart.x, current.y - tapStart.y) > 8) { tapStart = null; markExploring(); }
      } else if (pointers.size === 2) {
        var other;
        pointers.forEach(function (p, id) { if (id !== event.pointerId) other = p; });
        var before = Math.hypot(previous.x - other.x, previous.y - other.y);
        var after = Math.hypot(current.x - other.x, current.y - other.y);
        var midBefore = { x: (previous.x + other.x) / 2, y: (previous.y + other.y) / 2 };
        var midAfter = { x: (current.x + other.x) / 2, y: (current.y + other.y) / 2 };
        view.ox += midAfter.x - midBefore.x;
        view.oy += midAfter.y - midBefore.y;
        if (before > 0) zoomAt(midAfter.x, midAfter.y, after / before); else setView(view);
        tapStart = null;
        markExploring();
      }
      pointers.set(event.pointerId, current);
    });

    function release(event) {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      if (pointers.size > 0) { samples = []; return; }
      canvas.classList.remove('dragging');
      if (tapStart && event.type === 'pointerup' && event.timeStamp - tapStart.t < 320) {
        if (lastTap && event.timeStamp - lastTap.t < 340 && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 36) {
          lastTap = null;
          markExploring();
          animateZoom(event.clientX, event.clientY, view.s >= MAX_SCALE * 0.98 ? 0.2 : 2.6);
        } else {
          lastTap = { t: event.timeStamp, x: event.clientX, y: event.clientY };
        }
        return;
      }
      startInertia(event.timeStamp);
    }
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
  }

  function startInertia(now) {
    if (reducedMotion || samples.length < 2) return;
    var last = samples[samples.length - 1], first = samples[0];
    for (var i = samples.length - 1; i >= 0; i--) {
      if (last.t - samples[i].t > 90) break;
      first = samples[i];
    }
    var dt = last.t - first.t;
    if (dt <= 0 || now - last.t > 60) return;
    var vx = (last.x - first.x) / dt, vy = (last.y - first.y) / dt;   // px per ms
    if (Math.hypot(vx, vy) < 0.15) return;
    var previous = performance.now();
    inertia = function (time) {
      var step = Math.min(48, time - previous);
      previous = time;
      view.ox += vx * step;
      view.oy += vy * step;
      clampView(view);
      var decay = Math.exp(-step / 300);
      vx *= decay; vy *= decay;
      if (Math.hypot(vx, vy) < 0.02) inertia = null;
    };
    invalidate();
  }

  function bindWheel() {
    canvas.addEventListener('wheel', function (event) {
      event.preventDefault();
      animation = null;
      inertia = null;
      markExploring();
      var delta = event.deltaY * (event.deltaMode === 1 ? 32 : 1);
      var speed = event.ctrlKey ? 0.012 : 0.0022;   // ctrl+wheel is a trackpad pinch
      zoomAt(event.clientX, event.clientY, Math.exp(-delta * speed));
    }, { passive: false });
  }

  function bindKeys() {
    canvas.addEventListener('keydown', function (event) {
      var step = Math.min(vw, vh) * 0.25;
      var handled = true;
      switch (event.key) {
        case 'ArrowLeft': setView({ s: view.s, ox: view.ox + step, oy: view.oy }); break;
        case 'ArrowRight': setView({ s: view.s, ox: view.ox - step, oy: view.oy }); break;
        case 'ArrowUp': setView({ s: view.s, ox: view.ox, oy: view.oy + step }); break;
        case 'ArrowDown': setView({ s: view.s, ox: view.ox, oy: view.oy - step }); break;
        case '+': case '=': animateZoom(vw / 2, vh / 2, 1.6); break;
        case '-': case '_': animateZoom(vw / 2, vh / 2, 1 / 1.6); break;
        case '0': animateTo(fitView()); break;
        default: handled = false;
      }
      if (handled) { event.preventDefault(); markExploring(); }
    });
  }

  function bindMinimap() {
    function go(event) {
      var box = minimap.getBoundingClientRect();
      var wx = (event.clientX - box.left) / box.width * world.w;
      var wy = (event.clientY - box.top) / box.height * world.h;
      animation = null;
      inertia = null;
      markExploring();
      setView({ s: view.s, ox: vw / 2 - wx * view.s, oy: vh / 2 - wy * view.s });
    }
    minimap.addEventListener('pointerdown', function (event) {
      minimap.setPointerCapture(event.pointerId);
      // from the overview, a tap on the minimap should land at a readable zoom
      if (view.s < minScale() * 1.6) view.s = openingView().s;
      go(event);
    });
    minimap.addEventListener('pointermove', function (event) {
      if (minimap.hasPointerCapture(event.pointerId)) go(event);
    });
  }

  function updateMinimap() {
    var left = Math.max(0, -view.ox / view.s) / world.w;
    var top = Math.max(0, -view.oy / view.s) / world.h;
    var right = Math.min(world.w, (vw - view.ox) / view.s) / world.w;
    var bottom = Math.min(world.h, (vh - view.oy) / view.s) / world.h;
    minimapView.style.left = (left * 100) + '%';
    minimapView.style.top = (top * 100) + '%';
    minimapView.style.width = (Math.max(0, right - left) * 100) + '%';
    minimapView.style.height = (Math.max(0, bottom - top) * 100) + '%';
  }

  var zoomIn = document.getElementById('zoom-in');
  var zoomOut = document.getElementById('zoom-out');
  var fit = document.getElementById('fit');

  function bindButtons() {
    zoomIn.addEventListener('click', function () { markExploring(); animateZoom(vw / 2, vh / 2, 1.8); });
    zoomOut.addEventListener('click', function () { markExploring(); animateZoom(vw / 2, vh / 2, 1 / 1.8); });
    fit.addEventListener('click', function () { markExploring(); animateTo(fitView()); });
  }

  function updateButtons() {
    zoomIn.disabled = view.s >= MAX_SCALE * 0.999;
    zoomOut.disabled = view.s <= minScale() * 1.001;
  }
})();
