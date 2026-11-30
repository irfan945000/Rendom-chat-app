// Controllers only translate HTTP <-> service calls. No business rules live here.
const { ok } = require('../utils/response');
const authService = require('../services/authService');
const matchmakingService = require('../services/matchmakingService');
const chatService = require('../services/chatService');
const blockService = require('../services/blockService');
const reportService = require('../services/reportService');

const auth = {
  register: async (req, res) => res.status(201).json(ok(await authService.register(req.valid.body))),
  login: async (req, res) => res.json(ok(await authService.login(req.valid.body))),
  logout: async (req, res) => res.json(ok(await authService.logout(req.user))),
  me: async (req, res) => {
    const user = await authService.getProfile(req.user.id);
    res.json(ok({ ...user, ...(await matchmakingService.status(req.user.id)) }));
  },
};

const queue = {
  join: async (req, res) => {
    const result = await matchmakingService.join(req.user.id);
    res.status(result.status === 'matched' ? 201 : 202).json(ok(result));
  },
  leave: async (req, res) => res.json(ok(await matchmakingService.leave(req.user.id))),
  status: async (req, res) => res.json(ok(await matchmakingService.status(req.user.id))),
};

const chats = {
  current: async (req, res) => res.json(ok(await chatService.getCurrentChat(req.user.id))),
  messages: async (req, res) =>
    res.json(ok(await chatService.listMessages(req.user.id, req.valid.params.chatId, req.valid.query))),
  send: async (req, res) =>
    res.status(201).json(ok(await chatService.sendMessage(req.user.id, req.valid.params.chatId, req.valid.body.content))),
  end: async (req, res) => res.json(ok(await chatService.endChat(req.user.id, req.valid.params.chatId, 'ended'))),
  skip: async (req, res) =>
    res.json(ok(await matchmakingService.skip(req.user.id, req.valid.params.chatId, req.valid.body?.requeue))),
  block: async (req, res) => res.json(ok(await blockService.blockPartner(req.user.id, req.valid.params.chatId))),
  unblock: async (req, res) => res.json(ok(await blockService.unblockPartner(req.user.id, req.valid.params.chatId))),
  report: async (req, res) =>
    res.status(201).json(ok(await reportService.reportPartner(req.user.id, req.valid.params.chatId, req.valid.body))),
};

module.exports = { auth, queue, chats };
