/**
 * Hue sliders for the accent, text and border colours. Each group rotates the
 * theme's own colours in OKLCH, so lightness (and contrast) stays as the theme
 * set it; near-grey text and borders get a little chroma so the hue shows.
 */
export type HueGroup = "accent" | "text" | "lines";

const GROUPS: Record<HueGroup, { names: string[]; chromaFloor: number }> = {
  accent: { names: ["--accent", "--accent-soft", "--player-accent"], chromaFloor: 0 },
  text: { names: ["--text", "--text-soft", "--text-faint", "--muted"], chromaFloor: 0.03 },
  lines: { names: ["--line", "--line-strong", "--track"], chromaFloor: 0.05 }
};
const STORAGE_KEY = "flac-cast-color-hues";
const hues = loadHues();
const baseHues: Partial<Record<HueGroup, number>> = {};
// While the artwork sets --player-accent, the tuning leaves it alone.
let playerAccentFromArtwork = false;

export function hueFor(group: HueGroup): number {
  return hues[group] ?? baseHues[group] ?? 0;
}

export function setHue(group: HueGroup, hue: number): void {
  hues[group] = Math.round(((hue % 360) + 360) % 360);
  saveHues();
  applyColorTuning();
}

export function resetHues(): void {
  for (const group of Object.keys(GROUPS) as HueGroup[]) delete hues[group];
  saveHues();
  applyColorTuning();
}

export function setPlayerAccentFromArtwork(active: boolean): void {
  playerAccentFromArtwork = active;
}

/** Re-applies the hues; call after anything that changes the theme's colours. */
export function applyColorTuning(): void {
  const root = document.documentElement;
  const tuned = (name: string) => name !== "--player-accent" || !playerAccentFromArtwork;
  for (const { names } of Object.values(GROUPS)) for (const name of names.filter(tuned)) root.style.removeProperty(name);
  const computed = getComputedStyle(root);
  for (const [group, { names, chromaFloor }] of Object.entries(GROUPS) as Array<[HueGroup, typeof GROUPS[HueGroup]]>) {
    baseHues[group] = readHue(names[0]!);
    const hue = hues[group];
    if (hue === undefined) continue;
    const chroma = chromaFloor > 0 ? `max(c, ${chromaFloor})` : "c";
    for (const name of names.filter(tuned)) {
      const base = computed.getPropertyValue(name).trim();
      if (base) root.style.setProperty(name, `oklch(from ${base} l ${chroma} ${hue})`);
    }
  }
}

/** The OKLCH hue of a theme colour, resolved by the browser. */
function readHue(name: string): number {
  const probe = document.createElement("span");
  probe.style.color = `oklch(from var(${name}) l c h)`;
  document.body.append(probe);
  const match = /oklch\(\s*[\d.]+%?\s+[\d.]+\s+([\d.]+)/.exec(getComputedStyle(probe).color);
  probe.remove();
  return match ? Math.round(Number(match[1])) : 0;
}

function loadHues(): Partial<Record<HueGroup, number>> {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, unknown>;
    const result: Partial<Record<HueGroup, number>> = {};
    for (const group of Object.keys(GROUPS) as HueGroup[]) {
      const value = stored[group];
      if (typeof value === "number" && Number.isFinite(value)) result[group] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function saveHues(): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(hues));
}
