export function dshAuthHint(error: string, text: (zh: string, en: string) => string) {
  if (error.includes("deepseek-account")) return text("DeepSeek 桌面账号登录已过期", "DeepSeek desktop sign-in expired");
  if (error.includes("deepseek-official")) return text("请检查官方 API 密钥", "Check the official API key");
  return text("请检查模型服务商的凭证", "Check the model provider credentials");
}
