import { afterEach, describe, expect, test } from 'vitest';
import { OutlookConfigError, openDeviceCode, sealDeviceCode } from '@/lib/outlook-device';

/**
 * The device-code session seal: AES-256-GCM round-trip, tamper and
 * wrong-key failures, expiry, and the config errors when the key is
 * missing or the wrong length. The sealed value must never contain
 * the device code in the clear -- the whole point of the seal is that
 * the cookie carries no usable credential.
 */

const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');

afterEach(() => {
  delete process.env['OUTLOOK_DEVICE_KEY'];
});

describe('sealDeviceCode / openDeviceCode', () => {
  test('round-trips a device code', () => {
    process.env['OUTLOOK_DEVICE_KEY'] = KEY;
    const sealed = sealDeviceCode('the-device-code', 900);
    expect(openDeviceCode(sealed)).toEqual({ dc: 'the-device-code', exp: expect.any(Number) });
  });

  test('the sealed value never contains the device code in the clear', () => {
    process.env['OUTLOOK_DEVICE_KEY'] = KEY;
    const sealed = sealDeviceCode('the-device-code', 900);
    expect(sealed).not.toContain('the-device-code');
    expect(sealed.startsWith('odc1.')).toBe(true);
  });

  test('a tampered seal fails to open', () => {
    process.env['OUTLOOK_DEVICE_KEY'] = KEY;
    const sealed = sealDeviceCode('the-device-code', 900);
    const tampered = `${sealed.slice(0, -2)}xx`;
    expect(() => openDeviceCode(tampered)).toThrow(/failed to open/);
  });

  test('a seal from another key fails to open', () => {
    process.env['OUTLOOK_DEVICE_KEY'] = KEY;
    const sealed = sealDeviceCode('the-device-code', 900);
    process.env['OUTLOOK_DEVICE_KEY'] = OTHER_KEY;
    expect(() => openDeviceCode(sealed)).toThrow(/failed to open/);
  });

  test('an expired code fails to open', () => {
    process.env['OUTLOOK_DEVICE_KEY'] = KEY;
    const sealed = sealDeviceCode('the-device-code', -10);
    expect(() => openDeviceCode(sealed)).toThrow(/expired/);
  });

  test('a missing key fails loudly naming the variable', () => {
    expect(() => sealDeviceCode('the-device-code', 900)).toThrow(OutlookConfigError);
    expect(() => sealDeviceCode('the-device-code', 900)).toThrow(/OUTLOOK_DEVICE_KEY/);
  });

  test('a short key fails loudly', () => {
    process.env['OUTLOOK_DEVICE_KEY'] = Buffer.alloc(16).toString('base64');
    expect(() => sealDeviceCode('the-device-code', 900)).toThrow(/exactly 32 bytes/);
  });
});
