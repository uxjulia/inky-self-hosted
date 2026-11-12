import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { BrowserFirmwareFlasher, parsePartitionTable, pickBootAppPartition, S3_PARTITION_TABLE } from './flasher.js';

// Retail layout from CrossInk's partitions_picco.csv and crosspoint-tools.
const PICCO_PARTITIONS = [
  { type: 'data-nvs', offset: 0x9000, size: 0xc000 },
  { type: 'data-ota', offset: 0x15000, size: 0x2000 },
  { type: 'app-factory', offset: 0x20000, size: 0xc0000 },
  { type: 'app-ota_0', offset: 0xe0000, size: 0xe70000 },
  { type: 'data-spiffs', offset: 0xf50000, size: 0x80000 },
  { type: 'data-coredump', offset: 0xfd0000, size: 0x10000 },
];

function partitionBinary(partitions = PICCO_PARTITIONS) {
  const types = {
    'data-nvs': [1, 2], 'data-ota': [1, 0], 'app-factory': [0, 0],
    'app-ota_0': [0, 0x10], 'app-ota_1': [0, 0x11],
    'data-spiffs': [1, 0x82], 'data-coredump': [1, 3],
  };
  const raw = Buffer.alloc(0x1000, 0xff);
  partitions.forEach((p, i) => {
    const offset = i * 32;
    raw.fill(0, offset, offset + 32);
    raw.set([0xaa, 0x50, ...types[p.type]], offset);
    raw.writeUInt32LE(p.offset, offset + 4);
    raw.writeUInt32LE(p.size, offset + 8);
  });
  const checksumOffset = partitions.length * 32;
  raw.set([0xeb, 0xeb], checksumOffset);
  raw.set(createHash('md5').update(raw.subarray(0, checksumOffset)).digest(), checksumOffset + 16);
  return raw;
}

function otadataWithSeq(seq) {
  const raw = Buffer.alloc(0x2000, 0xff);
  raw.writeUInt32LE(seq, 0);
  raw.writeUInt32LE(2, 0x18); // VALID
  let crc = 0;
  for (const byte of raw.subarray(0, 4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  raw.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 0x1c);
  return raw;
}

function firmware(chipId = 9, dataSize = 16) {
  const checksumEnd = (32 + dataSize + 16) & ~15;
  const raw = Buffer.alloc(checksumEnd);
  raw[0] = 0xe9;
  raw[1] = 1;
  raw.writeUInt16LE(chipId, 12);
  raw.writeUInt32LE(dataSize, 28);
  raw[checksumEnd - 1] = 0xef;
  return raw;
}

function mockFlasher({ table = partitionBinary(), ota = otadataWithSeq(2), failWrite = false } = {}) {
  const flasher = new BrowserFirmwareFlasher(null, { expectedChip: 'ESP32-S3', deviceName: 'BOOX Picco' });
  const writes = [], reads = [], disconnects = [];
  flasher.connect = async () => {
    flasher.espLoader = {
      readFlash: async (offset, size) => {
        reads.push({ offset, size });
        if (offset === 0x8000) return table;
        if (offset === 0x15000) return ota;
        throw new Error(`Unexpected flash read at ${offset}`);
      },
      ui8ToBstr: (data) => Buffer.from(data).toString('latin1'),
      writeFlash: async (options) => {
        writes.push(options);
        if (failWrite) throw new Error('USB disconnected');
        options.reportProgress(0, options.fileArray[0].data.length, options.fileArray[0].data.length);
      },
    };
  };
  flasher.disconnect = async (skipReset) => { disconnects.push(skipReset); flasher.espLoader = null; };
  return { flasher, writes, reads, disconnects };
}

test('parses Picco factory recovery separately from the OTA app', () => {
  assert.deepEqual(parsePartitionTable(partitionBinary()), PICCO_PARTITIONS);
});

test('single-slot Picco always targets the app and preserves safeboot', () => {
  for (const ota of [null, Buffer.alloc(0x2000, 0xff), otadataWithSeq(1), otadataWithSeq(2), otadataWithSeq(99)]) {
    assert.equal(pickBootAppPartition(PICCO_PARTITIONS, ota), PICCO_PARTITIONS[3]);
  }
  assert.throws(() => pickBootAppPartition([PICCO_PARTITIONS[2]]), /Recovery will not be overwritten/);
});

test('app selection respects the boot selector for two OTA slots', () => {
  const slots = [
    { type: 'app-ota_0', offset: 0x10000, size: 0x640000 },
    { type: 'app-ota_1', offset: 0x650000, size: 0x640000 },
  ];
  assert.equal(pickBootAppPartition(slots, otadataWithSeq(1)), slots[0]);
  assert.equal(pickBootAppPartition(slots, otadataWithSeq(2)), slots[1]);
});

test('rejects unsafe, overlapping and unaligned app partitions', () => {
  for (const change of [
    { offset: 0 }, { size: 0 }, { size: 0xffffffff }, { offset: 0xe0001 },
    { offset: 0x20000 }, { offset: 0xf00000 },
  ]) {
    const partitions = PICCO_PARTITIONS.map((p) => p.type === 'app-ota_0' ? { ...p, ...change } : p);
    assert.throws(() => pickBootAppPartition(partitions));
  }
});

test('app-only flash writes exactly the app, preserving all vendor partitions and OTA data', async () => {
  const { flasher, writes, reads, disconnects } = mockFlasher();
  const image = firmware();
  const steps = [], progress = [];
  const result = await flasher.flashAppOnly(image, {
    onStepChange: (...args) => steps.push(args),
    onProgress: (...args) => progress.push(args),
  });
  assert.deepEqual(result, { partition: 'app-ota_0', offset: 0xe0000 });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].fileArray, [{ address: 0xe0000, data: image.toString('latin1') }]);
  assert.equal(writes[0].eraseAll, false);
  assert.equal(writes[0].flashMode, 'keep');
  assert.deepEqual(reads, [{ offset: 0x8000, size: 0x1000 }, { offset: 0x15000, size: 0x2000 }]);
  assert.deepEqual(disconnects, [false]);
  assert.deepEqual(steps.filter((s) => s[2] === 'done').map((s) => s[0]), [0, 1, 2, 3]);
  assert.equal(progress.at(-1)[1], image.length);
});

