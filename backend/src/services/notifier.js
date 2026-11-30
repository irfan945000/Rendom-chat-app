// Decouples business services from Socket.IO. The socket layer calls setIo();
// before that (and in unit tests) calls are no-ops or go to a test sink.
let io = null;

const userRoom = (userId) => `user:${userId}`;

module.exports = {
  userRoom,
  setIo(instance) {
    io = instance;
  },
  toUser(userId, event, payload) {
    if (io) io.to(userRoom(userId)).emit(event, payload);
  },
  /** Force-close every socket of a user (e.g. on logout). */
  disconnectUser(userId) {
    if (io) io.in(userRoom(userId)).disconnectSockets(true);
  },
  /** True when the user still has at least one live socket on this node. */
  async hasSockets(userId) {
    if (!io) return false;
    return (await io.in(userRoom(userId)).fetchSockets()).length > 0;
  },
};
