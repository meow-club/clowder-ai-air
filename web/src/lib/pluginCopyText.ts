export async function handlePluginCopyText(
  data: Record<string, unknown>,
  reply: (ok: boolean, result: unknown) => void,
) {
  const text = data.text;
  if (typeof text !== "string" || text.length < 1 || text.length > 32768) return reply(false, "文本无效或过长");
  try {
    if (typeof navigator.clipboard?.writeText !== "function") return reply(false, "剪贴板不可用，无法复制");
    await navigator.clipboard.writeText(text);
  } catch {
    return reply(false, "复制失败，请检查剪贴板权限");
  }
  return reply(true, null);
}
