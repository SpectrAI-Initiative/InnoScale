import { describe, expect, it } from "vitest";
import { decodeDataUrl, promptAttachments, stagedPathFor, withAttachmentNote } from "./attachments";

const dataUrl = (bytes: Buffer, mime = "image/png") => `data:${mime};base64,${bytes.toString("base64")}`;

describe("decodeDataUrl", () => {
  it("decodes a base64 data URL", () => {
    expect(decodeDataUrl(dataUrl(Buffer.from("hello")))).toEqual(Buffer.from("hello"));
  });

  it("leaves anything that is not an inline base64 payload alone", () => {
    expect(decodeDataUrl("https://example.com/a.png")).toBeNull();
    expect(decodeDataUrl("data:text/plain,hello")).toBeNull();
    expect(decodeDataUrl("data:image/png;base64,")).toBeNull();
    expect(decodeDataUrl("data:image/png;base64,!!!!")).toBeNull();
  });
});

describe("stagedPathFor", () => {
  it("keeps the folders a case refers to", () => {
    expect(stagedPathFor("images/01-abc.png")).toBe("input/images/01-abc.png");
    expect(stagedPathFor("protocol.pdf")).toBe("input/protocol.pdf");
    expect(stagedPathFor("images\\01.png")).toBe("input/images/01.png");
  });

  it("refuses a name that climbs out or carries no name at all", () => {
    expect(stagedPathFor("../../etc/passwd")).toBeNull();
    expect(stagedPathFor("a/../../b.png")).toBeNull();
    expect(stagedPathFor("/")).toBeNull();
    expect(stagedPathFor("")).toBeNull();
    expect(stagedPathFor(undefined)).toBeNull();
    expect(stagedPathFor("a/b/c/d/e/f.png")).toBeNull();
    expect(stagedPathFor(`${"x".repeat(97)}.png`)).toBeNull();
  });

  it("drops the characters a path cannot hold", () => {
    expect(stagedPathFor("C:report?.pdf")).toBe("input/Creport.pdf");
  });
});

describe("promptAttachments", () => {
  it("reads the inline files a prompt carries", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    expect(
      promptAttachments({
        text: "look at these",
        files: [
          { uri: dataUrl(png), mime: "image/png", name: "images/01.png" },
          { uri: "https://example.com/remote.png", mime: "image/png", name: "remote.png" },
          { uri: dataUrl(Buffer.from("gb")), mime: "chemical/seq-na-genbank", name: "plasmid.gb" },
        ],
      }),
    ).toEqual([
      { relativePath: "input/images/01.png", bytes: png },
      { relativePath: "input/plasmid.gb", bytes: Buffer.from("gb") },
    ]);
  });

  it("stages a name only once and ignores a body with no files", () => {
    const twice = promptAttachments({
      files: [
        { uri: dataUrl(Buffer.from("first")), name: "a.png" },
        { uri: dataUrl(Buffer.from("second")), name: "a.png" },
      ],
    });
    expect(twice).toEqual([{ relativePath: "input/a.png", bytes: Buffer.from("first") }]);
    expect(promptAttachments({ text: "no files" })).toEqual([]);
    expect(promptAttachments(null)).toEqual([]);
    expect(promptAttachments({ files: "nope" })).toEqual([]);
  });
});

describe("withAttachmentNote", () => {
  it("tells the model where the files went", () => {
    expect(withAttachmentNote("question", ["input/a.png", "input/b.gb"])).toBe(
      "question\n\n[attachments] Saved in the working directory: ./input/a.png, ./input/b.gb",
    );
    expect(withAttachmentNote("", ["input/a.png"])).toBe(
      "[attachments] Saved in the working directory: ./input/a.png",
    );
  });
});
