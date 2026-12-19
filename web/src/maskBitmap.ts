import type { MaskPatch } from "./types";
import type { MaskRaster } from "./maskEditing";

export type DisplayMask = MaskRaster & { href: string; color: string };

export function tintMask(raster: MaskRaster, color: string): DisplayMask {
  const { width, height, pixels } = raster;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("無法建立遮罩畫布");
  const image = ctx.createImageData(width, height);
  const rgb = parseInt(color.slice(1), 16);
  for (let i = 0; i < pixels.length; i++) {
    const j = i * 4;
    image.data[j] = rgb >> 16;
    image.data[j + 1] = (rgb >> 8) & 255;
    image.data[j + 2] = rgb & 255;
    image.data[j + 3] = pixels[i];
  }
  ctx.putImageData(image, 0, 0);
  const href = canvas.toDataURL();
  if (!href.startsWith("data:image/png;base64,")) throw new Error("無法顯示遮罩");
  return { ...raster, href, color };
}

/** The service validates the PNG. Keep a one-byte hit map separate from the colored overlay. */
export async function displayMask(patch: MaskPatch, color: string): Promise<DisplayMask> {
  const { x, y, width, height } = patch;
  const bytes = Uint8Array.from(atob(patch.png_base64), c => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }), { colorSpaceConversion: "none" });
  const pixels = new Uint8Array(width * height);
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw new Error("遮罩尺寸不符");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("無法建立遮罩畫布");
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, width, height);
    let foreground = 0;
    for (let i = 0; i < pixels.length; i++) {
      const j = i * 4, v = image.data[j];
      if ((v !== 0 && v !== 1 && v !== 255) || image.data[j + 1] !== v || image.data[j + 2] !== v ||
          image.data[j + 3] !== 255 || (v && foreground && foreground !== v)) throw new Error("遮罩像素無效");
      if (v) foreground = v;
      pixels[i] = v ? 255 : 0;
    }
    if (!foreground) throw new Error("遮罩沒有前景");
    canvas.width = 0;
  } finally {
    bitmap.close();
  }
  return tintMask({ x, y, width, height, pixels }, color);
}

function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(data.length + 12);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  let crc = -1;
  for (const byte of out.subarray(4, -4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  view.setUint32(out.length - 4, ~crc);
  return out;
}

/** Canvas PNG export is RGBA. LabelMe requires one 8-bit grayscale channel. */
export async function encodeMask({ width, height, pixels }: MaskRaster): Promise<string> {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  const rows = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    // The zero filter byte precedes each scanline.
    rows.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const stream = new Response(rows).body!.pipeThrough(new CompressionStream("deflate"));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  const parts = [Uint8Array.of(137,80,78,71,13,10,26,10), chunk("IHDR", header),
    chunk("IDAT", compressed), chunk("IEND", new Uint8Array())];
  let binary = "";
  for (const part of parts) for (let i = 0; i < part.length; i += 16384) {
    binary += String.fromCharCode(...part.subarray(i, i + 16384));
  }
  return btoa(binary);
}
