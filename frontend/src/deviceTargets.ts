import type { DeviceTarget } from "./appTypes";

export type OptimizationProfile = {
  width: number;
  height: number;
  displayLabel: string;
};

export type DeviceTargetDefinition = {
  id: DeviceTarget;
  label: string;
  profile: OptimizationProfile;
  supportsEmbeddedFonts: boolean;
};

const PROFILE_480_X_800: OptimizationProfile = {
  width: 800,
  height: 480,
  displayLabel: "480 × 800 display"
};

const PROFILE_528_X_792: OptimizationProfile = {
  width: 792,
  height: 528,
  displayLabel: "528 × 792 display"
};

const PROFILE_552_X_768: OptimizationProfile = {
  width: 768,
  height: 552,
  displayLabel: "552 × 768 display"
};

const PROFILE_684_X_1216: OptimizationProfile = {
  width: 1216,
  height: 684,
  displayLabel: "684 × 1216 display"
};

export const DEVICE_TARGETS: Record<DeviceTarget, DeviceTargetDefinition> = {
  x4: { id: "x4", label: "Xteink X4", profile: PROFILE_480_X_800, supportsEmbeddedFonts: false },
  x3: { id: "x3", label: "Xteink X3", profile: PROFILE_528_X_792, supportsEmbeddedFonts: false },
  "x4-pro": { id: "x4-pro", label: "Xteink X4 Pro", profile: PROFILE_480_X_800, supportsEmbeddedFonts: true },
  "x4-classic": {
    id: "x4-classic",
    label: "Xteink X4 Classic",
    profile: PROFILE_480_X_800,
    supportsEmbeddedFonts: true
  },
  sticky: { id: "sticky", label: "Seeed Studio Sticky", profile: PROFILE_480_X_800, supportsEmbeddedFonts: true },
  picco: { id: "picco", label: "BOOX Picco", profile: PROFILE_480_X_800, supportsEmbeddedFonts: true },
  eego_a4: { id: "eego_a4", label: "EEGO A4", profile: PROFILE_552_X_768, supportsEmbeddedFonts: true },
  "metalio-eink4-plus": {
    id: "metalio-eink4-plus",
    label: "Metalio E-Ink4 Plus",
    profile: PROFILE_684_X_1216,
    supportsEmbeddedFonts: true
  }
};

export const DEVICE_TARGET_OPTIONS = [
  DEVICE_TARGETS.x4,
  DEVICE_TARGETS.x3,
  DEVICE_TARGETS["x4-pro"],
  DEVICE_TARGETS["x4-classic"],
  DEVICE_TARGETS.sticky,
  DEVICE_TARGETS.picco,
  DEVICE_TARGETS.eego_a4,
  DEVICE_TARGETS["metalio-eink4-plus"]
];

export function isDeviceTarget(value: unknown): value is DeviceTarget {
  return typeof value === "string" && Object.hasOwn(DEVICE_TARGETS, value);
}

export function deviceTargetDefinition(device: DeviceTarget) {
  return DEVICE_TARGETS[device];
}
