const STATE_ERROR = "状态数据无效或超过 128 KiB";
export function handlePluginState(data: Record<string, unknown>, mode: string, pluginId: string, reply: (ok: boolean, result: unknown) => void) {
  if (mode !== "composer_toolbar" && mode !== "sidebar_nav") return reply(false, "当前挂点不支持该操作");
  const key = `clowder.plugin.state.${pluginId}`;
  if (data.intent === "readPluginState") {
    let value: string | null;
    try { value = localStorage.getItem(key); } catch { return reply(false, "本地存储不可用"); }
    return reply(true, { value });
  }
  const value = data.value;
  if (value !== null && typeof value !== "string") return reply(false, STATE_ERROR);
  if (typeof value === "string" && (value.length > 128 * 1024 || new TextEncoder().encode(value).byteLength > 128 * 1024)) return reply(false, STATE_ERROR);
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { return reply(false, "本地存储不可用"); }
  return reply(true, null);
}
