/**
 * Give an SVG document an explicit pixel size (width/height on the root element), replacing any
 * it has. Used to make the browser rasterise at the target resolution instead of upscaling.
 * Keeps the result well-formed: attributes stay whitespace-separated (a missing space makes
 * the browser refuse to decode the image at all).
 */
export function withSvgSize(svg: string, width: number, height: number): string {
  return svg.replace(/<svg\b([^>]*)>/, (_, attrs: string) => `<svg width="${width}" height="${height}"${attrs.replace(/\s(?:width|height)="[^"]*"/g, '')}>`);
}
