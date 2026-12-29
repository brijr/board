import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { cleanImage } from "../src/server/clean-image";
import { imageId } from "../src/server/image-files";
import { sniffImage } from "../src/server/images";
import { looksTheSame } from "../src/server/same-look";
import clean from "./pictures/clean.json";
import { png } from "./png";

test("reads the type and size from the bytes", () => {
  expect(sniffImage(png(1280, 800))).toEqual({ mime: "image/png", width: 1280, height: 800 });

  const gif = new Uint8Array([...new TextEncoder().encode("GIF89a"), 0x40, 0x01, 0xf0, 0x00]);
  expect(sniffImage(gif)).toEqual({ mime: "image/gif", width: 320, height: 240 });

  // JPEG: start, an APP0 segment to skip, then the frame header with height 600 and width 900
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x84, 0x03,
  ]);
  expect(sniffImage(jpeg)).toEqual({ mime: "image/jpeg", width: 900, height: 600 });

  const webp = new Uint8Array(30);
  webp.set(new TextEncoder().encode("RIFF"), 0);
  webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
  webp.set([0x7f, 0x02, 0x00, 0xdf, 0x01, 0x00], 24);
  expect(sniffImage(webp)).toEqual({ mime: "image/webp", width: 640, height: 480 });
});

test("refuses anything that isn't a picture we show", () => {
  expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
  expect(sniffImage(new TextEncoder().encode("<html><script>alert(1)</script>"))).toBeNull();
  expect(sniffImage(png(0, 10))).toBeNull();
  expect(sniffImage(new Uint8Array())).toBeNull();
});

/**
 * Drawn, with an invented place, owner and serial number wherever its kind has room for one, all marked
 * SECRET. clean.json has what each is called afterwards, and ios/Tests/CleanTests.swift is held to it too.
 */
const picture = (name: string) => new Uint8Array(readFileSync(new URL(`./pictures/${name}`, import.meta.url)));
const holds = (b: Uint8Array, ...words: string[]) => words.filter((word) => Buffer.from(b).includes(word));
const onlyTurn = (turn: number) => Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0]);

test.each(Object.entries(clean))("%s says nothing but what it looks like", async (name, id) => {
  const before = picture(name);
  const after = cleanImage(before)!;
  expect(imageId(after)).toBe(id);
  expect(sniffImage(after)).toEqual(sniffImage(before));
  expect(cleanImage(after)).toEqual(after);
  expect(await looksTheSame(before, after)).toBe(true);
  if (name.startsWith("plain")) return expect(after).toEqual(before);
  expect(holds(before, "SECRET")).toEqual(["SECRET"]);
  expect(holds(after, "SECRET", "SECR", "GPS", "2001", "http", "8BIM", "mmod")).toEqual([]);
});

test("a turned picture stays the right way up, and its colours stay what they were", () => {
  for (const [name, turn] of [["photo.jpg", 6], ["photo.webp", 6], ["print.jpg", 3], ["turned.png", 8], ["turned-xmp.png", 6], ["turned-magick.png", 8]] as const) {
    expect(Buffer.from(cleanImage(picture(name))!).includes(onlyTurn(turn))).toBe(true);
  }
  for (const name of ["photo.jpg", "photo.webp", "screenshot.png", "moving.png"]) {
    expect(holds(cleanImage(picture(name))!, "acsp", "rXYZ", "rTRC")).toHaveLength(3);
  }
  expect(holds(cleanImage(picture("print.jpg"))!, "Adobe")).toHaveLength(1);
});

test("what moves keeps moving", () => {
  const count = (b: Uint8Array, word: string) => Buffer.from(b).toString("latin1").split(word).length - 1;
  expect(count(cleanImage(picture("moving.webp"))!, "ANMF")).toBe(3);
  expect(count(cleanImage(picture("moving.png"))!, "fcTL")).toBe(3);
  const gif = cleanImage(picture("moving.gif"))!;
  expect(count(gif, "\x21\xf9\x04")).toBe(3);
  expect(count(gif, "NETSCAPE2.0\x03\x01")).toBe(1);
});

