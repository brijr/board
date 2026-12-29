import { deflateSync } from "node:zlib";

/** A PNG of nothing, one bit each, so a large one is still a small file. */
export function blank(width: number, height: number): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4);
    out.set(data, 8);
    out.writeUInt32BE(Bun.hash.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 1;
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.alloc((Math.ceil(width / 8) + 1) * height))), chunk("IEND", new Uint8Array())]);
}

/** A grey JPEG that is gone over this many times, with nothing new in any of them. */
export function layered(width: number, height: number, passes: number, between: number[] = []): Uint8Array<ArrayBuffer> {
  const part = (marker: number, data: number[]) => [0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255, ...data];
  const nothing = Array(Math.ceil((Math.ceil(width / 8) * Math.ceil(height / 8)) / 8)).fill(0);
  const table = (kind: number) => part(0xc4, [kind, 1, ...Array(15).fill(0), 0]);
  const pass = [...between, ...part(0xda, [1, 1, 0, 1, 63, 0]), ...nothing];
  return Buffer.from([
    0xff, 0xd8, ...part(0xdb, [0, ...Array(64).fill(1)]), ...part(0xc2, [8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 0x11, 0]), ...table(0x00), ...table(0x10),
    ...part(0xda, [1, 1, 0, 0, 0, 0]), ...nothing, ...Array(passes - 1).fill(pass).flat(), 0xff, 0xd9,
  ]);
}
