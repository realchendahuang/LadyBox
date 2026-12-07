import accountContainerBadge from "../../assets/armor-badges/account_container.webp";
import accountExitEscortBadge from "../../assets/armor-badges/account_exit_escort.webp";
import airlockProtocolBadge from "../../assets/armor-badges/airlock_protocol.webp";
import browserStealthBadge from "../../assets/armor-badges/browser_stealth.webp";
import displayHardwareBadge from "../../assets/armor-badges/display_hardware.webp";
import dnsZeroLeakBadge from "../../assets/armor-badges/dns_zero_leak.webp";
import exitPurityBadge from "../../assets/armor-badges/exit_purity.webp";
import hostSanitizationBadge from "../../assets/armor-badges/host_sanitization.webp";
import projectGuardBadge from "../../assets/armor-badges/project_guard.webp";
import timezoneLocaleBadge from "../../assets/armor-badges/timezone_locale.webp";
import { LADY_BOX_PROPS } from "../box-status/boxPropsAssets";

const ARMOR_MODULE_BADGES: Record<string, string> = {
  exit_purity: exitPurityBadge,
  timezone_locale: timezoneLocaleBadge,
  account_exit_escort: accountExitEscortBadge,
  display_hardware: displayHardwareBadge,
  project_guard: projectGuardBadge,
  airlock_protocol: airlockProtocolBadge,
  dns_zero_leak: dnsZeroLeakBadge,
  dns_leak: dnsZeroLeakBadge,
  account_container: accountContainerBadge,
  host_sanitization: hostSanitizationBadge,
  browser_stealth: browserStealthBadge,
};

export function getArmorModuleBadge(moduleId: string): string {
  return ARMOR_MODULE_BADGES[moduleId] ?? LADY_BOX_PROPS.waxSealCrest;
}
