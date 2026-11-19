export type FlashStepState = "pending" | "running" | "done" | "error";

export type FlashCallbacks = {
  onStepChange?: (index: number, name: string, state: FlashStepState) => void;
  onProgress?: (step: string, current: number, total: number) => void;
  skipReset?: boolean;
};

export type Partition = {
  type: string;
  offset: number;
  size: number;
};

export class BrowserFirmwareFlasher {
  constructor(port?: unknown, options?: { baudrate?: number; expectedChip?: string; deviceName?: string });
  static requestPort(filters?: Array<{ usbVendorId: number; usbProductId?: number }> | null): Promise<unknown>;
  flashFirmware(firmwareData: Uint8Array, callbacks?: FlashCallbacks): Promise<{ partition: string; success: boolean }>;
  flashAppOnly(firmwareData: Uint8Array, callbacks?: FlashCallbacks): Promise<{ partition: string; offset: number }>;
  repairBootRegion(
    table: Partition[],
    options: FlashCallbacks & {
      bootloaderData?: Uint8Array | null;
      firmwareData?: Uint8Array | null;
      otadataData?: Uint8Array | null;
    }
  ): Promise<{ partitions: Partition[] }>;
}

export const S3_PARTITION_TABLE: Partition[];
export function fetchS3Bootloader(): Promise<Uint8Array>;
export function fetchBootApp0(): Promise<Uint8Array>;

export function md5(input: Uint8Array): Uint8Array;
