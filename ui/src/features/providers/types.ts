import type { components } from "../../api/schema";

export type ProviderAuthMode = components["schemas"]["ProviderView"]["auth_mode"];

export type ProviderNetworkMode = components["schemas"]["ProviderView"]["network_mode"];

export type ProviderTargetKind = components["schemas"]["ProviderView"]["target_kind"];

export type ProviderActiveMode = components["schemas"]["ProvidersListResponse"]["active_mode"];

export type ProviderPresetCategory = components["schemas"]["ProviderPreset"]["category"];

export type ClaudeProviderModels = components["schemas"]["PresetDefaultModels"];

export type ClaudeProviderRecord = components["schemas"]["ProviderView"];

export type ClaudeProviderPreset = components["schemas"]["ProviderPreset"];

export type ClaudeProviderTestRequest = components["schemas"]["ProviderTestRequest"];

export type ClaudeProviderTestResult = components["schemas"]["ProviderTestResponse"];

export type ClaudeProviderUpsertRequest = components["schemas"]["ProviderUpsertRequest"];

export type ClaudeProviderMutationResponse = components["schemas"]["ProviderMutationResponse"];

export type ClaudeProviderActivateResponse = components["schemas"]["ProviderActivateResponse"];

export type ClaudeProviderDeactivateResponse = components["schemas"]["ProviderDeactivateResponse"];

export type ClaudeProviderDeleteResponse = components["schemas"]["ProviderDeleteResponse"];

export type ClaudeProviderSwitchModelRequest = components["schemas"]["SwitchProviderModelRequest"];

export type ClaudeProviderSwitchModelResponse =
  components["schemas"]["SwitchProviderModelResponse"];

export interface ClaudeProvidersState {
  active_mode: ProviderActiveMode;
  active_provider_id: string;
  bridge_running: boolean;
  bridge_error?: string;
  providers: readonly ClaudeProviderRecord[];
  presets: readonly ClaudeProviderPreset[];
}

export interface ClaudeProviderDraft extends ClaudeProviderModels {
  name: string;
  preset_id?: string;
  icon_key?: string;
  base_url: string;
  auth_mode: ProviderAuthMode;
  network_mode: ProviderNetworkMode;
  api_key?: string;
  clear_api_key?: boolean;
  disable_nonessential_traffic: boolean;
  extra_env?: Record<string, string>;
  cached_models?: string[];
}
