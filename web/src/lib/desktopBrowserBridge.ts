export interface BrowserState {
  browserId?: number;
  owner?: string;
  operator?: string;
  operation?: string;
  paused?: boolean;
  front?: boolean;
  limit?: { tabId: string; title: string; pinned: boolean }[];
  tabId: string;
  url: string;
  title: string;
  navigationId: number;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  error?: string;
}

export interface BrowserDownloadEvent {
  tabId: string;
  download: unknown;
}

export interface BrowserEvents {
  browser_state?: (state: BrowserState) => void;
  browser_closed?: (state: BrowserState) => void;
  browser_download?: (data: BrowserDownloadEvent) => void;
  browser_key?: (data: { tabId: string; key: string }) => void;
  browser_open?: (data: { tabId: string; url: string }) => void;
  reconnect?: () => void;
}
