const { randomUUID } = require('crypto');
const { query } = require('../db/pool');
const { E } = require('../utils/AppError');
const chatService = require('./chatService');

/**
 * Report the partner of a chat the caller actually took part in (active or ended).
 * Reports are write-only through the user-facing API, so the reported user can never
 * learn who reported them.
 */
async function reportPartner(userId, chatId, { reason, details }) {
  const chat = await chatService.getChatForParticipant(chatId, userId);
  const reportedId = chatService.partnerOf(chat, userId);
  try {
    await query(
      'INSERT INTO reports (id, reporter_id, reported_id, chat_id, reason, details) VALUES ($1, $2, $3, $4, $5, $6)',
      [randomUUID(), userId, reportedId, chatId, reason, details || null]
    );
  } catch (err) {
    if (err.code === '23505') throw E.conflict('ALREADY_REPORTED', 'You already reported this chat');
    throw err;
  }
  return { reported: true };
}

module.exports = { reportPartner };
