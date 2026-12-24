/**
 * A photo as it is sent: small enough for a weak connection, large enough to read the counter of a pump on it. The
 * phone turns it the right way up while it draws it, and nothing but the picture is left in it (no place, no date).
 */

const LONG_SIDE = 1280;
const QUALITY = 0.72;

/** The size a picture is drawn at: never larger than it is. */
export function fitted(width: number, height: number, longSide = LONG_SIDE): { width: number; height: number } {
  const scale = Math.min(1, longSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The bytes of a data address, still in base64. */
export const bytesOf = (dataUrl: string): string => dataUrl.slice(dataUrl.indexOf(",") + 1);

/** The picture of a file as a JPEG in a data address. Throws when the file is no picture the phone can read. */
export async function shrinkPhoto(file: File): Promise<string> {
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    Object.assign(canvas, fitted(image.width, image.height));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("no canvas");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", QUALITY);
  } finally {
    image.close();
  }
}
