// The publisher is an in-memory transport boundary, not a second state owner.
const { randomUUID } = require('node:crypto');

const COMPACT_ROOM = 'lumina:compact-photo-list';

function createStatePublisher({ io, readSnapshot }) {
  const compact = new Set(), legacy = new Set();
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
  const send = (socket, request) => {
    const snapshot = readSnapshot();
    const payload = compact.size ? versioned(snapshot) : snapshot;
    return socket.emit('state-sync', payload,
      ...(Number.isSafeInteger(request) && request > 0 ? [request] : []));
  };
  const connect = socket => {
    if (socket.handshake?.auth?.compactPhotoList === 1) {
      const first = compact.size === 0;
      const remove = () => {
        compact.delete(socket.id);
        if (!compact.size) {
          serializedList = undefined;
          listRevision = undefined;
          lastBroadcastRevision = undefined;
        }
      };
      compact.add(socket.id);
      socket.on('disconnect', remove);
      try {
        socket.join(COMPACT_ROOM);
        send(socket);
        if (first) lastBroadcastRevision = listRevision;
      } catch (error) {
        remove();
        try { socket.leave(COMPACT_ROOM); } catch { /* Preserve the original failure. */ }
        throw error;
      }
    } else {
      legacy.add(socket.id);
      socket.on('disconnect', () => { legacy.delete(socket.id); });
      try { send(socket); } catch (error) { legacy.delete(socket.id); throw error; }
    }
  };
  const broadcast = snapshot => {
    if (!compact.size) return io.emit('state-sync', snapshot);
    const full = versioned(snapshot);
    const { photosList, ...withoutList } = full;
    const packet = Array.isArray(photosList) && listRevision === lastBroadcastRevision
      ? { ...withoutList, photoListUnchanged: true } : full;
    const sentRevision = listRevision;
    // ponytail: a partial send must make the next broadcast full.
    lastBroadcastRevision = undefined;
    let failed = false, firstError;
    try { if (legacy.size) io.except(COMPACT_ROOM).emit('state-sync', full); }
    catch (error) { failed = true; firstError = error; }
    try { io.to(COMPACT_ROOM).emit('state-sync', packet); }
    catch (error) { if (!failed) { failed = true; firstError = error; } }
    if (failed) throw firstError;
    lastBroadcastRevision = sentRevision;
  };
  return { connect, send, broadcast };
}

module.exports = { createStatePublisher };
