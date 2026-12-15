/**
 * Pixel mascot for `orq dash`: the orc conductor from docs/img/orq-logo.svg, redrawn as a small grid so it can swap
 * pose by state. Each pose is a 10x12 character grid (one letter per pixel, space = transparent) sharing every row
 * except the accessory (baton/sweat/zzz), eyes, mouth and arms; a run-length encoder turns a grid into `<rect>`s, one
 * per horizontal run of the same color, in the style of the logo. Colors are the palette from docs/img/orq-logo.svg —
 * replace this module wholesale once the official art lands; nothing outside it knows the grid shape.
 */

const INK: Record<string, string> = {
  K: "#18161e", // outline
  L: "#9bd14a", // face, light
  M: "#6aa531", // face, mid
  D: "#3f6e26", // face, dark / shut-eye band
  J: "#3e3c4c", // jacket
  S: "#68647c", // lapel / collar
  W: "#f0ece0", // shirt front / bright mouth
  R: "#d63428", // bow tie
  B: "#965c30", // baton
  Y: "#e2b246", // alert accent
  Z: "#68647c", // sweat drop / zzz marks
};

const HEAD_TOP = "  KKKKKK  ";
const HEAD_LIGHT = " KLLLLLLK ";
const HEAD_SHADE = " KLMMMMLK ";
const CHEEK = " KMLLLLMK ";
const CHIN = "   KKKK   ";
const COLLAR = "  SJJJJS  ";
const WAIST = "  JJJJJJ  ";
const LEGS = "   KKKK   ";

const EYES = { running: " KLLLLLLK ", idle: " KMMMMMMK ", alert: " KYMMMMYK ", offline: " KDDDDDDK " };
const MOUTH = { running: "  KWWWWK  ", idle: "  KDDDDK  ", alert: "  KWDDWK  ", offline: "  K    K  " };
const TORSO = { running: " KJWRRWJK ", idle: " KJWRRWJK ", offline: " KJWRRWJK ", alert: "JKJWRRWJKJ" };
const ACCESSORY = { running: "       B  ", idle: "          ", alert: "       Z  ", offline: "  Z     Z " };

export type Pose = "running" | "idle" | "alert" | "offline";
const POSES: Pose[] = ["running", "idle", "alert", "offline"];

function grid(pose: Pose): string[] {
  return [ACCESSORY[pose], HEAD_TOP, HEAD_LIGHT, HEAD_SHADE, EYES[pose], CHEEK, MOUTH[pose], CHIN, COLLAR, TORSO[pose], WAIST, LEGS];
}

/** Run-length encodes a character grid into one `<rect>` per horizontal run of a non-blank color. */
function rle(rows: string[]): string {
  const out: string[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const ch = row[x];
      if (ch === " ") { x++; continue; }
      let w = 1;
      while (row[x + w] === ch) w++;
      out.push(`<rect x="${x}" y="${y}" width="${w}" height="1" fill="${INK[ch]}"/>`);
      x += w;
    }
  });
  return out.join("");
}

const WIDTH = 10, HEIGHT = 12;

/** One `<svg class="pose-<name>">` per pose, all sized the same; the page toggles visibility by class. */
export function mascotSvgs(): string {
  return POSES.map((pose) => `<svg class="pose pose-${pose}" viewBox="0 0 ${WIDTH} ${HEIGHT}" shape-rendering="crispEdges" aria-hidden="true">${rle(grid(pose))}</svg>`).join("");
}

/** Inline data-URI favicon: just the head (idle face), cropped from the same grid. */
export function faviconDataUri(): string {
  const rows = grid("idle").slice(1, 8); // head top through chin
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} 7" shape-rendering="crispEdges">${rle(rows)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