test('invalid and wrong-chip images fail before connecting or writing', async () => {
  for (const [image, error] of [[Buffer.from('not firmware'), /header is truncated/], [firmware(5), /targets ESP32-C3/]]) {
    const { flasher, writes, reads } = mockFlasher();
    await assert.rejects(flasher.flashAppOnly(image), error);
    assert.equal(reads.length, 0);
    assert.equal(writes.length, 0);
  }
});

test('rejects oversized app images without writing', async () => {
  const partitions = PICCO_PARTITIONS.map((p) => p.type === 'app-ota_0' ? { ...p, size: 0x1000 } : p);
  const { flasher, writes, disconnects } = mockFlasher({ table: partitionBinary(partitions) });
  await assert.rejects(flasher.flashAppOnly(firmware(9, 0x1000)), /Firmware too large/);
  assert.equal(writes.length, 0);
  assert.deepEqual(disconnects, [true]);
});

test('rejects corrupt partition tables without writing', async () => {
  for (const offset of [0, 4, 6 * 32 + 16]) {
    const table = partitionBinary();
    table[offset] ^= 1;
    const { flasher, writes } = mockFlasher({ table });
    await assert.rejects(flasher.flashAppOnly(firmware()), /partition table/i);
    assert.equal(writes.length, 0);
  }
});

test('rejects incomplete partition and OTA reads without writing', async () => {
  for (const options of [{ table: partitionBinary().subarray(0, 32) }, { ota: Buffer.alloc(4) }]) {
    const { flasher, writes } = mockFlasher(options);
    await assert.rejects(flasher.flashAppOnly(firmware()), /read is incomplete/);
    assert.equal(writes.length, 0);
  }
});

test('releases the port after a failed write so flashing can be retried', async () => {
  const { flasher, disconnects } = mockFlasher({ failWrite: true });
  await assert.rejects(flasher.flashAppOnly(firmware()), /USB disconnected/);
  assert.deepEqual(disconnects, [true]);
});

// EEGO A4 follows crosspoint-tools' full S3 boot-region install. The shared
// Sticky assets have the same bytes as its PaperMono bootloader/boot_app0.
const s3Bootloader = readFileSync(new URL('../../public/firmware/sticky-bootloader.bin', import.meta.url));
const s3BootApp0 = readFileSync(new URL('../../public/firmware/sticky-boot-app0.bin', import.meta.url));
const EEGO_PARTITIONS = [
  { type: 'data-nvs', offset: 0x9000, size: 0x5000 },
  { type: 'data-ota', offset: 0xe000, size: 0x2000 },
  { type: 'app-ota_0', offset: 0x10000, size: 0x640000 },
  { type: 'app-ota_1', offset: 0x650000, size: 0x640000 },
  { type: 'data-spiffs', offset: 0xc90000, size: 0x360000 },
  { type: 'data-coredump', offset: 0xff0000, size: 0x10000 },
];

