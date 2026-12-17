package plugins

type Extensions struct {
	BundledDefault   bool      `json:"bundledDefault,omitempty"`
	Capabilities     []string  `json:"capabilities,omitempty"`
	UISlots          []Surface `json:"uiSlots,omitempty"`
	MCPServers       []MCP     `json:"mcpServers,omitempty"`
	ContentProviders []Surface `json:"contentProviders,omitempty"`
	Hooks            []string  `json:"hooks,omitempty"`
}

type Surface struct {
	Slot       string   `json:"slot,omitempty"`
	Title      string   `json:"title,omitempty"`
	Entry      string   `json:"entry"`
	Extensions []string `json:"extensions,omitempty"`
}

type MCP struct {
	Name      string   `json:"name"`
	Transport string   `json:"transport"`
	URL       string   `json:"url,omitempty"`
	Command   []string `json:"command,omitempty"`
	Scopes    []string `json:"scopes,omitempty"`
}
