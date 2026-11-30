const presenceService = require('./presenceService');
const chatService = require('./chatService');
const notifier = require('./notifier');
const logger = require('../logger');

/**
 * A socket connected (or reconnected). Marks the user online and, if they still have an
 * active chat, resumes it: no new session is created.
 */
async function onConnect(userId) {
  const status = await presenceService.touch(userId);
  if (status !== 'in_chat') return { status };

  const chatId = await chatService.getActiveChatId(userId);
  if (!chatId) return { status };
  const chat = await chatService.getChatForParticipant(chatId, userId);
  notifier.toUser(chat.user_a === userId ? chat.user_b : chat.user_a, 'partner:reconnected', { chatId });
  return { status, chatId };
}

/**
 * A socket closed. Only acts once the user's LAST socket is gone (multiple tabs are fine).
 * Queued users leave the queue immediately; users in a chat get a grace period to reconnect
 * (presence key keeps living for DISCONNECT_GRACE_SECONDS, then the reaper ends the chat).
 */
async function onDisconnect(userId) {
  if (await notifier.hasSockets(userId)) return { status: 'still_connected' };
  const result = await presenceService.markDisconnected(userId);
  if (result === 'in_chat') {
    const chatId = await chatService.getActiveChatId(userId);
    if (chatId) {
      const chat = await chatService.getChatForParticipant(chatId, userId);
      notifier.toUser(chatService.partnerOf(chat, userId), 'partner:disconnected', { chatId });
    }
  }
  logger.debug({ userId, result }, 'user disconnected');
  return { status: result };
}

module.exports = { onConnect, onDisconnect };
