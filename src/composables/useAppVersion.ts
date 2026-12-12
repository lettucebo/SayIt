import { invoke } from "@tauri-apps/api/core";
import { computed, ref } from "vue";

declare const __APP_VERSION__: string;

const ARCHITECTURE_LABELS = new Map<string, string>([
  ["aarch64", "ARM64"],
  ["arm64", "ARM64"],
  ["arm64ec", "ARM64EC"],
  ["armv7", "ARM"],
  ["arm", "ARM"],
  ["x86_64", "x64"],
  ["amd64", "x64"],
  ["x64", "x64"],
  ["i386", "x86"],
  ["i686", "x86"],
  ["ia32", "x86"],
  ["x86", "x86"],
  ["universal", "Universal"],
]);

const buildArchitecture = ref<string | null>(null);
let buildArchitectureRequest: Promise<void> | null = null;

export function formatBuildArchitecture(
  rawArchitecture: string | null | undefined,
): string | null {
  const architecture = rawArchitecture?.trim().toLowerCase();
  if (!architecture) return null;
  return ARCHITECTURE_LABELS.get(architecture) ?? architecture;
}

export function formatAppVersionLabel(
  version: string,
  rawArchitecture: string | null | undefined,
): string {
  const architecture = formatBuildArchitecture(rawArchitecture);
  return architecture ? `${version} (${architecture})` : version;
}

function loadBuildArchitecture(): Promise<void> {
  buildArchitectureRequest ??= invoke<string>("get_build_arch")
    .then((architecture) => {
      buildArchitecture.value = formatBuildArchitecture(architecture);
    })
    .catch((error: unknown) => {
      console.warn(
        "[useAppVersion] Failed to read build architecture:",
        error,
      );
      buildArchitecture.value = null;
    });
  return buildArchitectureRequest;
}

export function useAppVersion() {
  void loadBuildArchitecture();

  return {
    appVersion: __APP_VERSION__,
    appVersionLabel: computed(() =>
      formatAppVersionLabel(__APP_VERSION__, buildArchitecture.value),
    ),
  };
}
