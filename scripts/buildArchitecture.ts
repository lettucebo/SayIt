const ARCHITECTURE_LABELS: Record<string, string> = {
  aarch64: "ARM64",
  arm64: "ARM64",
  arm64ec: "ARM64EC",
  armv7: "ARM",
  arm: "ARM",
  x86_64: "x64",
  amd64: "x64",
  x64: "x64",
  i386: "x86",
  i686: "x86",
  ia32: "x86",
  x86: "x86",
  universal: "Universal",
};

export function formatBuildArchitecture(
  targetArchitecture: string | undefined,
  fallbackArchitecture: string,
): string {
  const architecture = (
    targetArchitecture?.trim() || fallbackArchitecture
  ).toLowerCase();
  return ARCHITECTURE_LABELS[architecture] ?? architecture;
}
