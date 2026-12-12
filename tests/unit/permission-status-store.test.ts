import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const { mockInvoke, settingsState } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  settingsState: { hasWhisperConfig: true },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mockInvoke,
}));

vi.mock("../../src/stores/useSettingsStore", () => ({
  useSettingsStore: () => settingsState,
}));

import { usePermissionStatusStore } from "../../src/stores/usePermissionStatusStore";

const READY_STATUS = {
  accessibility: "granted" as const,
  inputMonitoring: "granted" as const,
  microphone: "granted" as const,
  monitorsReady: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushPromises() {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

let hidden = false;

beforeEach(() => {
  setActivePinia(createPinia());
  vi.useFakeTimers();
  settingsState.hasWhisperConfig = true;
  hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  mockInvoke.mockReset().mockImplementation((command: string) => {
    if (command === "get_permission_status") return Promise.resolve(READY_STATUS);
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("usePermissionStatusStore", () => {
  it("[P0] 同時 query 只會送出一個 single-flight invoke", async () => {
    const pending = deferred<typeof READY_STATUS>();
    mockInvoke.mockReturnValueOnce(pending.promise);
    const store = usePermissionStatusStore();

    const first = store.query();
    const second = store.query();
    void second;
    expect(mockInvoke).toHaveBeenCalledTimes(1);

    pending.resolve(READY_STATUS);
    await expect(first).resolves.toEqual(READY_STATUS);
    expect(store.status).toEqual(READY_STATUS);
  });

  it("[P1] 可見視窗以 2 秒輪詢，focus 會立即重查", async () => {
    const store = usePermissionStatusStore();
    const unsubscribe = store.subscribe();
    await flushPromises();
    expect(mockInvoke).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockInvoke).toHaveBeenCalledTimes(2);

    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(mockInvoke).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it("[P1] 隱藏且全部必要項就緒時停止背景輪詢", async () => {
    const store = usePermissionStatusStore();
    const unsubscribe = store.subscribe();
    await flushPromises();

    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(vi.getTimerCount()).toBe(0);
    unsubscribe();
  });

  it("[P1] 隱藏但缺少轉錄設定時維持 10 秒背景輪詢", async () => {
    settingsState.hasWhisperConfig = false;
    const store = usePermissionStatusStore();
    hidden = true;
    const unsubscribe = store.subscribe();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.requiresBackgroundPolling).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockInvoke).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("[P0] recovery single-flight 失敗後抑制自動重試，force 可重試", async () => {
    const recovery = deferred<void>();
    const degraded = { ...READY_STATUS, monitorsReady: false };
    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_permission_status") return Promise.resolve(degraded);
      if (command === "ensure_input_monitors") return recovery.promise;
      return Promise.resolve(undefined);
    });
    const store = usePermissionStatusStore();

    const first = store.ensure();
    const second = store.ensure();
    void second;
    recovery.reject(new Error("still draining"));
    await expect(first).resolves.toBe(false);
    expect(store.recoveryFailed).toBe(true);

    await store.refresh();
    expect(
      mockInvoke.mock.calls.filter(
        (call) => call[0] === "ensure_input_monitors",
      ),
    ).toHaveLength(1);

    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_permission_status") return Promise.resolve(degraded);
      return Promise.resolve(undefined);
    });
    await store.ensure(true);
    expect(
      mockInvoke.mock.calls.filter(
        (call) => call[0] === "ensure_input_monitors",
      ),
    ).toHaveLength(2);
  });

  it("[P0] permission 狀態變化不清除失敗，但補權後允許立即自動重試直到 monitorsReady 為 true", async () => {
    const store = usePermissionStatusStore();
    const deniedStatus: PermissionStatus = {
      ...READY_STATUS,
      accessibility: "denied",
      monitorsReady: false,
    };
    const grantedUnreadyStatus: PermissionStatus = {
      ...READY_STATUS,
      accessibility: "granted",
      monitorsReady: false,
    };
    let ensureCalls = 0;
    let statusStep = 0;
    mockInvoke.mockImplementation((command: string) => {
      if (command === "get_permission_status") {
        statusStep += 1;
        if (statusStep === 1) return Promise.resolve(grantedUnreadyStatus);
        if (statusStep === 2) return Promise.resolve(deniedStatus);
        if (statusStep === 3) return Promise.resolve(grantedUnreadyStatus);
        return Promise.resolve(READY_STATUS);
      }
      if (command === "ensure_input_monitors") {
        ensureCalls += 1;
        if (ensureCalls === 1) return Promise.reject(new Error("first fail"));
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });

    await store.refresh();
    expect(ensureCalls).toBe(1);
    expect(store.recoveryFailed).toBe(true);

    // 撤權時維持失敗提示，但權限改變會解除自動重試抑制
    await store.refresh();
    expect(store.recoveryFailed).toBe(true);
    expect(ensureCalls).toBe(1);

    // 補權後應立即自動再次呼叫 ensure，成功後才清除失敗提示
    await store.refresh();
    expect(ensureCalls).toBe(2);
    expect(store.recoveryFailed).toBe(false);
  });
});
