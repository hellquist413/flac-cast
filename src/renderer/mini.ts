import type { MiniPlayerApi, MiniPlayerState } from "../shared/contracts.js";
import { applyDocumentTranslations, getLanguage, setLanguage, t } from "./i18n.js";

declare global {
  interface Window {
    miniPlayer: MiniPlayerApi;
  }
}

const api = window.miniPlayer;
const artwork = document.querySelector<HTMLElement>("#mini-artwork")!;
const title = document.querySelector<HTMLElement>("#mini-title")!;
const artist = document.querySelector<HTMLElement>("#mini-artist")!;
const progress = document.querySelector<HTMLInputElement>("#mini-progress")!;
const time = document.querySelector<HTMLElement>("#mini-time")!;
const duration = document.querySelector<HTMLElement>("#mini-duration")!;
const previous = document.querySelector<HTMLButtonElement>("#mini-previous")!;
const toggle = document.querySelector<HTMLButtonElement>("#mini-toggle")!;
const next = document.querySelector<HTMLButtonElement>("#mini-next")!;
const placeholder = artwork.innerHTML;
let dragging = false;
let shownArtwork: string | undefined;

applyDocumentTranslations();
previous.addEventListener("click", () => api.command("previous"));
toggle.addEventListener("click", () => api.command("toggle"));
next.addEventListener("click", () => api.command("next"));
document.querySelector("#mini-open")!.addEventListener("click", () => api.command("open"));
progress.addEventListener("input", () => {
  dragging = true;
  time.textContent = formatTime(Number(progress.value));
  setProgress(Number(progress.value), Number(progress.max));
});
progress.addEventListener("change", () => {
  dragging = false;
  api.seek(Number(progress.value));
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") api.command("hide");
  else if (event.code === "Space" && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault();
    api.command("toggle");
  }
});
api.onState(render);

function render(state: MiniPlayerState): void {
  if (state.language !== getLanguage()) setLanguage(state.language);
  document.documentElement.dataset.theme = state.theme;
  if (state.font) document.documentElement.style.setProperty("--user-font", state.font);
  else document.documentElement.style.removeProperty("--user-font");

  title.textContent = state.hasTrack ? state.title ?? "" : t("noTrackSelected");
  title.title = title.textContent;
  artist.textContent = state.hasTrack ? state.artist ?? "" : "";
  if (state.artworkUrl !== shownArtwork) {
    shownArtwork = state.artworkUrl;
    if (state.artworkUrl) {
      const image = document.createElement("img");
      image.alt = "";
      image.src = state.artworkUrl;
      artwork.replaceChildren(image);
    } else artwork.innerHTML = placeholder;
  }

  const total = state.duration;
  progress.disabled = !state.hasTrack || total <= 0;
  progress.max = String(Math.max(1, total));
  if (!dragging) {
    progress.value = String(Math.min(state.currentTime, total));
    time.textContent = formatTime(state.currentTime);
    setProgress(state.currentTime, total);
  }
  duration.textContent = formatTime(total);
  previous.disabled = !state.canGoPrevious;
  next.disabled = !state.canGoNext;
  toggle.disabled = !state.hasTrack;
  toggle.querySelector("use")!.setAttribute("href", state.isPlaying ? "#icon-pause" : "#icon-play");
  toggle.classList.toggle("playing", state.isPlaying);
}

function setProgress(value: number, maximum: number): void {
  const percent = maximum > 0 ? Math.max(0, Math.min(100, value / maximum * 100)) : 0;
  progress.style.setProperty("--range-progress", `${percent}%`);
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole % 3600 / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}
