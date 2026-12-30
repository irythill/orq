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
function rle(rows: string[], colors: Record<string, string> = INK): string {
  const out: string[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const ch = row[x];
      if (ch === " ") { x++; continue; }
      let w = 1;
      while (row[x + w] === ch) w++;
      out.push(`<rect x="${x}" y="${y}" width="${w}" height="1" fill="${colors[ch] ?? INK[ch]}"/>`);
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

export const CAMP_SPRITE_GRIDS: Record<string, string[]> = {
  ready: ["    HHHHHH      ", "   HHHHHHHH     ", " GGhGGGGGGhGG   ", "  gGWKGGWKGg    ", "   GGGggGGG     ", "   GWGKKGWG     ", "    gGGGGg      ", "   HHHHHHHH     ", "  GHHHHHHHHG    ", "  GhhhWWhhhG    ", "   HHHHHHHH     ", "   KK    KK     "],
  up: ["    HHHHHH  AAA ", "   HHHHHHHH AAA ", " GGhGGGGGGhGGB  ", "  gGWKGGWKGg B  ", "   GGGggGGG  B  ", "   GWGKKGWG  B  ", "    gGGGGg  GG  ", "   HHHHHHHHGG   ", "  GHHHHHHHH     ", "  GhhhWWhhh     ", "   HHHHHHHH     ", "   KK    KK     "],
  down: ["    HHHHHH      ", "   HHHHHHHH     ", " GGhGGGGGGhGG   ", "  gGWKGGWKGg    ", "   GGGggGGG     ", "   GWGKKGWG     ", "    gGGGGg      ", "   HHHHHHHHG    ", "  GHHHHHHHHGG   ", "  GhhhWWhhh GBAA", "   HHHHHHHH  BAA", "   KK    KK     "],
  tent: ["                ", "       BB       ", "       HH       ", "      HHHH      ", "      HHHH      ", "     HHhhHH     ", "     HHKKHH     ", "    HHhKKhHH    ", "    HHKKKKHH    ", "   HHhKKKKhHH   ", "   HHKKKKKKHH   ", "  HHhKKKKhHH    "],
  fire: ["    f     ", "   ff  f  ", "  fFf ff  ", "  fFFfFf  ", " ffFFFFff ", " fFFWWFFf ", "  BBbbBB  ", " bbBBBBbb "],
  fire2: ["     f    ", "  f  ff   ", "  ff fFf  ", "  fFfFFf  ", " ffFFFFff ", " fFFWWFFf ", "  BBbbBB  ", " bbBBBBbb "],
};

/** Renders reusable camp sprites as SVG symbols; tintable pixels use the camp's CSS variables. */
export function campSpriteSymbols(): string {
  const palette: Record<string, string> = {
    H: "var(--orc)", h: "var(--orc-dark)", G: "#7fb63c", g: "#5b8f2c",
    A: "var(--sprite-muted)", K: "var(--sprite-outline)", W: "var(--sprite-white)", L: "var(--sprite-light)",
    M: "var(--sprite-mid)", D: "var(--sprite-dark)", J: "var(--sprite-jacket)", S: "var(--sprite-lapel)",
    R: "var(--sprite-red)", B: "var(--sprite-brown)", b: "var(--sprite-brown-dark)", F: "var(--sprite-gold)", f: "var(--sprite-orange)",
  };
  const symbol = (name: string, rows: string[]) => {
    const width = Math.max(...rows.map((row) => row.length));
    return `<symbol id="orc-${name}" viewBox="0 0 ${width} ${rows.length}" shape-rendering="crispEdges">${rle(rows, palette)}</symbol>`;
  };
  return `<svg class="camp-sprites" aria-hidden="true" focusable="false"><defs>${Object.entries(CAMP_SPRITE_GRIDS).map(([name, rows]) => symbol(name, rows)).join("")}${symbol("head", CAMP_SPRITE_GRIDS.ready.slice(0, 7))}</defs></svg>`;
}

/** Builds the repeating night forest scene using theme variables from the dashboard stylesheet. */
export function campSceneSvg(): string {
  const trees = (id: string, fill: string, width: number, height: number, y: number) => {
    const bands = Array.from({ length: 5 }, (_, i) => {
      const top = i * height / 6, tall = height / 6 + 1, span = (i + 1) * width / 6;
      return `<rect x="${width / 2 - span / 2}" y="${top}" width="${span}" height="${tall}" fill="${fill}"/>`;
    }).join("");
    return `<pattern id="camp-${id}" width="${width}" height="${height}" y="${y}" patternUnits="userSpaceOnUse">${bands}<rect x="0" y="${height * 5 / 6}" width="${width}" height="${height / 6}" fill="${fill}"/></pattern>`;
  };
  const stars = [[4, 14], [11, 34], [23, 10], [37, 26], [52, 12], [66, 30], [78, 9], [89, 24], [96, 40]]
    .map(([x, y]) => `<rect x="${x}%" y="${y}" width="3" height="3" fill="var(--star)"/>`).join("");
  return `<svg class="camp-scene" aria-hidden="true" width="100%" height="118" shape-rendering="crispEdges"><defs>${trees("far", "var(--far)", 72, 42, 26)}${trees("near", "var(--near)", 48, 30, 42)}</defs><rect width="100%" height="118" fill="var(--sky)"/>${stars}<rect y="26" width="100%" height="42" fill="url(#camp-far)"/><rect y="42" width="100%" height="30" fill="url(#camp-near)"/><rect y="70" width="100%" height="48" fill="var(--ground)"/><rect y="70" width="100%" height="3" fill="var(--edge)"/></svg>`;
}

/** Inline data-URI favicon: just the head (idle face), cropped from the same grid. */
export function faviconDataUri(): string {
  const rows = grid("idle").slice(1, 8); // head top through chin
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} 7" shape-rendering="crispEdges">${rle(rows)}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
