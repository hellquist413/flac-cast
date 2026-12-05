/**
 * Tron-style visualizer: segmented spectrum bars on a horizon, a waveform line
 * and a perspective grid that speeds up with the bass. It draws at the
 * canvas's full device resolution on every animation frame.
 */
export type VisualizerColors = { bg: string; text: string; accent: string; accent2: string; accent3: string };
export type VisualizerSource = { analyser?: AnalyserNode; playing: boolean };

const MIN_HZ = 40;
const MAX_HZ = 16_000;
// Bars rise within a couple of frames and fade out over a few hundred ms.
const BAR_ATTACK = 0.03;
const BAR_RELEASE = 0.22;
// Peak caps hang for a moment, then fall with growing speed.
const PEAK_HOLD = 0.3;
const PEAK_GRAVITY = 2.4;
// Each band follows its own recent average and spread, as a half-life in
// seconds: a constantly loud bass then bounces on each kick instead of
// sitting at the top.
const BAND_ADAPT = 1.2;
const MIN_SPREAD = 0.03;

export class TronVisualizer {
  private readonly context: CanvasRenderingContext2D;
  private levels = new Float32Array(0);
  private peaks = new Float32Array(0);
  private peakHold = new Float32Array(0);
  private peakSpeed = new Float32Array(0);
  private means = new Float32Array(0);
  private spreads = new Float32Array(0);
  private colors: VisualizerColors = { bg: "#000000", text: "#ffffff", accent: "#ffffff", accent2: "#ffffff", accent3: "#ffffff" };
  private sky?: CanvasGradient;
  private spectrum?: Uint8Array<ArrayBuffer>;
  private waveform?: Uint8Array<ArrayBuffer>;
  private width = 0;
  private height = 0;
  private unit = 1;
  private frame = 0;
  private lastDraw = 0;
  private phase = 0;
  private bassAverage = 0;
  private flash = 0;
  private running = false;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly source: () => VisualizerSource) {
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("Canvas 2D is unavailable");
    this.context = context;
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  setColors(colors: VisualizerColors): void {
    this.colors = colors;
    this.buildSky();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastDraw = 0;
    this.resize();
    this.frame = requestAnimationFrame((now) => this.draw(now));
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.frame);
  }

  /** Matches the backing store to the element's size in device pixels. */
  private resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const unit = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(rect.width * unit));
    const height = Math.max(1, Math.round(rect.height * unit));
    if (width === this.width && height === this.height && unit === this.unit) return;
    this.width = this.canvas.width = width;
    this.height = this.canvas.height = height;
    this.unit = unit;
    // One bar per ~22 CSS pixels, within limits that keep each bar readable.
    const bars = Math.max(24, Math.min(72, Math.round(rect.width / 22)));
    if (bars !== this.levels.length) {
      this.levels = new Float32Array(bars);
      this.peaks = new Float32Array(bars);
      this.peakHold = new Float32Array(bars);
      this.peakSpeed = new Float32Array(bars);
      this.means = new Float32Array(bars);
      this.spreads = new Float32Array(bars);
    }
    this.buildSky();
  }

  private get horizon(): number {
    return Math.round(this.height * 0.56);
  }

  private buildSky(): void {
    this.sky = this.context.createLinearGradient(0, 0, 0, this.horizon);
    this.sky.addColorStop(0, this.colors.bg);
    this.sky.addColorStop(1, mixHex(this.colors.bg, this.colors.accent3, 0.22));
  }

  private draw(now: number): void {
    if (!this.running) return;
    this.frame = requestAnimationFrame((next) => this.draw(next));
    if (this.width <= 1 || this.height <= 1) return;
    const elapsed = this.lastDraw ? Math.min(0.1, (now - this.lastDraw) / 1000) : 1 / 60;
    this.lastDraw = now;
    const { analyser, playing } = this.source();
    const live = Boolean(analyser && playing);
    const bass = this.readBands(live ? analyser : undefined, now / 1000, elapsed);
    this.bassAverage += (bass - this.bassAverage) * Math.min(1, elapsed * 3);
    if (live && bass - this.bassAverage > 0.14) this.flash = 1;
    this.flash *= Math.pow(0.02, elapsed);

    const context = this.context;
    const horizon = this.horizon;
    context.fillStyle = this.sky ?? this.colors.bg;
    context.fillRect(0, 0, this.width, horizon);
    context.fillStyle = this.colors.bg;
    context.fillRect(0, horizon, this.width, this.height - horizon);
    if (live) this.drawWave();
    this.drawGrid(elapsed * (playing ? 0.35 + bass * 2.2 : 0.06));
    // The horizon glows brighter on a kick.
    const u = this.unit;
    context.fillStyle = mixHex(this.colors.accent, this.colors.text, this.flash * 0.6);
    context.globalAlpha = 0.25 + this.flash * 0.45;
    context.fillRect(0, horizon - 3 * u, this.width, 7 * u);
    context.globalAlpha = 1;
    context.fillRect(0, horizon - u, this.width, 2 * u);
    this.drawBars();
  }

  /** Fills the bar levels and returns the bass energy (0-1). */
  private readBands(analyser: AnalyserNode | undefined, time: number, elapsed: number): number {
    if (analyser) {
      if (this.spectrum?.length !== analyser.frequencyBinCount) this.spectrum = new Uint8Array(analyser.frequencyBinCount);
      if (this.waveform?.length !== analyser.fftSize) this.waveform = new Uint8Array(analyser.fftSize);
      analyser.getByteFrequencyData(this.spectrum);
      analyser.getByteTimeDomainData(this.waveform);
    }
    const spectrum = this.spectrum;
    const bars = this.levels.length;
    const binHz = analyser && spectrum ? analyser.context.sampleRate / 2 / spectrum.length : 1;
    const attack = 1 - Math.exp(-elapsed / BAR_ATTACK);
    const release = Math.pow(0.5, elapsed / BAR_RELEASE);
    const adapt = 1 - Math.pow(0.5, elapsed / BAND_ADAPT);
    const span = MAX_HZ / MIN_HZ;
    let bass = 0;
    const bassBars = Math.max(2, Math.round(bars / 7));
    for (let bar = 0; bar < bars; bar += 1) {
      let target: number;
      if (analyser && spectrum) {
        // Log-spaced bands; a band narrower than one bin reads that bin.
        const low = MIN_HZ * span ** (bar / bars);
        const high = MIN_HZ * span ** ((bar + 1) / bars);
        const from = Math.max(1, Math.floor(low / binHz));
        const to = Math.max(from + 1, Math.ceil(high / binHz));
        let peak = 0;
        for (let bin = from; bin < to && bin < spectrum.length; bin += 1) peak = Math.max(peak, spectrum[bin]!);
        const raw = peak / 255;
        // How far the band stands above or below its own recent level.
        const mean = this.means[bar]! + (raw - this.means[bar]!) * adapt;
        const spread = this.spreads[bar]! + (Math.abs(raw - mean) - this.spreads[bar]!) * adapt;
        this.means[bar] = mean;
        this.spreads[bar] = spread;
        const deviation = (raw - mean) / Math.max(MIN_SPREAD, spread * 2);
        const motion = Math.max(0, Math.min(1, 0.35 + deviation * 0.5));
        // Near-silent bands are not stretched into full-height noise.
        const gate = Math.max(0, Math.min(1, (raw - 0.2) / 0.3));
        const loudness = raw ** 2.2 * (1 + bar / bars * 0.6);
        target = loudness * 0.35 + motion * gate * 0.65;
      } else {
        // Idle swell while paused or without audio.
        target = 0.06 + 0.05 * Math.sin(time * 1.3 + bar * 0.3) + 0.03 * Math.sin(time * 2.7 - bar * 0.7);
      }
      target = Math.max(0, Math.min(1, target));
      const level = this.levels[bar]!;
      this.levels[bar] = target > level ? level + (target - level) * attack : target + (level - target) * release;
      const current = this.levels[bar]!;
      if (current >= this.peaks[bar]!) {
        this.peaks[bar] = current;
        this.peakHold[bar] = PEAK_HOLD;
        this.peakSpeed[bar] = 0;
      } else if (this.peakHold[bar]! > 0) {
        this.peakHold[bar] = this.peakHold[bar]! - elapsed;
      } else {
        this.peakSpeed[bar] = this.peakSpeed[bar]! + PEAK_GRAVITY * elapsed;
        this.peaks[bar] = Math.max(current, this.peaks[bar]! - this.peakSpeed[bar]! * elapsed);
      }
      if (bar < bassBars) bass += current / bassBars;
    }
    return bass;
  }

  private drawGrid(speed: number): void {
    const context = this.context;
    const u = this.unit;
    const horizon = this.horizon;
    const floor = this.height - horizon;
    const centre = this.width / 2;
    this.phase = (this.phase + speed) % 1;
    context.fillStyle = this.colors.accent;
    // Horizontal lines rush toward the viewer.
    for (let line = 0; line < 14; line += 1) {
      const depth = (line + this.phase) / 14;
      context.globalAlpha = 0.12 + depth * 0.6;
      context.fillRect(0, horizon + Math.round(floor * depth ** 2.3), this.width, Math.max(1, Math.round(u * (0.6 + depth))));
    }
    // Vertical lines fan out from the vanishing point.
    context.globalAlpha = 0.45;
    context.strokeStyle = this.colors.accent;
    context.lineWidth = u;
    context.beginPath();
    const spacingTop = this.width / 54;
    const spacingBottom = this.width / 9;
    for (let column = -12; column <= 12; column += 1) {
      context.moveTo(centre + column * spacingTop, horizon);
      context.lineTo(centre + column * spacingBottom, this.height);
    }
    context.stroke();
    context.globalAlpha = 1;
  }

  private drawWave(): void {
    const waveform = this.waveform;
    if (!waveform) return;
    const context = this.context;
    const u = this.unit;
    const middle = this.horizon * 0.42;
    const amplitude = this.horizon * 0.3;
    context.strokeStyle = this.colors.accent3;
    context.globalAlpha = 0.75;
    context.lineWidth = 2 * u;
    context.lineJoin = "round";
    context.beginPath();
    const points = Math.min(waveform.length, Math.round(this.width / (3 * u)));
    for (let point = 0; point <= points; point += 1) {
      const sample = (waveform[Math.min(waveform.length - 1, Math.floor(point / points * waveform.length))]! - 128) / 128;
      const x = point / points * this.width;
      const y = middle + sample * amplitude;
      if (point === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.stroke();
    context.globalAlpha = 1;
  }

  private drawBars(): void {
    const context = this.context;
    const u = this.unit;
    const horizon = this.horizon;
    const bars = this.levels.length;
    const usable = this.width * 0.9;
    const gap = Math.max(2, Math.round(4 * u));
    const barWidth = Math.max(2, Math.floor((usable - gap * (bars - 1)) / bars));
    const left = Math.round((this.width - (barWidth * bars + gap * (bars - 1))) / 2);
    const block = Math.max(2, Math.round(5 * u));
    const blockGap = Math.max(1, Math.round(2 * u));
    const pitch = block + blockGap;
    // Bars stop short of the top edge, which carries the view's caption.
    const tallest = Math.max(1, Math.floor((horizon - 44 * u) / pitch));
    const base = horizon - 3 * u;
    for (let bar = 0; bar < bars; bar += 1) {
      const x = left + bar * (barWidth + gap);
      const exact = this.levels[bar]! * tallest;
      const blocks = Math.floor(exact);
      // The topmost block fades in and out with the level, so bars glide instead of stepping.
      for (let index = 0; index <= blocks && index < tallest; index += 1) {
        const alpha = index < blocks ? 1 : exact - blocks;
        if (alpha < 0.02) continue;
        const height = index / tallest;
        context.globalAlpha = alpha;
        context.fillStyle = height > 0.72 ? this.colors.accent3 : height > 0.4 ? this.colors.accent : this.colors.accent2;
        context.fillRect(x, base - (index + 1) * pitch, barWidth, block);
      }
      context.globalAlpha = 1;
      // Reflection on the floor, fading with depth.
      if (blocks > 0) {
        context.fillStyle = this.colors.accent2;
        context.globalAlpha = 0.14;
        const reflected = Math.min(blocks, Math.floor((this.height - horizon) / pitch / 2));
        for (let index = 0; index < reflected; index += 1) {
          context.fillRect(x, horizon + 3 * u + index * pitch, barWidth, block - blockGap);
        }
        context.globalAlpha = 1;
      }
      const peak = Math.round(this.peaks[bar]! * tallest);
      if (peak > 0) {
        context.fillStyle = this.colors.text;
        context.fillRect(x, base - (peak + 1) * pitch, barWidth, Math.max(2, Math.round(2 * u)));
      }
    }
  }
}

function mixHex(left: string, right: string, amount: number): string {
  const a = hexChannels(left);
  const b = hexChannels(right);
  return `#${a.map((channel, index) => Math.round(channel + (b[index]! - channel) * amount).toString(16).padStart(2, "0")).join("")}`;
}

function hexChannels(hex: string): number[] {
  const value = Number.parseInt(hex.slice(1, 7), 16) || 0;
  return [value >> 16 & 255, value >> 8 & 255, value & 255];
}
