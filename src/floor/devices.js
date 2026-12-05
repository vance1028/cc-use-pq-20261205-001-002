import { absent, conflict } from '../wire/values.js';

function physicalStream(tx, id) {
  return tx.get('device', id) ?? {
    generation: 0,
    boot: null,
    seq: 0,
    observedAt: null,
    sample: null,
  };
}

export function pairDevice(tx, device, pair, now, actor) {
  const stream = physicalStream(tx, device.id);
  if (stream.generation !== pair.expectedGeneration) {
    conflict('generation_changed', 'The device binding changed', { generation: stream.generation });
  }
  if (tx.get('boot', `${device.id}/${pair.boot}`)) {
    conflict('boot_reused', 'This boot identifier has already been bound to the device');
  }
  const next = {
    generation: stream.generation + 1,
    boot: pair.boot,
    seq: 0,
    observedAt: null,
    sample: null,
  };
  tx.put('device', device.id, next);
  tx.put('boot', `${device.id}/${pair.boot}`, { generation: next.generation });
  tx.record('device_paired', now, {
    zone: device.zone, device: device.id, actor,
    previousGeneration: stream.generation, generation: next.generation, boot: next.boot,
  });
  return next;
}

export function requireBinding(tx, device, value) {
  const stream = physicalStream(tx, device.id);
  if (!stream.generation || stream.generation !== value.generation || stream.boot !== value.boot) {
    conflict('wrong_binding', 'Frame or poll belongs to a different device binding', {
      generation: stream.generation,
    });
  }
  return stream;
}

export function acceptFrame(tx, device, frame, now, layout) {
  const stream = requireBinding(tx, device, frame);
  const expected = stream.seq + 1;
  if (frame.seq !== expected) {
    conflict('sequence_expected', 'Submit the next frame before advancing the stream', { expected });
  }
  if (frame.observedAt > now + layout.futureSkewMs) {
    conflict('clock_ahead', 'Observation exceeds the allowed clock skew');
  }
  if (stream.observedAt !== null && frame.observedAt < stream.observedAt) {
    conflict('clock_reversed', 'Observation time moved backwards within one boot');
  }
  const usable = frame.observedAt >= now - layout.historyMs;
  stream.seq = frame.seq;
  stream.observedAt = frame.observedAt;
  if (frame.kind === 'sample' && usable) {
    stream.sample = {
      ...frame.data,
      seq: frame.seq,
      at: Math.min(frame.observedAt, now),
      observedAt: frame.observedAt,
      receivedAt: now,
      generation: frame.generation,
    };
  }
  tx.put('device', device.id, stream);
  tx.record(usable ? `frame_${frame.kind}` : 'frame_historical', now, {
    zone: device.zone,
    device: device.id,
    generation: frame.generation,
    boot: frame.boot,
    seq: frame.seq,
    observedAt: frame.observedAt,
    kind: frame.kind,
    data: frame.data,
  });
  return { usable, stream };
}

export function zoneSignals(tx, zone, now) {
  return Object.fromEntries(zone.devices.map(device => {
    const stream = physicalStream(tx, device.id);
    const sample = stream.sample;
    return [device.role, {
      id: device.id,
      generation: stream.generation,
      sample,
      status: !stream.generation ? 'unpaired' : !sample ? 'awaiting_sample' :
        now - sample.at >= zone.freshMs ? 'stale' : 'fresh',
    }];
  }));
}

export function deviceView(tx, layout, id, now) {
  const device = layout.devices.get(id);
  if (!device) {
    absent('device', id);
  }
  const zone = layout.zones.get(device.zone);
  const stream = physicalStream(tx, id);
  const signal = zoneSignals(tx, zone, now)[device.role];
  return {
    id, role: device.role, zone: device.zone,
    generation: stream.generation, boot: stream.boot,
    nextSequence: stream.seq + 1,
    lastObservedAt: stream.observedAt,
    status: signal.status,
    sample: stream.sample,
  };
}
