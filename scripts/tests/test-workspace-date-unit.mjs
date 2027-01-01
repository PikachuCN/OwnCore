import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localDateTime, shiftDay, toUtc } from '../../web/workspace/src/shell/ui/localDateTime.ts';

function inZone(zone, verify) {
  const original = process.env.TZ;
  try {
    process.env.TZ = zone;
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, zone);
    verify();
  } finally {
    if (original) process.env.TZ = original;
    else delete process.env.TZ;
  }
}

test('Calendar movement clamps month ends and preserves a local day across DST transitions', () => {
  inZone('America/New_York', () => {
    assert.equal(shiftDay('2024-01-31', 0, 1), '2024-02-29');
    assert.equal(shiftDay('2024-02-29', 0, 12), '2025-02-28');
    assert.equal(shiftDay('2024-03-09', 1), '2024-03-10');
    assert.equal(shiftDay('2024-11-04', -1), '2024-11-03');
    assert.equal(shiftDay('9999-12-31', 1), '9999-12-31');
    assert.equal(shiftDay('0001-01-01', -1), '0001-01-01');
  });
});

test('A UTC instant can cross a day or year boundary without rewriting existing precision', () => {
  const instant = '2030-01-01T00:00:43.1234567+00:00';
  for (const [zone, local] of [['Asia/Shanghai', '2030-01-01T08:00'], ['America/New_York', '2029-12-31T19:00']]) {
    inZone(zone, () => {
      assert.equal(localDateTime(instant), local);
      assert.equal(toUtc(local, instant), instant);
      assert.equal(toUtc(local, null), '2030-01-01T00:00:00.000Z');
      assert.equal(toUtc('', instant), null);
      assert.equal(localDateTime(null), '');
    });
  }
});

test('Reject invalid wall times and preserve the second occurrence of a repeated time', () => {
  inZone('America/New_York', () => {
    for (const value of ['2024-03-10T02:30', '2025-02-29T10:00', '2024-01-01T24:00', '2024-01-01', '12:00'])
      assert.equal(toUtc(value, null), undefined);
    const wall = '2024-11-03T01:30';
    const later = '2024-11-03T06:30:00Z';
    assert.equal(toUtc(wall, null), '2024-11-03T05:30:00.000Z');
    assert.equal(toUtc(wall, later), later);
  });
});

test('Space time zone overrides device time and detects ambiguous wall time without moving existing instants', () => {
  inZone('Asia/Shanghai', () => {
    const zone = 'America/New_York';
    for (const invalid of ['2024-03-10T02:30', '2024-11-03T01:30', '2025-02-29T10:00', '2024-01-01T24:00'])
      assert.equal(toUtc(invalid, null, zone), undefined);
    for (const instant of ['2024-11-03T05:30:28.032Z', '2024-11-03T06:30:13.3456789+00:00']) {
      assert.equal(localDateTime(instant, zone), '2024-11-03T01:30');
      assert.equal(toUtc('2024-11-03T01:30', instant, zone), instant);
    }
    assert.equal(toUtc('2024-03-10T03:30', null, zone), '2024-03-10T07:30:00.000Z');
    assert.equal(toUtc('2024-04-07T01:45', null, 'Australia/Lord_Howe'), undefined);
    assert.equal(toUtc('2024-10-06T02:15', null, 'Australia/Lord_Howe'), undefined);
    assert.equal(toUtc('2011-12-30T12:30', null, 'Pacific/Apia'), undefined);
    assert.equal(toUtc('2024-01-01T05:45', null, 'Asia/Kathmandu'), '2024-01-01T00:00:00.000Z');
    assert.equal(toUtc('2024-01-01T00:00', null, 'Asia/Shanghai'), '2023-12-31T16:00:00.000Z');
    assert.equal(localDateTime('2024-01-01T00:00Z', 'UTC'), '2024-01-01T00:00');
    assert.equal(toUtc('0001-01-01T00:00', null, 'UTC'), '0001-01-01T00:00:00.000Z');
    assert.equal(toUtc('0001-01-01T00:00', null, 'Asia/Shanghai'), undefined);
    assert.equal(toUtc('9999-12-31T23:59', null, zone), undefined);
    assert.equal(toUtc('', '2024-12-31T00:00:00Z', zone), null);
  });
});
