export type VisionImage = { mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: Buffer }

const TYPES: Record<string, VisionImage["mimeType"]> = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }
const MAX_BASE64_BYTES = 5 * 1024 * 1024
const MAX_SIDE_PX = 8000

export const VISION_MAX_BYTES = Math.floor(MAX_BASE64_BYTES / 4) * 3
export const NOT_SHOWN = "it is too large, damaged, or not a PNG, JPEG, GIF or WebP image"

export async function visionImage(data: Buffer): Promise<VisionImage | null> {
  if (data.length > VISION_MAX_BYTES) return null
  const { default: sharp } = await import("sharp")
  try {
    const image = sharp(data, { animated: true, limitInputPixels: MAX_SIDE_PX * MAX_SIDE_PX })
    const { format, width, pageHeight, height } = await image.metadata()
    const mimeType = TYPES[format]
    if (!mimeType || width > MAX_SIDE_PX || (pageHeight ?? height) > MAX_SIDE_PX) return null
    await image.stats()
    return { mimeType, data }
  } catch {
    return null
  }
}
