export type TitlePartKind = "title" | "artist" | "paren" | "separator" | "number";
export type TitlePart = { kind: TitlePartKind; text: string };

// Bracketed asides, spaced dashes or bars, underscores, and free-standing numbers.
const TOKEN = /(\([^()]*\)|\[[^\]]*\])|(\s[-–—|·]\s|_+)|((?<!\p{L})\d+(?:[.:]\d+)*(?!\p{L}))/gu;
const DASH = /^\s[-–—]\s$/;

/**
 * Splits a track title into parts the list colours differently. Text before a
 * spaced dash is the artist when the tags have none, or when it names the
 * tagged artist ("Artist - Title" file names).
 */
export function splitTitle(title: string, artist?: string): TitlePart[] {
  const parts: TitlePart[] = [];
  let last = 0;
  for (const match of title.matchAll(TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ kind: "title", text: title.slice(last, index) });
    parts.push({ kind: match[1] ? "paren" : match[2] ? "separator" : "number", text: match[0] });
    last = index + match[0].length;
  }
  if (last < title.length) parts.push({ kind: "title", text: title.slice(last) });

  const dash = parts.findIndex((part) => part.kind === "separator" && DASH.test(part.text));
  if (dash > 0) {
    const before = parts.slice(0, dash).map((part) => part.text).join("").trim().toLocaleLowerCase();
    const tagged = artist?.trim().toLocaleLowerCase();
    if (!tagged || before === tagged) {
      for (const part of parts.slice(0, dash)) if (part.kind === "title") part.kind = "artist";
    }
  }
  return merge(parts);
}

function merge(parts: TitlePart[]): TitlePart[] {
  const result: TitlePart[] = [];
  for (const part of parts) {
    const previous = result.at(-1);
    if (previous && previous.kind === part.kind) previous.text += part.text;
    else result.push({ ...part });
  }
  return result;
}
