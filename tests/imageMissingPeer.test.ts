/**
 * sharp is an OPTIONAL peer: without it a WebP, GIF or TIFF is refused with the way out,
 * and for a TIFF that is a PDF: a PNG or JPEG would hold one of its pages. A photo needs
 * no sharp. In a file of its own, because the mock stands for the whole file.
 */
import { PDFDocument } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import { normalizeToPdf } from "../src/imageInput.js";
import { tiffOf } from "./tiffFile.js";

vi.mock("sharp", () => {
  throw new Error("Cannot find package 'sharp'");
});

describe("an image that needs sharp, without sharp", () => {
  it.each([
    ["TIFF", tiffOf([{ width: 2, height: 2, is: 0 }]), "save the file as a PDF first"],
    ["GIF", Buffer.from("GIF89a"), "convert the image to PNG or JPEG first"],
  ])("%s", async (_what, bytes, wayOut) => {
    await expect(normalizeToPdf(bytes)).rejects.toMatchObject({
      code: "missing_dependency",
      message: expect.stringContaining(`Install it (npm i sharp), ${wayOut}, or seal it through the dashboard wizard.`),
    });
  });
});

it("a photo, without sharp: upright all the same; a damaged one is refused", async () => {
  // A JPEG of 40 x 20 with nothing in it but what is read of it here: how it is seen (Orientation 6), its frame, its scan.
  const said = "Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
  const photo = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, said.length + 2]), Buffer.from(said, "latin1"),
    Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 20, 0, 40, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x55, 0xff, 0, 0x55, 0xff, 0xd9]),
  ]);
  const page = (await PDFDocument.load(await normalizeToPdf(photo))).getPage(0).getSize();
  expect(page.height / page.width).toBeCloseTo(2, 5);
  await expect(normalizeToPdf(photo.subarray(0, photo.length - 2))).rejects.toMatchObject({
    code: "unsupported_file_type",
    message: expect.stringMatching(/^The JPEG image could not be decoded/),
  });
});
