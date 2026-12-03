import { describe, expect, it } from "vitest";
import { FOLDER_COLORS, readFolderColors, setFolderColor } from "./folderColors";

function memory(): Pick<Storage, "getItem" | "setItem"> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

describe("folder colours", () => {
  it("offers the phones' six colours, no red or orange", () => {
    expect([...FOLDER_COLORS]).toEqual(["blue", "teal", "green", "yellow", "purple", "rose"]);
  });

  it("sets, changes and clears a folder's mark", () => {
    const s = memory();
    setFolderColor("f1", "teal", s);
    setFolderColor("f2", "rose", s);
    expect(readFolderColors(s)).toEqual({ f1: "teal", f2: "rose" });
    setFolderColor("f1", "green", s);
    setFolderColor("f2", null, s);
    expect(readFolderColors(s)).toEqual({ f1: "green" });
  });

  it("drops an unknown colour and survives a broken record", () => {
    const s = memory();
    s.setItem("parley:folder-colors", JSON.stringify({ a: "blue", b: "red", c: 3 }));
    expect(readFolderColors(s)).toEqual({ a: "blue" });
    s.setItem("parley:folder-colors", "{oops");
    expect(readFolderColors(s)).toEqual({});
  });
});
