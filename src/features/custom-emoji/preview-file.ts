import { pngChunks, walkGif } from "../messages/image-metadata";
import { imageType } from "../relay/attachment-limits";

const MAX_BYTES = 128_000;
const MAX_EDGE = 512;
const MAX_FRAMES = 60;

const validSize = (width: number, height: number) =>
  width > 0 && height > 0 && width <= MAX_EDGE && height <= MAX_EDGE;

/** Read only bounded preview files. Leave the original bytes untouched. */
export async function validEmojiPreview(file: File): Promise<boolean> {
  if (!(file instanceof File) || !file.size || file.size >= MAX_BYTES)
    return false;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type = imageType(bytes.subarray(0, 32));
    if (type !== file.type) return false;
    const header = new DataView(bytes.buffer);
    if (type === "image/png") {
      const chunks = pngChunks(bytes);
      const first = chunks[0];
      const end = chunks.at(-1);
      return (
        first?.kind === "IHDR" &&
        first.payload.length === 13 &&
        validSize(header.getUint32(16), header.getUint32(20)) &&
        chunks.some((chunk) => chunk.kind === "IDAT" && chunk.payload.length) &&
        !chunks.some((chunk) => chunk.kind === "acTL") &&
        end?.kind === "IEND" &&
        end.payload.length === 0 &&
        end.raw.byteOffset + end.raw.byteLength === bytes.byteLength
      );
    }
    if (type === "image/gif") {
      const width = header.getUint16(6, true);
      const height = header.getUint16(8, true);
      if (!validSize(width, height)) return false;
      let frames = 0;
      const end = walkGif(bytes, (block, frame) => {
        if (!frame) return;
        const offset = block.byteOffset;
        const left = header.getUint16(offset + 1, true);
        const top = header.getUint16(offset + 3, true);
        const frameWidth = header.getUint16(offset + 5, true);
        const frameHeight = header.getUint16(offset + 7, true);
        if (
          !validSize(frameWidth, frameHeight) ||
          left + frameWidth > width ||
          top + frameHeight > height ||
          ++frames > MAX_FRAMES
        )
          throw new Error("GIF preview exceeds its frame bounds");
      });
      return frames > 0 && end === bytes.byteLength;
    }
  } catch {
    return false;
  }
  return false;
}
