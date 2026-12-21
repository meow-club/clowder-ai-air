import { useCallback, useState } from "react";
import type { HarnessLoginRequest } from "../components/HarnessLoginModal";
import type { SettingsTab } from "../components/SettingsModal";
import type { ProviderFocus } from "../lib/api";

export function useAppModals() {
  const [quotaTarget, setQuotaTarget] = useState<string>();
  const [settingsProvider, setSettingsProvider] = useState<ProviderFocus>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  const [settingsFocusAdapter, setSettingsFocusAdapter] = useState<string>();
  const [settingsPluginId, setSettingsPluginId] = useState<string>();
  const [settingsMemberId, setSettingsMemberId] = useState<string>();
  const [settingsFocusMemberAdd, setSettingsFocusMemberAdd] = useState(false);
  const [loginRequest, setLoginRequest] = useState<HarnessLoginRequest | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<string | null>(null);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");

  const openPreviewPlugins = useCallback((fileName: string) => {
    setSettingsPluginId(/\.(docx|pptx|xlsx)$/i.test(fileName) ? "genoffice" : undefined);
    setSettingsInitialTab("plugins");
    setSettingsOpen(true);
  }, []);

  const openMemberSettings = useCallback((id?: string) => {
    setSettingsMemberId(id);
    setSettingsFocusAdapter(undefined);
    setSettingsInitialTab("members");
    setSettingsFocusMemberAdd(!id);
    setSettingsOpen(true);
  }, []);

  const openSettingsTab = useCallback((tab: SettingsTab, focusAdapter?: string) => {
    setSettingsFocusMemberAdd(false);
    setSettingsMemberId(undefined);
    setSettingsProvider(undefined);
    setSettingsFocusAdapter(focusAdapter);
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsProvider(undefined);
    setSettingsFocusAdapter(undefined);
    setSettingsMemberId(undefined);
    setSettingsFocusMemberAdd(false);
  }, []);

  const openSearch = useCallback((q = "") => {
    setSearchInitialQuery(q);
    setSearchOpen(true);
  }, []);

  const toggleSearch = useCallback(() => {
    setSearchInitialQuery("");
    setSearchOpen((prev) => !prev);
  }, []);

  return {
    quotaTarget,
    setQuotaTarget,
    settingsProvider,
    setSettingsProvider,
    settingsOpen,
    setSettingsOpen,
    settingsInitialTab,
    setSettingsInitialTab,
    settingsFocusAdapter,
    setSettingsFocusAdapter,
    settingsPluginId,
    setSettingsPluginId,
    settingsMemberId,
    setSettingsMemberId,
    settingsFocusMemberAdd,
    setSettingsFocusMemberAdd,
    loginRequest,
    setLoginRequest,
    searchOpen,
    setSearchOpen,
    searchTarget,
    setSearchTarget,
    searchInitialQuery,
    setSearchInitialQuery,
    openPreviewPlugins,
    openMemberSettings,
    openSettingsTab,
    closeSettings,
    openSearch,
    toggleSearch,
  };
}
