/**
 * sharp is an OPTIONAL peer: without it a WebP, GIF or TIFF is refused with the way out,
 * and for a TIFF that is a PDF: a PNG or JPEG would hold one of its pages. In a file of
 * its own, because the mock stands for the whole file.
 */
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
