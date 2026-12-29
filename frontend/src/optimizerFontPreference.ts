import type { DeviceTarget, OptimizerSettings } from "./appTypes";
import { deviceTargetDefinition } from "./deviceTargets";

// null is automatic. The resolved API/browser optimizer setting is always boolean.
export type OptimizerPreferences = Omit<OptimizerSettings, "remove_fonts"> & { remove_fonts: boolean | null };

export function resolveRemoveFonts(device: DeviceTarget, preference: boolean | null): boolean {
  return preference ?? !deviceTargetDefinition(device).supportsEmbeddedFonts;
}

export function readRemoveFontsPreference(stored: unknown): boolean | null {
  if (!stored || typeof stored !== "object" || !("remove_fonts" in stored)) return null;
  const value = stored.remove_fonts;
  if (value === false) return false;
  // Legacy storage saved true even if it was never touched. New storage marks
  // explicit choices so that an intentional true survives a device switch.
  return value === true && "font_preference_version" in stored && stored.font_preference_version === 1 ? true : null;
}
