import cpuCoreAnim from "../../assets/equipment/cpu_core.webp";
import cpuCorePoster from "../../assets/equipment/cpu_core-poster.webp";
import memoryVesselAnim from "../../assets/equipment/memory_vessel.webp";
import memoryVesselPoster from "../../assets/equipment/memory_vessel-poster.webp";
import storageVaultAnim from "../../assets/equipment/storage_vault.webp";
import storageVaultPoster from "../../assets/equipment/storage_vault-poster.webp";

export type EquipmentSpriteId = "memory_vessel" | "cpu_core" | "storage_vault";

export interface EquipmentSpriteAsset {
  /** Transparent looping Animated WebP sprite. */
  animated: string;
  /** Lightweight static single-frame WebP for reduced motion or hidden window. */
  poster: string;
}

export const EQUIPMENT_ASSETS: Record<EquipmentSpriteId, EquipmentSpriteAsset> = {
  memory_vessel: { animated: memoryVesselAnim, poster: memoryVesselPoster },
  cpu_core: { animated: cpuCoreAnim, poster: cpuCorePoster },
  storage_vault: { animated: storageVaultAnim, poster: storageVaultPoster },
};

/**
 * Selects the looping Animated WebP when motion is active and the window is visible,
 * falling back to the lightweight static poster otherwise.
 */
export function selectEquipmentImage(
  id: EquipmentSpriteId,
  options: { animated: boolean } = { animated: true },
): string {
  const entry = EQUIPMENT_ASSETS[id];
  return options.animated ? entry.animated : entry.poster;
}
