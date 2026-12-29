from dataclasses import dataclass
from typing import Literal


DeviceTarget = Literal["x4", "x3", "x4-pro", "x4-classic", "sticky", "picco", "eego_a4", "metalio-eink4-plus"]


@dataclass(frozen=True)
class OptimizationTarget:
    width: int
    height: int


PROFILE_480_X_800 = OptimizationTarget(width=800, height=480)
PROFILE_528_X_792 = OptimizationTarget(width=792, height=528)
PROFILE_552_X_768 = OptimizationTarget(width=768, height=552)
PROFILE_684_X_1216 = OptimizationTarget(width=1216, height=684)

OPTIMIZATION_TARGETS: dict[DeviceTarget, OptimizationTarget] = {
    "x4": PROFILE_480_X_800,
    "x3": PROFILE_528_X_792,
    "x4-pro": PROFILE_480_X_800,
    "x4-classic": PROFILE_480_X_800,
    "sticky": PROFILE_480_X_800,
    "picco": PROFILE_480_X_800,
    "eego_a4": PROFILE_552_X_768,
    "metalio-eink4-plus": PROFILE_684_X_1216,
}


def optimization_target_for(device: DeviceTarget) -> OptimizationTarget:
    return OPTIMIZATION_TARGETS[device]
