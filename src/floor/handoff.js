import { conflict, integer } from '../wire/values.js';

const MAX_WINDOW = 12 * 60 * 60 * 1_000;

export function readWindow(input, now) {
  const from = integer(input.from, 'from');
  const to = integer(input.to, 'to');
  if (from >= to || to - from > MAX_WINDOW) {
    conflict('invalid_window', 'Choose a positive handoff window of at most twelve hours');
  }
  if (to > now) {
    conflict('window_open', 'The report end cannot be in the future');
  }
  return { from, to, zone: input.zone };
}

function emptyTotals() {
  return {
    requested: 0, started: 0, stopped: 0, cancelledBeforeDelivery: 0,
    startInterrupted: 0, unconfirmed: 0,
    certifiedRunMs: 0, completedGuests: 0, holdsOpened: 0, holdsCleared: 0,
    groupsAssigned: 0, groupsOpened: 0, groupsAbandoned: 0,
    finalReasons: {},
  };
}

function classifyEnd(summary, event) {
  switch (event.data.outcome) {
    case 'stopped':
      summary.stopped += 1;
      summary.certifiedRunMs += event.data.certifiedRunMs;
      summary.completedGuests += event.data.guests;
      break;
    case 'cancelled_before_delivery':
      summary.cancelledBeforeDelivery += 1;
      break;
    case 'start_interrupted':
      summary.startInterrupted += 1;
      break;
    case 'unconfirmed':
      summary.unconfirmed += 1;
      break;
  }
  const { reason } = event.data;
  if (Object.hasOwn(summary.finalReasons, reason)) {
    summary.finalReasons[reason] += 1;
  } else if (Object.keys(summary.finalReasons).length < 20) {
    Object.defineProperty(summary.finalReasons, reason, { enumerable: true, writable: true, value: 1 });
  } else {
    summary.otherFinalReasons = (summary.otherFinalReasons ?? 0) + 1;
  }
}

function reduce(tx, window, kind, targets, aggregate, apply) {
  let after = 0;
  while (true) {
    const events = tx.shiftEvents(window.from, window.to, window.zone, kind, after);
    if (!events.length) {
      return;
    }
    for (const event of events) {
      const target = event.zone === null ? aggregate : targets.get(event.zone);
      if (target) {
        apply(target, event);
      }
      if (target !== aggregate) {
        apply(aggregate, event);
      }
      after = event.id;
    }
  }
}

function increment(field) {
  return summary => {
    summary[field] += 1;
  };
}

export function handoffReport(tx, layout, window, now, current) {
  const targets = new Map();
  for (const zone of layout.zones.values()) {
    if (window.zone === undefined || window.zone === zone.id) {
      targets.set(zone.id, emptyTotals());
    }
  }
  const totals = emptyTotals();
  reduce(tx, window, 'session_requested', targets, totals, increment('requested'));
  reduce(tx, window, 'session_running', targets, totals, increment('started'));
  reduce(tx, window, 'session_ended', targets, totals, classifyEnd);
  reduce(tx, window, 'safety_hold_opened', targets, totals, increment('holdsOpened'));
  reduce(tx, window, 'safety_hold_cleared', targets, totals, increment('holdsCleared'));
  reduce(tx, window, 'group_requested', targets, totals, increment('groupsAssigned'));
  reduce(tx, window, 'group_opened', targets, totals, increment('groupsOpened'));
  reduce(tx, window, 'group_abandoned', targets, totals, increment('groupsAbandoned'));
  return {
    window,
    generatedAt: now,
    eventThrough: tx.eventWatermark(),
    totals,
    zones: [...targets].map(([zone, summary]) => ({ zone, summary, current: current(zone) })),
  };
}
