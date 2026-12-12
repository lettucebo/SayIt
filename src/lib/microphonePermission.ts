import i18n from "../i18n";

export type PermissionPlatform = "macos" | "windows" | "other";

export function detectPermissionPlatform(): PermissionPlatform {
  if (typeof navigator === "undefined") return "other";
  if (navigator.userAgent.includes("Windows")) return "windows";
  if (navigator.userAgent.includes("Macintosh")) return "macos";
  return "other";
}

export function microphonePermissionMessage(
  original: string,
  denied: boolean,
  platform = detectPermissionPlatform(),
): string {
  if (!denied) return original;
  if (platform === "windows") {
    return i18n.global.t("permissionHealth.windowsMicrophone");
  }
  if (platform === "macos") {
    return i18n.global.t("permissionHealth.microphoneDenied");
  }
  return original;
}
