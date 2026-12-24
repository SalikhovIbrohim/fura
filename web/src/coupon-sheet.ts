import type jsQR from "jsqr";

/**
 * Reading the coupons off the picture the seller sends (docs/spec.md, section 23): a sheet of twenty QR codes or so.
 * It happens in the browser of the owner: the picture goes nowhere, only the codes are sent to the server.
 */

const WIDTH_MAX = 1600;
const WIDTH_MIN = 900;
/**
 * The reader finds one code in a picture, so the sheet is walked through in overlapping squares: the share of its width
 * they take, and the part of a square they move by. The last ones move in small steps: a code that fell between the
 * squares of the first is caught by them.
 */
const SQUARES = [
  [1, 2],
  [0.5, 2],
  [0.34, 2],
  [0.24, 2],
  [0.18, 2],
  [0.3, 5],
  [0.22, 5],
] as const;
const SMALLEST = 60;
/** A code shorter than this is a misreading, not a coupon. */
const SHORTEST_CODE = 6;
/** After this many milliseconds of work the page gets its breath: the count on it moves. */
const BREATH_MS = 40;

export type Pixels = { width: number; height: number; read: (x: number, y: number, width: number, height: number) => Uint8ClampedArray };
export type Reader = (data: Uint8ClampedArray, width: number, height: number) => { data: string; x: number; y: number; middleX: number; middleY: number } | null;

/** The codes of a sheet in the order they stand on it, row by row. `found` hears how many there are so far. */
export async function readSheet(sheet: Pixels, reader: Reader, found: (count: number) => void, signal: AbortSignal): Promise<string[]> {
  const { width, height } = sheet;
  const codes = new Map<string, { x: number; y: number; middleX: number; middleY: number }>();
  let since = performance.now();
  for (const [share, part] of SQUARES) {
    const size = Math.round(width * share);
    const step = Math.max(1, Math.floor(size / part));
    for (let y = 0; ; y += step) {
      for (let x = 0; x === 0 || x < width - size / 2; x += step) {
        const [w, h] = [Math.min(size, width - x), Math.min(size, height - y)];
        if (w < SMALLEST || h < SMALLEST) continue;
        // A small step around a code that is read already would only read it again.
        if (part > 2 && [...codes.values()].some((code) => Math.abs(code.middleX - x - w / 2) < size / 4 && Math.abs(code.middleY - y - h / 2) < size / 4)) continue;
        const code = reader(sheet.read(x, y, w, h), w, h);
        const text = code?.data.trim() ?? "";
        if (code && text.length >= SHORTEST_CODE && !codes.has(text)) {
          codes.set(text, { x: x + code.x, y: y + code.y, middleX: x + code.middleX, middleY: y + code.middleY });
          found(codes.size);
        }
        if (performance.now() - since > BREATH_MS) {
          await new Promise((resolve) => setTimeout(resolve));
          since = performance.now();
          if (signal.aborted) return [];
        }
      }
      if (y + size >= height) break;
    }
  }
  // Codes of one row do not stand at quite the same height on a photo.
  const row = height / Math.max(12, (height / width) * 12);
  return [...codes].sort(([, a], [, b]) => (Math.abs(a.y - b.y) > row ? a.y - b.y : a.x - b.x)).map(([text]) => text);
}

async function pixelsOf(file: File): Promise<Pixels> {
  const image = await createImageBitmap(file);
  const scale = image.width > WIDTH_MAX ? WIDTH_MAX / image.width : image.width < WIDTH_MIN ? WIDTH_MIN / image.width : 1;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no canvas");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return { width: canvas.width, height: canvas.height, read: (x, y, width, height) => context.getImageData(x, y, width, height).data };
}

/** The codes of all the pictures picked, each once. The reader is loaded here: nobody but the owner needs it. */
export async function readPictures(files: readonly File[], found: (count: number) => void, signal: AbortSignal): Promise<string[]> {
  const read: typeof jsQR = (await import("jsqr")).default;
  const reader: Reader = (data, width, height) => {
    const code = read(data, width, height, { inversionAttempts: "dontInvert" });
    if (!code) return null;
    const { topLeftCorner: from, bottomRightCorner: to } = code.location;
    return { data: code.data, x: from.x, y: from.y, middleX: (from.x + to.x) / 2, middleY: (from.y + to.y) / 2 };
  };
  const all = new Set<string>();
  for (const file of files) {
    const before = all.size;
    for (const code of await readSheet(await pixelsOf(file), reader, (count) => found(before + count), signal)) all.add(code);
  }
  return [...all];
}
