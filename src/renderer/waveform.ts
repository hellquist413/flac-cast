import type { AudioEnvelope } from "../shared/contracts.js";

const BAR_WIDTH = 2;
const BAR_GAP = 1;

/**
 * Averages the envelope into `bars` columns over the track's duration and
 * stretches the result so quiet and loud passages stay apart (0 = no audio).
 */
export function waveformBars(envelope: AudioEnvelope, bars: number, durationSeconds?: number): Float32Array {
  const { levels, step } = envelope;
  const total = durationSeconds && durationSeconds > 0 ? durationSeconds : levels.length * step;
  const result = new Float32Array(Math.max(0, bars));
  for (let bar = 0; bar < result.length; bar += 1) {
    const start = Math.floor(bar / result.length * total / step);
    const end = Math.max(start + 1, Math.floor((bar + 1) / result.length * total / step));
    let sum = 0;
    let count = 0;
    for (let index = start; index < end && index < levels.length; index += 1) {
      sum += levels[index]!;
      count += 1;
    }
    result[bar] = count > 0 ? sum / count : 0;
  }
  const audible = Array.from(result).filter((value) => value > 0).sort((left, right) => left - right);
  if (audible.length === 0) return result;
  const low = audible[Math.floor(audible.length * 0.05)]!;
  const span = Math.max(1e-3, audible[audible.length - 1]! - low);
  for (let bar = 0; bar < result.length; bar += 1) {
    if (result[bar]! > 0) result[bar] = 0.15 + 0.85 * Math.min(1, Math.max(0, (result[bar]! - low) / span));
  }
  return result;
}

/**
 * Draws a track's waveform on a canvas under a range input. The input stays the
 * control (keyboard, seeking, accessibility); the canvas only shows the audio.
 * Colours come from CSS: --wave-stops ("|"-separated, played part) and --wave-rest.
 */
export class Waveform {
  private envelope?: AudioEnvelope;
  private duration?: number;
  private fraction = 0;
  private drawnBar = -1;

  constructor(private readonly wrapper: HTMLElement, private readonly canvas: HTMLCanvasElement) {
    new ResizeObserver(() => this.draw()).observe(wrapper);
  }

  setEnvelope(envelope: AudioEnvelope | undefined, durationSeconds?: number): void {
    this.envelope = envelope;
    this.duration = durationSeconds;
    this.wrapper.classList.toggle("has-waveform", Boolean(envelope));
    this.draw();
  }

  setProgress(fraction: number): void {
    this.fraction = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0));
    // Redraw only when the played edge crosses into another bar.
    const bar = Math.floor(this.fraction * this.canvas.clientWidth / (BAR_WIDTH + BAR_GAP));
    if (bar !== this.drawnBar) this.draw();
  }

  draw(): void {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const context = this.canvas.getContext("2d");
    if (!context || width === 0 || height === 0) return;
    const scale = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(width * scale) || this.canvas.height !== Math.round(height * scale)) {
      this.canvas.width = Math.round(width * scale);
      this.canvas.height = Math.round(height * scale);
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, height);
    if (!this.envelope) return;

    const style = getComputedStyle(this.wrapper);
    const stops = style.getPropertyValue("--wave-stops").split("|").map((color) => color.trim()).filter(Boolean);
    const rest = style.getPropertyValue("--wave-rest").trim() || "#555";
    const played = context.createLinearGradient(0, 0, width, 0);
    if (stops.length === 0) stops.push("#fff");
    stops.forEach((color, index) => played.addColorStop(stops.length === 1 ? 0 : index / (stops.length - 1), color));

    const pitch = BAR_WIDTH + BAR_GAP;
    const bars = waveformBars(this.envelope, Math.floor(width / pitch), this.duration);
    const edge = this.fraction * width;
    this.drawnBar = Math.floor(edge / pitch);
    for (let bar = 0; bar < bars.length; bar += 1) {
      const x = bar * pitch;
      const barHeight = Math.max(1, Math.round(bars[bar]! * height));
      context.fillStyle = x < edge ? played : rest;
      context.fillRect(x, Math.round((height - barHeight) / 2), BAR_WIDTH, barHeight);
    }
  }
}
