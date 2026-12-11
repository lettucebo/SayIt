import { describe, expect, it } from "vitest";
import { formatBuildArchitecture } from "../../scripts/buildArchitecture";

describe("formatBuildArchitecture", () => {
  it.each([
    ["aarch64", "ARM64"],
    ["arm64", "ARM64"],
    ["arm64ec", "ARM64EC"],
    ["x86_64", "x64"],
    ["amd64", "x64"],
    ["x64", "x64"],
    ["i686", "x86"],
    ["ia32", "x86"],
  ])("maps %s to %s", (target, expected) => {
    expect(formatBuildArchitecture(target, "arm64")).toBe(expected);
  });

  it("prefers the target architecture over an ARM64 host fallback", () => {
    expect(formatBuildArchitecture("x86_64", "arm64")).toBe("x64");
  });

  it("uses the normalized host fallback outside Tauri builds", () => {
    expect(formatBuildArchitecture(undefined, "arm64")).toBe("ARM64");
  });
});
