import { createRoot } from "react-dom/client";
import { PluginIcon } from "../src/components/PluginsSettingsTab";

const root = createRoot(document.querySelector("main")!);
export function render(plugin: Parameters<typeof PluginIcon>[0]["plugin"]) {
  root.render(<PluginIcon plugin={plugin} />);
}
