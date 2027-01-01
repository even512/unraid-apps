// Verlauf der letzten Minute als Balken. Laute Abschnitte über der Schwelle sind hervorgehoben.
const KEEP = 120; // zwei Balken je Sekunde

export class History {
  constructor(canvas) {
    this.canvas = canvas;
    this.values = [];
    this.peak = 0;
  }

  measure(level) { this.peak = Math.max(this.peak, level); }

  push(threshold) {
    this.values.push(this.peak);
    this.peak = 0;
    if (this.values.length > KEEP) this.values.shift();
    this.#draw(threshold);
  }

  clear() { this.values = []; }

  #draw(threshold) {
    const { canvas } = this;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(2, globalThis.devicePixelRatio || 1);
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
    const style = getComputedStyle(canvas);
    const context = canvas.getContext('2d');
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    const step = width / KEEP;
    const bar = Math.max(1, step * 0.62);
    this.values.forEach((value, i) => {
      const size = Math.max(1.5, (value / 100) * height);
      context.fillStyle = style.getPropertyValue(value >= threshold ? '--level-loud' : '--level');
      context.fillRect(width - (this.values.length - i) * step, (height - size) / 2, bar, size);
    });
  }
}