function mockEegoFlasher({ failWrite = false, corruptReadback = false } = {}) {
  const flasher = new BrowserFirmwareFlasher(null, {
    expectedChip: 'ESP32-S3', deviceName: 'EEGO A4', baudrate: 921600,
  });
  const writes = [], disconnects = [];
  let connections = 0;
  flasher.connect = async () => {
    connections++;
    flasher.espLoader = {
      ui8ToBstr: (data) => Buffer.from(data).toString('latin1'),
      writeFlash: async (options) => {
        writes.push(options);
        if (failWrite) throw new Error('USB disconnected');
        options.reportProgress(0, 100, 100);
      },
      readFlash: async (offset, size) => {
        assert.equal(offset, 0x8000);
        assert.equal(size, 0x1000);
        return corruptReadback ? Buffer.alloc(0x1000, 0xff) : partitionBinary(EEGO_PARTITIONS);
      },
    };
  };
  flasher.disconnect = async (skipReset) => { disconnects.push(skipReset); flasher.espLoader = null; };
  return { flasher, writes, disconnects, connections: () => connections };
}

function eegoInstallOptions(firmwareData = firmware()) {
  return { firmwareData, bootloaderData: s3Bootloader, otadataData: s3BootApp0 };
}

test('EEGO shared boot assets match crosspoint-tools and select app0', () => {
  assert.equal(createHash('sha256').update(s3Bootloader).digest('hex'),
    '09c6a477ac9b33721e9ea455fda1e29dc5b2f35c85d0b858b693defcab6f19fb');
  assert.equal(s3Bootloader.readUInt16LE(12), 9); // ESP32-S3
  assert.equal(s3Bootloader[2], 2); // DIO
  assert.equal(s3Bootloader[3], 0x4f); // 16 MB, 80 MHz
  assert.equal(pickBootAppPartition(EEGO_PARTITIONS, s3BootApp0).offset, 0x10000);
});

test('EEGO install writes reference boot region and app0 while preserving NVS', async () => {
  const { flasher, writes, disconnects } = mockEegoFlasher();
  const image = firmware();
  const steps = [];
  assert.deepEqual(S3_PARTITION_TABLE, EEGO_PARTITIONS);
  const result = await flasher.repairBootRegion(S3_PARTITION_TABLE, {
    ...eegoInstallOptions(image),
    onStepChange: (...args) => steps.push(args),
  });
  assert.deepEqual(result.partitions, EEGO_PARTITIONS);
  assert.equal(writes.length, 1);
  const write = writes[0];
  assert.deepEqual(write.fileArray.map((entry) => entry.address), [0, 0x8000, 0xe000, 0x10000]);
  assert.equal(write.fileArray[0].data, s3Bootloader.toString('latin1'));
  assert.deepEqual(parsePartitionTable(Buffer.from(write.fileArray[1].data, 'latin1')), EEGO_PARTITIONS);
  assert.equal(write.fileArray[2].data, s3BootApp0.toString('latin1'));
  assert.equal(write.fileArray[3].data, image.toString('latin1'));
  const nvs = EEGO_PARTITIONS[0];
  for (const entry of write.fileArray) {
    assert(entry.address + entry.data.length <= nvs.offset || entry.address >= nvs.offset + nvs.size);
  }
  assert.equal(write.eraseAll, false);
  assert.equal(write.flashMode, 'keep');
  assert.deepEqual(disconnects, [false]);
  assert.deepEqual(steps.filter((step) => step[2] === 'done').map((step) => step[0]), [0, 1, 2, 3]);
});

test('EEGO install rejects bad images before connecting or writing', async () => {
  for (const [options, error] of [
    [eegoInstallOptions(Buffer.from('bad firmware')), /header is truncated/],
    [eegoInstallOptions(firmware(5)), /targets ESP32-C3/],
    [eegoInstallOptions(firmware(9, 0x640000)), /Firmware too large/],
    [{ ...eegoInstallOptions(), bootloaderData: firmware(5) }, /Bootloader targets ESP32-C3/],
    [{ ...eegoInstallOptions(), bootloaderData: Buffer.alloc(24) }, /Invalid bootloader/],
    [{ ...eegoInstallOptions(), otadataData: Buffer.alloc(0x2001) }, /otadata image too large/],
  ]) {
    const { flasher, writes, connections } = mockEegoFlasher();
    await assert.rejects(flasher.repairBootRegion(S3_PARTITION_TABLE, options), error);
    assert.equal(connections(), 0);
    assert.equal(writes.length, 0);
  }
});

test('EEGO install releases USB after write or verification failures without resetting', async () => {
  for (const [options, error] of [
    [{ failWrite: true }, /USB disconnected/],
    [{ corruptReadback: true }, /Partition table did not verify/],
  ]) {
    const { flasher, disconnects } = mockEegoFlasher(options);
    await assert.rejects(flasher.repairBootRegion(S3_PARTITION_TABLE, eegoInstallOptions()), error);
    assert.deepEqual(disconnects, [true]);
  }
});
