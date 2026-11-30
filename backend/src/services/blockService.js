const { query } = require('../db/pool');
const chatService = require('./chatService');

/** All user ids that must never be matched with `userId` (blocked by them OR blocking them). */
async function getBlockedIds(userId) {
  const { rows } = await query(
    `SELECT blocked_id AS id FROM blocks WHERE blocker_id = $1
     UNION SELECT blocker_id AS id FROM blocks WHERE blocked_id = $1`,
    [userId]
  );
  return rows.map((r) => r.id);
}

/** Block the partner of a chat the caller took part in. Users are addressed by chat, never by id. */
async function blockPartner(userId, chatId) {
  const chat = await chatService.getChatForParticipant(chatId, userId);
  const partnerId = chatService.partnerOf(chat, userId);
  await query('INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, partnerId]);
  if (chat.status === 'active') await chatService.endChat(userId, chatId, 'blocked');
  return { blocked: true };
}

async function unblockPartner(userId, chatId) {
  const chat = await chatService.getChatForParticipant(chatId, userId);
  const partnerId = chatService.partnerOf(chat, userId);
  await query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [userId, partnerId]);
  return { blocked: false };
}

module.exports = { getBlockedIds, blockPartner, unblockPartner };
