import { ChevronDown, Download, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BrowserFirmwareFlasher,
  fetchBootApp0,
  fetchS3Bootloader,
  S3_PARTITION_TABLE
} from "../lib/flasher.js";
import type { FlashStepState } from "../lib/flasher.js";
import { crossInkSerialFilters } from "../serialTransfer";

type FlashDeviceId = "xteink" | "x4-pro" | "x4-classic" | "sticky" | "picco" | "eego_a4";
type StableVariantId = "x3-x4" | "x4-pro" | "x4-classic" | "sticky" | "picco" | "eego_a4";
type FlashStatus = { tone: "success" | "error"; message: string } | null;
type StableReleaseInfo = {
  tag: string;
  channel: "stable" | "prerelease";
  download_tag?: string;
  published_at: string;
  html_url: string;
  variants: Array<{ id: StableVariantId; filename: string; size: number; development_mock?: boolean }>;
};

const DEVICES: Array<{ id: FlashDeviceId; name: string; detail: string }> = [
  { id: "xteink", name: "Xteink X3 / X4", detail: "Shared ESP32-C3 firmware" },
  { id: "x4-pro", name: "Xteink X4 Pro", detail: "ESP32-S3 firmware" },
  { id: "x4-classic", name: "Xteink X4 Classic", detail: "ESP32-S3 firmware" },
  { id: "sticky", name: "Seeed Studio Sticky", detail: "ESP32-S3 firmware" },
  { id: "picco", name: "BOOX Picco", detail: "ESP32-S3 firmware" },
  { id: "eego_a4", name: "EEGO A4 / A4 Lite", detail: "ESP32-S3 firmware" }
];

const DEVICE_CHIPS: Record<FlashDeviceId, string> = {
  xteink: "ESP32-C3",
  "x4-pro": "ESP32-S3",
  "x4-classic": "ESP32-S3",
  sticky: "ESP32-S3",
  picco: "ESP32-S3",
  eego_a4: "ESP32-S3"
};

function deviceVariantId(device: FlashDeviceId | null): StableVariantId | null {
  return device === "xteink" ? "x3-x4" : device;
}

function releaseSupportsDevice(release: StableReleaseInfo, device: FlashDeviceId | null) {
  return release.variants.some((variant) => variant.id === deviceVariantId(device));
}

function firmwareVariantLabel(variantId: StableVariantId) {
  if (variantId === "x3-x4") return "X3 / X4";
  if (variantId === "picco") return "Picco";
  if (variantId === "eego_a4") return "EEGO A4";
  if (variantId === "x4-pro") return "X4 Pro";
  if (variantId === "x4-classic") return "X4 Classic";
  return "Sticky";
}

function firmwareVariantDetail(variantId: StableVariantId) {
  if (variantId === "x3-x4") return "Shared ESP32-C3 firmware";
  if (variantId === "x4-pro") return "ESP32-S3 firmware";
  if (variantId === "x4-classic") return "ESP32-S3 firmware";
  return "ESP32-S3";
}

function releaseVariantIds(release: StableReleaseInfo | null, device: FlashDeviceId | null) {
  if (!release) return [];
  return release.variants
    .filter((variant) => variant.id === deviceVariantId(device))
    .map((variant) => variant.id);
}

const STANDARD_STEPS = [
  "Connect to device",
  "Validate partition table",
  "Read OTA data",
  "Flash firmware",
  "Update boot partition",
  "Disconnect"
];

const APP_ONLY_STEPS = [
  "Connect to device",
  "Read partition table",
  "Flash app partition",
  "Reset device"
];

const BOOT_REGION_STEPS = [
  "Connect to device",
  "Write bootloader + partition table + firmware",
  "Verify partition table",
  "Reset device"
];

