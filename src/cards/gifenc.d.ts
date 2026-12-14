declare module 'gifenc' {
  export function GIFEncoder(): {
    writeFrame(pixels: Uint8Array, width: number, height: number, options: {
      palette?: number[][]; delay: number; transparent: boolean; transparentIndex: number; dispose: number; repeat: number;
    }): void;
    finish(): void;
    bytesView(): Uint8Array;
    bytes(): Uint8Array;
  };
  export function quantize(rgba: Uint8Array, max: number): number[][];
  export function applyPalette(rgba: Uint8Array, palette: number[][]): Uint8Array;
}
