// The publisher is an in-memory transport boundary, not a second state owner.
const { randomUUID } = require('node:crypto');

function createStatePublisher({ io, readSnapshot }) {
  let serializedList, listRevision, lastBroadcastRevision;

  const versioned = snapshot => {
    const current = JSON.stringify(snapshot.photosList);
    if (current !== serializedList || !listRevision) {
      serializedList = current;
      listRevision = randomUUID();
    }
    const full = { ...snapshot, photoListRevision: listRevision };
    delete full.photoListUnchanged;
    return full;
  };
  const send = (socket, request) => socket.emit('state-sync', versioned(readSnapshot()),
    ...(Number.isSafeInteger(request) && request > 0 ? [request] : []));
  const connect = socket => {
    const firstSnapshot = serializedList === undefined;
    send(socket);
    if (firstSnapshot) lastBroadcastRevision = listRevision;
  };
  const broadcast = snapshot => {
    if (io.engine?.clientsCount === 0) return;
    const full = versioned(snapshot);
    const { photosList, ...withoutList } = full;
    const packet = Array.isArray(photosList) && listRevision === lastBroadcastRevision
      ? { ...withoutList, photoListUnchanged: true } : full;
    const sentRevision = listRevision;
    // ponytail: a partial send must make the next broadcast full.
    lastBroadcastRevision = undefined;
    io.emit('state-sync', packet);
    lastBroadcastRevision = sentRevision;
  };
  return { connect, send, broadcast };
}

module.exports = { createStatePublisher };
