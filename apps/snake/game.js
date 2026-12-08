(() => {
  "use strict";

  const GRID = 20;
  const BASE_SIZE = 600;
  const START_DELAY = 140;
  const MIN_DELAY = 60;
  const DELAY_STEP = 3;
  const BEST_KEY = "snake.best";

  const DIRS = {
    up: { x: 0, y: -1 },
    down: { x: 0, y: 1 },
    left: { x: -1, y: 0 },
    right: { x: 1, y: 0 },
  };

  const KEYS = {
    ArrowUp: "up", KeyW: "up",
    ArrowDown: "down", KeyS: "down",
    ArrowLeft: "left", KeyA: "left",
    ArrowRight: "right", KeyD: "right",
  };

  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  const scoreEl = document.getElementById("score");
  const bestEl = document.getElementById("best");
  const overlay = document.getElementById("overlay");
  const overlayTitle = document.getElementById("overlay-title");
  const overlayText = document.getElementById("overlay-text");
  const startBtn = document.getElementById("start");

  const cell = BASE_SIZE / GRID;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = BASE_SIZE * dpr;
  canvas.height = BASE_SIZE * dpr;
  ctx.scale(dpr, dpr);

  let snake, dir, queue, food, score, delay, state, lastStep, particles;
  let best = loadBest();
  bestEl.textContent = String(best);

  function loadBest() {
    try {
      const n = parseInt(localStorage.getItem(BEST_KEY) || "0", 10);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  function saveBest(n) {
    try { localStorage.setItem(BEST_KEY, String(n)); } catch { /* Speicher nicht verfügbar */ }
  }

  function reset() {
    const mid = Math.floor(GRID / 2);
    snake = [
      { x: mid - 1, y: mid },
      { x: mid - 2, y: mid },
      { x: mid - 3, y: mid },
    ];
    dir = DIRS.right;
    queue = [];
    score = 0;
    delay = START_DELAY;
    particles = [];
    scoreEl.textContent = "0";
    placeFood();
  }

  function placeFood() {
    const free = [];
    for (let y = 0; y < GRID; y++) {
      for (let x = 0; x < GRID; x++) {
        if (!snake.some((s) => s.x === x && s.y === y)) free.push({ x, y });
      }
    }
    food = free.length ? free[Math.floor(Math.random() * free.length)] : null;
  }

  function turn(name) {
    const next = DIRS[name];
    if (!next) return;
    const last = queue.length ? queue[queue.length - 1] : dir;
    if (next === last || (next.x === -last.x && next.y === -last.y)) return;
    if (queue.length < 3) queue.push(next);
  }

  function step() {
    if (queue.length) dir = queue.shift();
    const head = { x: snake[0].x + dir.x, y: snake[0].y + dir.y };

    const hitsWall = head.x < 0 || head.y < 0 || head.x >= GRID || head.y >= GRID;
    const eats = food && head.x === food.x && head.y === food.y;
    const body = eats ? snake : snake.slice(0, -1);
    const hitsSelf = body.some((s) => s.x === head.x && s.y === head.y);

    if (hitsWall || hitsSelf) {
      gameOver();
      return;
    }

    snake.unshift(head);
    if (eats) {
      score += 1;
      scoreEl.textContent = String(score);
      delay = Math.max(MIN_DELAY, delay - DELAY_STEP);
      burst(food);
      placeFood();
      if (!food) win();
    } else {
      snake.pop();
    }
  }

  function burst(at) {
    const cx = (at.x + 0.5) * cell;
    const cy = (at.y + 0.5) * cell;
    for (let i = 0; i < 14; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = 1.5 + Math.random() * 2.5;
      particles.push({ x: cx, y: cy, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1 });
    }
  }

  function showOverlay(title, text, button) {
    overlayTitle.textContent = title;
    overlayText.textContent = text;
    startBtn.textContent = button;
    overlay.classList.remove("hidden");
    startBtn.focus();
  }

  function finish() {
    if (score > best) {
      best = score;
      bestEl.textContent = String(best);
      saveBest(best);
      return true;
    }
    return false;
  }

  function gameOver() {
    state = "over";
    const record = finish();
    showOverlay(
      "Game Over",
      record ? `Neuer Rekord: ${score} Punkte!` : `Du hast ${score} Punkte erreicht.`,
      "Nochmal spielen"
    );
  }

  function win() {
    state = "over";
    finish();
    showOverlay("Gewonnen!", `Das ganze Feld ist voll: ${score} Punkte.`, "Nochmal spielen");
  }

  function start() {
    reset();
    state = "running";
    lastStep = performance.now();
    overlay.classList.add("hidden");
    canvas.focus({ preventScroll: true });
  }

  function togglePause() {
    if (state === "running") {
      state = "paused";
      showOverlay("Pause", "Kurz durchatmen.", "Weiter");
    } else if (state === "paused") {
      state = "running";
      lastStep = performance.now();
      overlay.classList.add("hidden");
    }
  }

  // ---------- Zeichnen ----------

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function mix(a, b, t) {
    return `rgb(${Math.round(a[0] + (b[0] - a[0]) * t)},${Math.round(a[1] + (b[1] - a[1]) * t)},${Math.round(a[2] + (b[2] - a[2]) * t)})`;
  }

  const HEAD_RGB = [52, 232, 165];
  const TAIL_RGB = [34, 120, 232];

  function drawBoard() {
    ctx.fillStyle = "#0f1629";
    ctx.fillRect(0, 0, BASE_SIZE, BASE_SIZE);
    for (let y = 0; y < GRID; y++) {
      for (let x = 0; x < GRID; x++) {
        if ((x + y) % 2 === 0) {
          ctx.fillStyle = "rgba(255,255,255,0.018)";
          ctx.fillRect(x * cell, y * cell, cell, cell);
        }
      }
    }
  }

  function drawFood(t) {
    if (!food) return;
    const cx = (food.x + 0.5) * cell;
    const cy = (food.y + 0.5) * cell;
    const pulse = 1 + Math.sin(t / 180) * 0.08;
    const r = cell * 0.32 * pulse;

    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, cell * 0.9);
    glow.addColorStop(0, "rgba(255,93,143,0.45)");
    glow.addColorStop(1, "rgba(255,93,143,0)");
    ctx.fillStyle = glow;
    ctx.fillRect(cx - cell, cy - cell, cell * 2, cell * 2);

    const body = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.35, r * 0.1, cx, cy, r);
    body.addColorStop(0, "#ffb3c9");
    body.addColorStop(1, "#ff3d78");
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#34e8a5";
    ctx.beginPath();
    ctx.ellipse(cx + r * 0.35, cy - r * 1.05, r * 0.35, r * 0.18, -0.6, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawSnake() {
    const n = snake.length;
    const center = (s) => [(s.x + 0.5) * cell, (s.y + 0.5) * cell];
    const width = (t) => cell * (0.78 - t * 0.28);
    ctx.save();
    ctx.lineCap = "round";
    ctx.shadowColor = "rgba(52,232,165,0.35)";
    ctx.shadowBlur = 12;
    for (let i = n - 1; i >= 1; i--) {
      const t = i / (n - 1);
      const [x1, y1] = center(snake[i]);
      const [x2, y2] = center(snake[i - 1]);
      ctx.strokeStyle = mix(HEAD_RGB, TAIL_RGB, t);
      ctx.lineWidth = width(t);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    const [hx, hy] = center(snake[0]);
    ctx.fillStyle = mix(HEAD_RGB, TAIL_RGB, 0);
    roundRect(hx - cell * 0.44, hy - cell * 0.44, cell * 0.88, cell * 0.88, cell * 0.34);
    ctx.fill();
    ctx.restore();

    // Augen
    const h = snake[0];
    const cx = (h.x + 0.5) * cell;
    const cy = (h.y + 0.5) * cell;
    const fx = dir.x, fy = dir.y;
    const px = -fy, py = fx;
    for (const side of [-1, 1]) {
      const ex = cx + fx * cell * 0.15 + px * side * cell * 0.18;
      const ey = cy + fy * cell * 0.15 + py * side * cell * 0.18;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(ex, ey, cell * 0.11, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#0b1020";
      ctx.beginPath();
      ctx.arc(ex + fx * cell * 0.04, ey + fy * cell * 0.04, cell * 0.055, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function drawParticles() {
    for (const p of particles) {
      p.x += p.vx;
      p.y += p.vy;
      p.vx *= 0.94;
      p.vy *= 0.94;
      p.life -= 0.035;
      ctx.fillStyle = `rgba(255,93,143,${Math.max(0, p.life)})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3 * p.life + 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
    particles = particles.filter((p) => p.life > 0);
  }

  function frame(now) {
    if (state === "running") {
      let guard = 0;
      while (state === "running" && now - lastStep >= delay && guard++ < 5) {
        lastStep += delay;
        step();
      }
      if (now - lastStep > delay * 5) lastStep = now;
    }
    drawBoard();
    drawFood(now);
    drawSnake();
    drawParticles();
    requestAnimationFrame(frame);
  }

  // ---------- Eingabe ----------

  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" || e.code === "KeyP" || e.code === "Escape") {
      if (state === "running" || state === "paused") {
        e.preventDefault();
        togglePause();
      }
      return;
    }
    if (e.code === "Enter" && state !== "running" && document.activeElement !== startBtn) {
      e.preventDefault();
      startBtn.click();
      return;
    }
    const name = KEYS[e.code];
    if (!name) return;
    e.preventDefault();
    if (state === "running") turn(name);
  });

  startBtn.addEventListener("click", () => {
    if (state === "paused") togglePause();
    else start();
  });

  for (const btn of document.querySelectorAll(".pad button")) {
    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (state === "running") turn(btn.dataset.dir);
    });
  }

  let touchStart = null;
  canvas.addEventListener("touchstart", (e) => {
    const t = e.changedTouches[0];
    touchStart = { x: t.clientX, y: t.clientY };
  }, { passive: true });

  canvas.addEventListener("touchend", (e) => {
    if (!touchStart || state !== "running") return;
    const t = e.changedTouches[0];
    const dx = t.clientX - touchStart.x;
    const dy = t.clientY - touchStart.y;
    touchStart = null;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 20) return;
    if (Math.abs(dx) > Math.abs(dy)) turn(dx > 0 ? "right" : "left");
    else turn(dy > 0 ? "down" : "up");
  }, { passive: true });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state === "running") togglePause();
  });

  canvas.tabIndex = 0;
  state = "idle";
  reset();
  requestAnimationFrame(frame);
})();