function messageFromUnknown(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function webSerialSupported() {
  return typeof navigator !== "undefined" && typeof navigator.serial?.requestPort === "function";
}

function withDevelopmentReleases(releases: StableReleaseInfo[]) {
  if (!import.meta.env.DEV) return releases;

  const latestStable = releases.find((release) => release.channel === "stable");
  if (!latestStable) return releases;

  const previewStable: StableReleaseInfo = latestStable.variants.some((variant) => variant.id === "picco")
    ? latestStable
    : {
      ...latestStable,
      variants: [
        ...latestStable.variants,
        {
          id: "picco",
          filename: `firmware-picco-${latestStable.tag}.bin`,
          size: 5 * 1024 * 1024,
          development_mock: true
        }
      ]
    };
  releases = releases.map((release) => release === latestStable ? previewStable : release);
  if (releases.some((release) => release.channel === "prerelease")) return releases;

  return [
    ...releases,
    {
      ...previewStable,
      tag: `${latestStable.tag}-dev-preview`,
      channel: "prerelease" as const,
      download_tag: latestStable.tag
    }
  ];
}

function firmwareDownloadTag(releases: StableReleaseInfo[], selectedTag: string) {
  return releases.find((release) => release.tag === selectedTag)?.download_tag || selectedTag;
}

export function FlashToolsPanel() {
  const serialSupported = useMemo(webSerialSupported, []);
  const progressRef = useRef<HTMLDivElement | null>(null);
  const [device, setDevice] = useState<FlashDeviceId | null>(null);
  const [firmwareChoice, setFirmwareChoice] = useState<StableVariantId | null>(null);
  const [stableReleases, setStableReleases] = useState<StableReleaseInfo[]>([]);
  const [selectedReleaseTag, setSelectedReleaseTag] = useState("");
  const [stableReleaseError, setStableReleaseError] = useState("");
  const [lockedDevice, setLockedDevice] = useState(false);
  const [unlockConfirmed, setUnlockConfirmed] = useState(false);
  const [running, setRunning] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [steps, setSteps] = useState<string[]>([]);
  const [stepStates, setStepStates] = useState<FlashStepState[]>([]);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState<FlashStatus>(null);
  const [whatDevice, setWhatDevice] = useState(false)

  const requiresUnlockConfirmationX3X4 = lockedDevice && (device === "xteink");
  const requiresUnlockConfirmation = lockedDevice && (device === "x4-pro" || device === "x4-classic");
  const downloadAllowed = !(requiresUnlockConfirmation || requiresUnlockConfirmationX3X4) || unlockConfirmed;

  useEffect(() => {
    setUnlockConfirmed(false);
  }, [lockedDevice, device, firmwareChoice, selectedReleaseTag]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/firmware/crossink/releases")
      .then(async (response) => {
        if (!response.ok) throw new Error("CrossInk releases are temporarily unavailable.");
        return response.json() as Promise<{ releases: StableReleaseInfo[] }>;
      })
      .then(({ releases }) => {
        if (cancelled) return;
        setStableReleases(withDevelopmentReleases(releases));
      })
      .catch((error: unknown) => {
        if (!cancelled) setStableReleaseError(messageFromUnknown(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const compatibleStableReleases = stableReleases.filter(
    (release) => release.channel === "stable" && releaseSupportsDevice(release, device)
  );
  const compatiblePrereleaseReleases = stableReleases.filter(
    (release) => release.channel === "prerelease" && releaseSupportsDevice(release, device)
  );

  useEffect(() => {
    if (!device) return;
    setSelectedReleaseTag((currentTag) =>
      compatibleStableReleases.some((release) => release.tag === currentTag)
        ? currentTag
        : compatibleStableReleases[0]?.tag || ""
    );
  }, [device, stableReleases]);

  function selectDevice(nextDevice: FlashDeviceId) {
    if (running) return;
    setDevice(nextDevice);
    setFirmwareChoice(null);
    setSteps([]);
    setStepStates([]);
    setProgress(0);
    setStatus(null);
    setDownloadError("");
  }

  function selectFirmware(nextChoice: StableVariantId) {
    if (running) return;
    setFirmwareChoice(nextChoice);
    setSteps([]);
    setStepStates([]);
    setProgress(0);
    setStatus(null);
    setDownloadError("");
  }

  async function downloadFirmware(downloadFilename: string) {
    if (!firmwareChoice || !selectedReleaseTag || downloading || !downloadAllowed) return;

    const downloadTag = firmwareDownloadTag(stableReleases, selectedReleaseTag);
    setDownloading(true);
    setDownloadError("");
    try {
      let blob: Blob;
      if (isDevelopmentMock && selectedStableVariant) {
        const placeholder = new Uint8Array(selectedStableVariant.size);
        placeholder.set(new TextEncoder().encode("Inky Picco development preview. This is a placeholder download, not firmware.\n"));
        blob = new Blob([placeholder], { type: "application/octet-stream" });
      } else {
        const response = await fetch(
          `/api/firmware/crossink/releases/${encodeURIComponent(downloadTag)}/${firmwareChoice}`
        );
        if (!response.ok) {
          const detail = (await response.json().catch(() => null)) as { detail?: string } | null;
          throw new Error(detail?.detail || "Unable to download CrossInk firmware.");
        }
        blob = await response.blob();
      }

      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = downloadFilename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (error) {
      setDownloadError(messageFromUnknown(error));
    } finally {
      setDownloading(false);
    }
  }

  async function flashFirmware() {
    if (!device || !firmwareReady || isDevelopmentMock || running) return;

    const downloadTag = firmwareDownloadTag(stableReleases, selectedReleaseTag);

    let serialPort: unknown;
    try {
      serialPort = await BrowserFirmwareFlasher.requestPort(
        device === "x4-pro" || device === "x4-classic" || device === "picco" || device === "eego_a4"
          ? [{ usbVendorId: 0x303a }]
          : device === "sticky"
            ? crossInkSerialFilters
            : undefined
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) {
        setStatus({ tone: "error", message: messageFromUnknown(error) });
      }
      return;
    }

    const activeSteps =
      device === "picco"
        ? APP_ONLY_STEPS
        : device === "sticky" || device === "eego_a4"
          ? BOOT_REGION_STEPS
          : STANDARD_STEPS;
    const states: FlashStepState[] = activeSteps.map(() => "pending");
    setRunning(true);
    setSteps(activeSteps);
    setStepStates([...states]);
    setProgress(0);
    setStatus(null);
    window.setTimeout(() => progressRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);

    try {
      const response = await fetch(
        `/api/firmware/crossink/releases/${encodeURIComponent(downloadTag)}/${firmwareChoice}`
      );
      if (!response.ok) {
        const detail = (await response.json().catch(() => null)) as { detail?: string } | null;
        throw new Error(detail?.detail || "Unable to download CrossInk firmware.");
      }
      const firmwareData = new Uint8Array(await response.arrayBuffer());
      const callbacks = {
        onStepChange: (index: number, _name: string, state: FlashStepState) => {
          states[index] = state;
          setStepStates([...states]);
        },
        onProgress: (_step: string, current: number, total: number) => {
          setProgress(total > 0 ? (current / total) * 100 : 0);
        }
      };

      if (device === "sticky" || device === "eego_a4") {
        const [bootloaderData, otadataData] = await Promise.all([fetchS3Bootloader(), fetchBootApp0()]);
        const flasher = new BrowserFirmwareFlasher(serialPort, {
          baudrate: 921600,
          expectedChip: DEVICE_CHIPS[device],
          deviceName: DEVICES.find((candidate) => candidate.id === device)?.name
        });
        await flasher.repairBootRegion(S3_PARTITION_TABLE, {
          ...callbacks,
          bootloaderData,
          firmwareData,
          otadataData
        });
      } else {
        const flasher = new BrowserFirmwareFlasher(serialPort, {
          expectedChip: DEVICE_CHIPS[device],
          deviceName: DEVICES.find((candidate) => candidate.id === device)?.name
        });
        if (device === "picco") {
          await flasher.flashAppOnly(firmwareData, callbacks);
        } else {
          await flasher.flashFirmware(firmwareData, { ...callbacks, skipReset: true });
        }
      }

      setProgress(100);
      setStatus({ tone: "success", message: "Flash complete. Follow the restart instructions below." });
    } catch (error) {
      const runningStep = states.findIndex((state) => state === "running");
      if (runningStep >= 0) {
        states[runningStep] = "error";
        setStepStates([...states]);
      }
      setStatus({ tone: "error", message: messageFromUnknown(error) });
    } finally {
      setRunning(false);
    }
  }

  const selectedRelease = stableReleases.find((release) => release.tag === selectedReleaseTag) || null;
  const selectedStableRelease =
    compatibleStableReleases.find((release) => release.tag === selectedReleaseTag) ||
    compatibleStableReleases[0] ||
    null;
  const selectedPrereleaseRelease =
    compatiblePrereleaseReleases.find((release) => release.tag === selectedReleaseTag) ||
    compatiblePrereleaseReleases[0] ||
    null;
  const selectedStableVariant = selectedRelease?.variants.find((variant) => variant.id === firmwareChoice) || null;
  const isDevelopmentMock = import.meta.env.DEV && selectedStableVariant?.development_mock === true;
  const selectedFirmwareName = selectedStableVariant?.filename || "firmware.bin";
  const firmwareReady = Boolean(device && firmwareChoice && selectedStableVariant);
  const stableVariantIds = releaseVariantIds(selectedStableRelease, device);
  const prereleaseVariantIds = releaseVariantIds(selectedPrereleaseRelease, device);

  return (
    <section className="flash-tools-page" role="tabpanel" id="flash-tools-panel" aria-labelledby="flash-tools-tab">
      <div className="flash-tools-content">
        {!serialSupported && !lockedDevice && (
          <div className="flash-message warning">
            USB Serial detection is unavailable in this browser. Use a supported desktop browser, such as Chrome, Firefox, or Edge to flash firmware.
          </div>
        )}
        <div className="panel flash-tools-intro">
          <div className="heading-line">
            <Zap size={16} />
            <h2>Flash Tools</h2>
          </div>
          {!lockedDevice ? (
            <p>
              Install a Cross<span className="serif">I</span>nk release directly from your browser over USB.
            </p>
          ) : (
            <p>
              Download a Cross<span className="serif">I</span>nk release as an <code>update.bin</code> file to copy to
              your SD card.
            </p>
          )}

          <label className="toggle-field flash-locked-toggle">
            <input
              type="checkbox"
              checked={lockedDevice}
              disabled={running || downloading}
              onChange={(event) => {
                const nextLockedDevice = event.target.checked;
                setLockedDevice(nextLockedDevice);
                if (nextLockedDevice) {
                  setDevice("xteink");
                  setFirmwareChoice(null);
                }
                setSteps([]);
                setStepStates([]);
                setProgress(0);
                setStatus(null);
                setDownloadError("");
              }}
            />
            <span>I have a locked device</span>
          </label>
        </div>
        {lockedDevice && (
          <div className="flash-device-warning" role="alert">
            <strong>STOP!</strong> Make sure you select the correct device otherwise you risk <u>permanently</u> damaging your
            device. Do <strong>NOT</strong> attempt to flash anything other than the <code>.bin</code> for your device's model.
            <p><a className="what-device" role="button" onClick={() => setWhatDevice(!whatDevice)}>What device do I have?</a></p>
          </div>
        )}
        {whatDevice && (<section className="panel what-device">
          <h4>Unsure what device you have?</h4>
          <ul>
            <li><strong>X4</strong>: Up/Down buttons are on the right side and you have a USB-C port.</li>
            <li><strong>X4 Classic/V2</strong>: Up/Down buttons are on both the left and right side and you have a POGO port. Your power button is on the right side of the device.</li>
            <li><strong>X4 Pro</strong>: You have a touchscreen with a frontlight.</li>
            <hr />
            <li><strong>X3</strong>: Up/Down buttons are on both the left and right side and you have a POGO port. Your power button is on the top of the device.</li>
            <li><strong>Sticky</strong>: If you don't know if you have one of these then you probably don't.</li>
          </ul>
        </section>)}

        <section className="panel flash-step-card">
          <div className="flash-step-heading">
            <span>1</span>
            <h2>Select your device</h2>
          </div>
          <div className="flash-device-grid">
            {DEVICES.filter(
              (option) => !lockedDevice || (option.id !== "sticky" && option.id !== "picco" && option.id !== "eego_a4")
            ).map(
              (option) => (
                <button
                  key={option.id}
                  type="button"
                  className={device === option.id ? "selected" : ""}
                  disabled={running}
                  onClick={() => selectDevice(option.id)}
                >
                  <strong>{option.name}</strong>
                  <small>{option.detail}</small>
                </button>
              )
            )}
          </div>
        </section>

        {device && (
          <section className="panel flash-step-card">
            <div className="flash-step-heading">
              <span>2</span>
              <h2>Choose firmware</h2>
            </div>
            {device === "sticky" && (
              <div className="flash-message warning" role="alert">
                If you recently purchased a new Sticky with the matte screen, you <strong>MUST</strong> download the latest CrossInk release candidate (RC) for display compatibility since v1.6.1 does not have the right display drivers for your device.
              </div>
            )}
            {compatibleStableReleases.length > 0 && (
              <label className="field flash-version-field">
                <span>
                  Stable Cross<span className="serif">I</span>nk version (last 3 shown)
                </span>
                <span className="select-control">
                  <select
                    value={selectedStableRelease?.tag || ""}
                    disabled={running}
                    onChange={(event) => {
                      setSelectedReleaseTag(event.target.value);
                      setFirmwareChoice(null);
                      setSteps([]);
                      setStepStates([]);
                      setProgress(0);
                      setStatus(null);
                      setDownloadError("");
                    }}
                  >
                    {compatibleStableReleases.map((release, index) => (
                      <option key={release.tag} value={release.tag}>
                        {release.tag}
                        {index === 0 ? " (latest)" : ""}
                      </option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" />
                </span>
              </label>
            )}
            <div className="flash-firmware-grid">
              {stableVariantIds.map((variantId) => {
                const variant = selectedStableRelease?.variants.find((item) => item.id === variantId);
                return (
                  <button
                    key={variantId}
                    type="button"
                    className={selectedRelease?.channel === "stable" && firmwareChoice === variantId ? "selected" : ""}
                    disabled={running || !variant}
                    onClick={() => {
                      if (selectedStableRelease) setSelectedReleaseTag(selectedStableRelease.tag);
                      selectFirmware(variantId);
                    }}
                  >
                    <strong>{firmwareVariantLabel(variantId)}</strong>
                    <small>
                      {variant
                        ? `${firmwareVariantDetail(variantId)} · ${(variant.size / 1024 / 1024).toFixed(1)} MB`
                        : selectedStableRelease
                          ? "Unavailable"
                          : stableReleases.length > 0
                            ? "Unavailable"
                            : "Loading…"}
                    </small>
                  </button>
                );
              })}
            </div>
            {compatiblePrereleaseReleases.length > 0 && (
              <div className="flash-prerelease-section">
                <hr />
                <label className="field flash-version-field">
                  <span id="pr-label">
                    Pre-Release Cross<span className="serif">I</span>nk builds
                  </span>
                  <span className="select-control">
                    <select
                      value={selectedPrereleaseRelease?.tag || ""}
                      disabled={running}
                      onChange={(event) => {
                        setSelectedReleaseTag(event.target.value);
                        setFirmwareChoice(null);
                        setSteps([]);
                        setStepStates([]);
                        setProgress(0);
                        setStatus(null);
                        setDownloadError("");
                      }}
                    >
                      {compatiblePrereleaseReleases.map((release, index) => (
                        <option key={release.tag} value={release.tag}>
                          {release.tag}
                          {index === 0 ? " (latest)" : ""}
                        </option>
                      ))}
                    </select>
                    <ChevronDown aria-hidden="true" />
                  </span>
                </label>
                <div className="flash-firmware-grid">
                  {prereleaseVariantIds.map((variantId) => {
                    const variant = selectedPrereleaseRelease?.variants.find((item) => item.id === variantId);
                    return (
                      <button
                        key={variantId}
                        type="button"
                        className={
                          selectedRelease?.channel === "prerelease" && firmwareChoice === variantId ? "selected" : ""
                        }
                        disabled={running || !variant}
                        onClick={() => {
                          if (selectedPrereleaseRelease) setSelectedReleaseTag(selectedPrereleaseRelease.tag);
                          selectFirmware(variantId);
                        }}
                      >
                        <strong>{firmwareVariantLabel(variantId)}</strong>
                        <small>
                          {variant
                            ? `${firmwareVariantDetail(variantId)} · ${(variant.size / 1024 / 1024).toFixed(1)} MB`
                            : "Unavailable"}
                        </small>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {device &&
              !stableReleaseError &&
              stableReleases.length > 0 &&
              compatibleStableReleases.length === 0 &&
              compatiblePrereleaseReleases.length === 0 && (
                <div className="flash-message warning">
                  No {firmwareVariantLabel(deviceVariantId(device)!)} firmware is
                  currently available from GitHub.
                </div>
              )}
            {stableReleaseError && <div className="flash-message error">{stableReleaseError}</div>}
          </section>
        )}

        {firmwareReady && device && (
          <section className="panel flash-step-card">
            <div className="flash-step-heading">
              <span>3</span>
              <h2>Flash</h2>
            </div>
            <div className="flash-message warning">
              {lockedDevice ? (
                <div>
                  {!requiresUnlockConfirmation ? (
                    <>
                      <p>
                        <strong>Option 1:</strong>
                      </p>
                      Steps when Flashing from <strong>Stock Xteink Firmware:</strong>
                      <ol>
                        <li>
                          Download the <code>update.bin</code> file
                        </li>
                        <li>Copy it to the root of your SD card (not inside any folders)</li>
                        <li>Re-insert the SD card into the device and restart it</li>
                        <li>Plug your device into USB power</li>
                        <li>
                          Hold the power + up buttons at the same time for 3+ seconds until you see the device begin
                          installation. Note: On the X3, the "Up" button is on the left side.
                        </li>
                      </ol>
                      <hr />
                      <p>
                        <strong>Option 2:</strong>
                      </p>
                    </>
                  ) : (
                    <>
                      <div style={{ textAlign: "center", fontSize: "18px" }}>
                        <span>
                          Coming from <strong>Stock Xteink Firmware</strong>? You must use the{" "}
                          <a href="https://crosspointreader.com/unlocker">OTA Unlocker</a> first!
                        </span>
                        <hr />
                      </div>
                    </>
                  )}
                  Steps when <strong><i>updating</i></strong> from{" "}
                  <strong>
                    Cross<span className="serif">I</span>nk
                  </strong>{" "}
                  (or other firmware with SD Card Firmware Update capabilities)
                  <ol>
                    <li>
                      Download the <code>update.bin</code> file (note when updating from Cross
                      <span className="serif">I</span>nk, the filename does not matter)
                    </li>
                    <li>Copy it anywhere on your SD card</li>
                    <li>Re-insert the SD card into the device and restart it</li>
                    <li>
                      In CrossInk, go to{" "}
                      <code>
                        Settings {`>`} System {`>`} SD Card Firmware Update
                      </code>
                    </li>
                    <li>
                      Navigate to the downloaded <code>update.bin</code> file. The device will validate the firmware and
                      begin installation.
                    </li>
                  </ol>
                </div>
              ) : device === "eego_a4" ? (
                "Connect EEGO A4 over USB and leave the cable connected until flashing completes."
              ) : device === "picco" ? (
                "Connect Picco over USB. From stock firmware, hold Power and Volume Up (+) together for more than 10 seconds to enter serial flash mode. This is usually unnecessary when already running CrossInk or CrossPoint. Leave USB connected until flashing completes."
              ) : device === "x4-pro" || device === "x4-classic" ? (
                `Keep the ${device === "x4-classic" ? "X4 Classic" : "X4 Pro"} awake at its home screen and leave the USB cable connected until flashing completes. If the browser cannot detect it, remove the SD card and try again.`
              ) : (
                "Keep the device awake at its home screen and leave the USB cable connected until flashing completes."
              )}
            </div>
            {isDevelopmentMock && (
              <div className="flash-message warning">
                Development preview: the download is a placeholder, not firmware. Flashing is disabled for this preview.
              </div>
            )}
            {lockedDevice ? (
              <>
                {requiresUnlockConfirmation && (
                  <label className="toggle-field flash-unlock-confirmation">
                    <input
                      type="checkbox"
                      checked={unlockConfirmed}
                      disabled={running || downloading}
                      onChange={(event) => setUnlockConfirmed(event.target.checked)}
                    />
                    <span>
                      I have already unlocked my {firmwareVariantLabel(device)} using the OTA Unlocker tool and confirm that I will be flashing this only to an <strong><u>{firmwareVariantLabel(device)}</u></strong>.
                    </span>
                  </label>
                )}
                {requiresUnlockConfirmationX3X4 && (
                  <label className="toggle-field flash-unlock-confirmation">
                    <input
                      type="checkbox"
                      checked={unlockConfirmed}
                      disabled={running || downloading}
                      onChange={(event) => setUnlockConfirmed(event.target.checked)}
                    />
                    <span>
                      I confirm that my device is an <strong>X4 (the one with a USB-C port) or an X3</strong>.
                    </span>
                  </label>
                )}
                <button
                  className="primary icon-text flash-action"
                  type="button"
                  disabled={running || downloading || !downloadAllowed}
                  onClick={() => downloadFirmware("update.bin")}
                >
                  <Download size={16} />
                  {downloading ? "Downloading…" : "Download update.bin"}
                </button>
              </>
            ) : (
              <>
                <button
                  className="primary icon-text flash-action"
                  type="button"
                  disabled={running || downloading || !serialSupported || isDevelopmentMock}
                  onClick={flashFirmware}
                >
                  <Zap size={16} />
                  {running ? "Flashing…" : `Flash ${selectedFirmwareName}`}
                </button>
                <aside className="flash-optional-download" aria-label="Optional firmware download">
                  <strong>
                    {device === "picco" ? "Optional: save firmware file" : "Optional: manual SD card download"}
                  </strong>
                  {device === "picco" ? (
                    <p>Use USB flashing to install Picco firmware. You can also save the app image for later.</p>
                  ) : device === "eego_a4" ? (
                    <p>
                      Use USB flashing for the first install. An EEGO A4 already running CrossInk can install this{" "}
                      <code>.bin</code> file from Settings {`>`} System {`>`} SD Card Firmware Update.
                    </p>
                  ) : device === "x4-pro" || device === "x4-classic" ? (
                    <p>
                      An {device === "x4-classic" ? "X4 Classic" : "X4 Pro"} already running Cross
                      <span className="serif">I</span>nk can install this{" "}
                      <code>.bin</code> file from{" "}
                      <code>
                        Settings {`>`} System {`>`} SD Card Firmware Update
                      </code>
                      . Stock Xteink firmware cannot install it from SD; use USB flashing above instead.
                    </p>
                  ) : (
                    <p>
                      This is not required for USB flashing. Download the firmware file only if you plan to install it
                      manually from an SD card.
                    </p>
                  )}
                  <button
                    className="icon-text flash-download-action"
                    type="button"
                    disabled={running || downloading}
                    onClick={() => downloadFirmware(selectedFirmwareName)}
                  >
                    <Download size={16} />
                    {downloading ? "Downloading…" : `Download ${selectedFirmwareName}`}
                  </button>
                </aside>
              </>
            )}
            {downloadError && <div className="flash-message error">{downloadError}</div>}
          </section>
        )
        }

        {
          steps.length > 0 && (
            <section ref={progressRef} className="panel flash-progress-card">
              <h2>Flash progress</h2>
              <ol>
                {steps.map((step, index) => (
                  <li key={step} className={stepStates[index] || "pending"}>
                    <span aria-hidden="true">
                      {stepStates[index] === "done" ? "✓" : stepStates[index] === "error" ? "×" : "•"}
                    </span>
                    <div>
                      <strong>{step}</strong>
                      {stepStates[index] === "running" &&
                        (step.toLowerCase().includes("flash") || step.toLowerCase().includes("write")) && (
                          <progress max="100" value={progress} aria-label={`${progress.toFixed(0)}% flashed`} />
                        )}
                    </div>
                  </li>
                ))}
              </ol>
              {status && <div className={`flash-message ${status.tone}`}>{status.message}</div>}
            </section>
          )
        }

        {
          status?.tone === "success" && device && (
            <section className="panel flash-restart-card">
              <h2>After flashing</h2>
              <p>
                {device === "picco"
                  ? "Press and hold the power button to restart Picco."
                  : device === "eego_a4"
                    ? "Press the power button to boot EEGO A4."
                    : device === "x4-pro" || device === "x4-classic"
                      ? "Unplug and reconnect the USB cable, then press and hold the power button to boot."
                      : "Unplug and reconnect the USB cable, then reset the device (tap the reset button and then hold power)"}
              </p>
            </section>
          )
        }
      </div >
    </section >
  );
}
