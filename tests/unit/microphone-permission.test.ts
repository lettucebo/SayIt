import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/i18n", () => ({
  default: {
    global: {
      t: (key: string) => key,
    },
  },
}));

import {
  microphonePermissionMessage,
  detectPermissionPlatform,
} from "../../src/lib/microphonePermission";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("microphonePermissionMessage", () => {
  it("[P0] 未被拒絕時保留原始錯誤", () => {
    expect(
      microphonePermissionMessage("recording failed", false, "windows"),
    ).toBe("recording failed");
  });

  it("[P0] macOS 被拒時使用 macOS 權限文案", () => {
    expect(
      microphonePermissionMessage("no speech", true, "macos"),
    ).toBe("permissionHealth.microphoneDenied");
  });

  it("[P0] Windows 被拒時使用桌面應用麥克風文案", () => {
    expect(
      microphonePermissionMessage("no speech", true, "windows"),
    ).toBe("permissionHealth.windowsMicrophone");
  });

  it("[P1] 無法判斷平台時保留原文，不誤報權限", () => {
    expect(
      microphonePermissionMessage("no speech", true, "other"),
    ).toBe("no speech");
  });

  it("[P1] 從 userAgent 判定 Windows 與 macOS", () => {
    const userAgent = vi.spyOn(navigator, "userAgent", "get");
    userAgent.mockReturnValue("Mozilla Windows");
    expect(detectPermissionPlatform()).toBe("windows");
    userAgent.mockReturnValue("Mozilla Macintosh");
    expect(detectPermissionPlatform()).toBe("macos");
  });
});
