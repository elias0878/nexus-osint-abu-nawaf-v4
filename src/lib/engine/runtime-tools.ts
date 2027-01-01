import os from "node:os";

export const RT_ROOT = `${os.tmpdir()}/nexus-tools`;
export const RT_BIN = `${RT_ROOT}/bin`;
export const RT_VENV = `${RT_ROOT}/venv`;

export function runtimeToolOf(_bin: string): null {
  return null;
}

export async function ensureSpace(_minBytes = 32 * 1024 * 1024): Promise<void> {
  // الحزم القابلة للتنزيل في v4 تعمل أصلياً عبر Node/WASM وتُحفظ بياناتها في PostgreSQL بلا استهلاك لـ /tmp
}

export async function freeServerlessTmp(): Promise<number> {
  return 0;
}

export async function ensureToolsReady(
  _log?: (msg: string) => void,
  _bins?: string[],
): Promise<{ ready: string[]; failed: { bin: string; error: string }[] }> {
  return { ready: [], failed: [] };
}

export async function prewarm(): Promise<{ ok: boolean }> {
  return { ok: true };
}

export function runtimeEnvSnapshot() {
  return {
    root: RT_ROOT,
    bin: RT_BIN,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
  };
}