test("one whose end never arrived shows as far as it goes, and nothing is left of one that shows nothing", () => {
  for (const name of ["cut.jpg", "cut.png", "cut.gif", "cut.webp"]) {
    const before = picture(name);
    expect(Buffer.from(cleanImage(before)!.slice(-50))).toEqual(Buffer.from(before.slice(-50)));
  }
  for (const [name, at] of [["photo.jpg", 300], ["screenshot.png", 200], ["moving.gif", 200], ["photo.webp", 500]] as const) {
    expect(cleanImage(picture(name).slice(0, at))).toBeNull();
  }
  expect(cleanImage(new Uint8Array())).toBeNull();
});

const be32 = (n: number) => Buffer.from([n >>> 24, n >>> 16, n >>> 8, n]);
const chunk = (kind: string, data: Uint8Array) => {
  const named = Buffer.concat([Buffer.from(kind), data]);
  return Buffer.concat([be32(data.length), named, be32(crc32(named))]);
};
const plain = (name: string, at: number, ...more: Uint8Array[]) => {
  const whole = picture(name);
  return new Uint8Array(Buffer.concat([whole.subarray(0, at), ...more, whole.subarray(at)]));
};

test("little can't become a lot, or take forever", () => {
  // Every colour is said to be the same megabytes
  const profile = (tags: string[]) => {
    const made = Buffer.alloc(5 << 20);
    made.write("acsp", 36);
    made.set(be32(tags.length), 128);
    tags.forEach((tag, i) => made.set(Buffer.concat([Buffer.from(tag), be32(4096 + i), be32((5 << 20) - 8192)]), 132 + i * 12));
    return made;
  };
  const inPieces = (whole: Uint8Array) => {
    const count = Math.ceil(whole.length / 65_000);
    return Array.from({ length: count }, (_, i) => {
      const piece = whole.subarray(i * 65_000, (i + 1) * 65_000);
      const size = piece.length + 16;
      return Buffer.concat([Buffer.from([0xff, 0xe2, size >> 8, size & 0xff]), Buffer.from("ICC_PROFILE\0"), Buffer.from([i + 1, count]), piece]);
    });
  };
  for (const tags of [Array(200).fill("rXYZ"), ["rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"]]) {
    expect(cleanImage(plain("plain.jpg", 2, ...inPieces(profile(tags))))).toEqual(picture("plain.jpg"));
  }
  // A thousand times a megabyte to unzip, where which way is up could be
  const zipped = deflateSync(Buffer.alloc(1 << 20, " "));
  for (const words of [["zTXt", "Raw profile type exif\0\0"], ["iTXt", "XML:com.adobe.xmp\0\x01\0\0\0"], ["iCCP", "x\0\0"]] as const) {
    const many = plain("plain.png", 33, ...Array(5000).fill(chunk(words[0], Buffer.concat([Buffer.from(words[1], "latin1"), zipped]))));
    const start = performance.now();
    expect(cleanImage(many)).toEqual(picture("plain.png"));
    expect(performance.now() - start).toBeLessThan(500);
  }
  // Spaces only, as slow as it gets to tell that this isn't it
  const spaces = plain("plain.png", 33, chunk("tEXt", Buffer.concat([Buffer.from("Raw profile type exif\0exif 1"), Buffer.alloc(8 << 20, " "), Buffer.from("x")])));
  expect(cleanImage(spaces)).toEqual(picture("plain.png"));
});

test("a picture that came out wrong is noticed, and one that nobody here can open isn't held back", async () => {
  // As restart markers once were, cut at the first
  const filled = picture("filled.jpg");
  const grey = Buffer.concat([filled.subarray(0, Buffer.from(filled).indexOf(Buffer.from([0xff, 0xff, 0xff, 0xd0]))), Buffer.from([0xff, 0xd9])]);
  expect(await looksTheSame(filled, new Uint8Array(grey))).toBe(false);
  expect(await looksTheSame(picture("photo.jpg"), picture("plain.jpg"))).toBe(false);
  expect(await looksTheSame(filled, filled.slice(0, 100))).toBe(false);
  expect(await looksTheSame(filled.slice(0, 100), filled)).toBe(true);
});
