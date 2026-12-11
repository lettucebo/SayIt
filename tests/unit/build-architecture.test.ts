import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

async function importAppVersionModule() {
  return import("../../src/composables/useAppVersion");
}

describe("useAppVersion", () => {
  beforeEach(() => {
    vi.stubGlobal("__APP_VERSION__", "9.9.9");
    vi.resetModules();
    mocks.invoke.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["aarch64", "ARM64"],
    ["arm64", "ARM64"],
    ["arm64ec", "ARM64EC"],
    ["x86_64", "x64"],
    ["amd64", "x64"],
    ["x64", "x64"],
    ["i686", "x86"],
    ["ia32", "x86"],
  ])("[P1] maps %s to %s", async (architecture, expected) => {
    const { formatBuildArchitecture } = await importAppVersionModule();
    expect(formatBuildArchitecture(architecture)).toBe(expected);
  });

  it("[P1] uses a raw unknown value without prototype-property lookup", async () => {
    const { formatBuildArchitecture } = await importAppVersionModule();
    expect(formatBuildArchitecture("toString")).toBe("tostring");
  });

  it("[P1] omits the architecture when the runtime value is unavailable", async () => {
    const { formatAppVersionLabel } = await importAppVersionModule();
    expect(formatAppVersionLabel("9.9.9", null)).toBe("9.9.9");
    expect(formatAppVersionLabel("9.9.9", "aarch64")).toBe(
      "9.9.9 (ARM64)",
    );
  });

  it("[P0] reads get_build_arch once and shares the result", async () => {
    mocks.invoke.mockResolvedValue("aarch64");
    const { useAppVersion } = await importAppVersionModule();

    const first = useAppVersion();
    const second = useAppVersion();

    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("get_build_arch");
    await vi.waitFor(() => {
      expect(first.appVersionLabel.value).toBe("9.9.9 (ARM64)");
      expect(second.appVersionLabel.value).toBe("9.9.9 (ARM64)");
    });
  });

  it("[P1] falls back to the raw version when get_build_arch fails", async () => {
    mocks.invoke.mockRejectedValue("GET_BUILD_ARCH_FAILED");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { useAppVersion } = await importAppVersionModule();

    const version = useAppVersion();

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith(
        "[useAppVersion] Failed to read build architecture:",
        "GET_BUILD_ARCH_FAILED",
      );
    });
    expect(version.appVersion).toBe("9.9.9");
    expect(version.appVersionLabel.value).toBe("9.9.9");
    warn.mockRestore();
  });
});
