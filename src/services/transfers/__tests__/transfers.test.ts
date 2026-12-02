/**
 * Vehicle Transfers unit tests — pure logic (no database).
 * Run: npx tsx --test src/services/transfers/__tests__/transfers.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareLine, sortLine, priorityForMove, normalizeVehicleRef, transferStats } from '../logic';

const at = (min: number) => new Date(Date.UTC(2026, 11, 2, 15, 0) + min * 60000);
const item = (id: string, over: Record<string, unknown> = {}) => ({ id, status: 'waiting', urgent: false, priority: at(Number(id)).getTime(), requestedAt: at(Number(id)), ...over });

test('line: in progress first (longest running on top), then urgent, then oldest', () => {
  const line = sortLine([
    item('5'),
    item('1'),
    item('3', { urgent: true }),
    item('2', { status: 'in_progress', startedAt: at(20) }),
    item('4', { status: 'in_progress', startedAt: at(10) }),
  ]);
  assert.deepEqual(line.map((x) => x.id), ['4', '2', '3', '1', '5']);
});

test('line: manager priority beats request time', () => {
  const line = sortLine([item('1'), item('2'), item('3', { priority: at(0).getTime() - 1 })]);
  assert.deepEqual(line.map((x) => x.id), ['3', '1', '2']);
  assert.ok(compareLine(item('1'), item('2')) < 0);
});

test('move: up/down/top/bottom land in the right place and no-ops return null', () => {
  const line = [item('1'), item('2'), item('3'), item('4')];
  const apply = (id: string, dir: 'up' | 'down' | 'top' | 'bottom') => {
    const p = priorityForMove(line, id, dir);
    assert.notEqual(p, null);
    return sortLine(line.map((x) => (x.id === id ? { ...x, priority: p! } : x))).map((x) => x.id);
  };
  assert.deepEqual(apply('3', 'up'), ['1', '3', '2', '4']);
  assert.deepEqual(apply('2', 'up'), ['2', '1', '3', '4']);
  assert.deepEqual(apply('2', 'down'), ['1', '3', '2', '4']);
  assert.deepEqual(apply('3', 'down'), ['1', '2', '4', '3']);
  assert.deepEqual(apply('4', 'top'), ['4', '1', '2', '3']);
  assert.deepEqual(apply('1', 'bottom'), ['2', '3', '4', '1']);
  assert.equal(priorityForMove(line, '1', 'up'), null);
  assert.equal(priorityForMove(line, '4', 'down'), null);
  assert.equal(priorityForMove(line, 'nope', 'up'), null);
});

test('move: only reorders within the same urgency group', () => {
  const line = [item('1', { urgent: true }), item('2'), item('3')];
  assert.equal(priorityForMove(line, '2', 'up'), null); // already first among non-urgent
  assert.equal(priorityForMove(line, '2', 'top'), null);
});

test('vehicle ref: cleans input and guesses VIN vs stock', () => {
  assert.deepEqual(normalizeVehicleRef(' 123 456 '), { ref: '123456', refType: 'vin' });
  assert.deepEqual(normalizeVehicleRef('l1234'), { ref: 'L1234', refType: 'stock' });
  assert.deepEqual(normalizeVehicleRef('M45678'), { ref: 'M45678', refType: 'stock' });
  assert.deepEqual(normalizeVehicleRef('1HGCM82633A004352'), { ref: '1HGCM82633A004352', refType: 'vin' });
  assert.deepEqual(normalizeVehicleRef('l1234', 'vin'), { ref: 'L1234', refType: 'vin' });
});

test('stats: wait, transfer time and per-tech coaching numbers', () => {
  const a = { id: 'a', name: 'Ana' };
  const b = { id: 'b', name: 'Ben' };
  const s = transferStats(
    [
      { status: 'done', locationKey: 'orem', requestedAt: at(0), startedAt: at(4), completedAt: at(14), tech: a },
      { status: 'done', locationKey: 'orem', requestedAt: at(0), startedAt: at(6), completedAt: at(26), tech: a },
      { status: 'done', locationKey: 'lehi', requestedAt: at(0), startedAt: at(2), completedAt: at(8), tech: b },
      { status: 'in_progress', locationKey: 'lehi', requestedAt: at(0), startedAt: at(8), tech: b },
      { status: 'waiting', locationKey: 'lehi', requestedAt: at(0) },
      { status: 'cancelled', locationKey: 'orem', requestedAt: at(0) },
    ],
    15,
  );
  assert.equal(s.completed, 3);
  assert.equal(s.cancelled, 1);
  assert.equal(s.avgWaitMin, 5); // (4+6+2+8)/4
  assert.equal(s.avgTransferMin, 12); // (10+20+6)/3
  const ana = s.techs.find((t) => t.techId === 'a')!;
  assert.equal(ana.count, 2);
  assert.equal(ana.avgTransferMin, 15);
  assert.equal(ana.fastestMin, 10);
  assert.equal(ana.slowestMin, 20);
  assert.equal(ana.overTarget, 1);
  assert.deepEqual(s.locations.find((l) => l.key === 'lehi'), { key: 'lehi', started: 2, avgWaitMin: 5 });
});
