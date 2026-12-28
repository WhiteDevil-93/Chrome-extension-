'use strict';

// Native-host test calls share one pending map. Entries are arrays so duplicate
// request IDs retain one waiter per response instead of overwriting each other.
function acceptPending(pending, response) {
  const entries = pending.get(response.requestId);
  const entry = entries && entries.shift();
  if (!entry) return false;
  clearTimeout(entry.timer);
  if (entries.length === 0) pending.delete(response.requestId);
  entry.resolve(response);
  return true;
}

function callWithPending(child, pending, frame, message, timeout = 15000) {
  const requestId = message.requestId ?? String(Math.random());
  let entry;
  const done = new Promise((resolve, reject) => {
    entry = { resolve, timer: null };
    const entries = pending.get(requestId) || [];
    entries.push(entry);
    pending.set(requestId, entries);
    entry.timer = setTimeout(() => {
      const current = pending.get(requestId) || [];
      const index = current.indexOf(entry);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) pending.delete(requestId);
      reject(new Error('no answer'));
    }, timeout);
  });
  child.stdin.write(frame({ ...message, requestId }));
  return done;
}

function clearPending(pending) {
  for (const entries of pending.values()) {
    for (const entry of entries) clearTimeout(entry.timer);
  }
  pending.clear();
}

module.exports = { acceptPending, callWithPending, clearPending };
