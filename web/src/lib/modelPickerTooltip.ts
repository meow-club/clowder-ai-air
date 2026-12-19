export interface DefaultModelTooltipInput {
  defaultModel?: string;
  defaultModelLabel?: string;
  defaultDescription?: string;
  harnessLabel?: string;
}

export function buildDefaultModelTooltip(input: DefaultModelTooltipInput): string {
  const id = input.defaultModel?.trim();
  const label = input.defaultModelLabel?.trim();
  const description = input.defaultDescription?.trim();
  const hint = id || label;
  if (!hint) {
    const harness = input.harnessLabel?.trim();
    return harness ? `CLI 默认\n跟随 ${harness} 当前默认模型` : "CLI 默认";
  }

  const main = label && label !== hint ? `CLI 默认 · ${label}` : "CLI 默认";
  return `${main}\n${hint}${description ? ` · ${description}` : ""}`;
}
