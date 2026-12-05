/**
 * Hue sliders for the accent, text and border colours. Each group rotates the
 * theme's own colours in OKLCH, so lightness (and contrast) stays as the theme
 * set it; near-grey text and borders get a little chroma so the hue shows.
 */
export type HueGroup = "accent" | "text" | "lines" | "background";

// "names" take the slider's hue; "shifted" colours turn by the same amount from
// their own hue, so Graphite's library, player and status frames stay distinct.
const GROUPS: Record<HueGroup, { names: string[]; shifted?: string[]; chromaFloor: number }> = {
  accent: { names: ["--accent", "--accent-soft", "--player-accent"], chromaFloor: 0 },
  text: { names: ["--text", "--text-soft", "--text-faint", "--muted"], chromaFloor: 0.03 },
  lines: { names: ["--line", "--line-strong", "--track"], shifted: ["--box-library", "--box-player", "--box-status"], chromaFloor: 0.05 },
  // Dark grounds take only a little chroma, so they stay calm behind the text.
  background: { names: ["--bg", "--surface", "--surface-2", "--surface-3", "--panel", "--hdr-bg"], chromaFloor: 0.02 }
};
const STORAGE_KEY = "flac-cast-color-hues";
// The out-of-the-box tuning: green accent on cool blue-grey text, lines and grounds.
const DEFAULT_HUES: Readonly<Partial<Record<HueGroup, number>>> = { accent: 140, text: 255, lines: 266, background: 254 };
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
  Object.assign(hues, DEFAULT_HUES);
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
  for (const { names, shifted = [] } of Object.values(GROUPS)) for (const name of [...names, ...shifted].filter(tuned)) root.style.removeProperty(name);
  const computed = getComputedStyle(root);
  for (const [group, { names, shifted = [], chromaFloor }] of Object.entries(GROUPS) as Array<[HueGroup, typeof GROUPS[HueGroup]]>) {
    const baseHue = readHue(names[0]!);
    baseHues[group] = baseHue;
    const hue = hues[group];
    if (hue === undefined) continue;
    const chroma = chromaFloor > 0 ? `max(c, ${chromaFloor})` : "c";
    for (const name of names.filter(tuned)) {
      const base = computed.getPropertyValue(name).trim();
      if (base) root.style.setProperty(name, `oklch(from ${base} l ${chroma} ${hue})`);
    }
    for (const name of shifted) {
      const base = computed.getPropertyValue(name).trim();
      if (base) root.style.setProperty(name, `oklch(from ${base} l c calc(h + ${hue - baseHue}))`);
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
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === null) return { ...DEFAULT_HUES };
    const stored = JSON.parse(saved) as Record<string, unknown>;
    const result: Partial<Record<HueGroup, number>> = {};
    for (const group of Object.keys(GROUPS) as HueGroup[]) {
      const value = stored[group];
      if (typeof value === "number" && Number.isFinite(value)) result[group] = value;
    }
    return result;
  } catch {
    return { ...DEFAULT_HUES };
  }
}

function saveHues(): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(hues));
}
