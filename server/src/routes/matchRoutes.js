const express = require('express');
const gameService = require('../services/gameService');
const botService = require('../services/botService');
const { verify } = require('../utils/jwt');
const db = require('../db');
const redis = require('../redis');
const config = require('../config');

const router = express.Router();

// 轮询用的玩家状态表（替代 socketUserMap）
const pollingPlayers = new Map(); // userId -> { userId, nickname, gameId, seat, matchStatus, joinedAt, botPrompted }

// 两名真人等待超过该时长后，允许用 1 个机器人补足第三席，避免永远凑不齐 3 人
const TWO_PLAYER_BOT_WAIT_MS = 15000;
// 无对局的排队记录最长保留时间，防止内存泄漏
const STALE_WAITING_MS = 10 * 60 * 1000;

let matching = false;

/**
 * 仅校验签名（同步、便宜）——用于把 token 解析成 userId。
 * 注意：这里不判断吊销，鉴权交给 verifyActiveUser()。
 */
function getPlayer(token) {
  if (!token) return null;
  try {
    const decoded = verify(token);
    if (decoded.type !== 'user') return null;
    return { userId: decoded.userId, nickname: decoded.nickname, tokenVersion: decoded.tokenVersion };
  } catch { return null; }
}

/**
 * 校验 token 是否仍然有效（未被登出/吊销）。
 * 之前所有 /match/* 接口只验签名不看 token_version：
 * 用户登出（token_version+1）后旧 token 仍能入队、开局，属于越权。
 * 读穿透缓存与 userAuth 一致（TTL 60s，登出时主动 del）。
 */
async function verifyActiveUser(player) {
  if (!player) return false;
  const cached = await redis.getOrSet(
    `auth:u:${player.userId}`,
    60,
    async () => {
      const u = await db.getOne('SELECT id, token_version FROM users WHERE id = ?', [player.userId]);
      if (!u) return null;
      return { tokenVersion: u.token_version };
    }
  );
  if (!cached) return false;
  return cached.tokenVersion === player.tokenVersion;
}

/**
 * 组合：解析 token + 校验吊销状态。失败返回 null。
 * opts.cleanup=true 时顺带把该用户从匹配队列移除（吊销后不应继续占位）。
 */
async function requirePlayer(token, opts = {}) {
  const player = getPlayer(token);
  if (!player) return null;
  if (!(await verifyActiveUser(player))) {
    if (opts.cleanup) pollingPlayers.delete(player.userId);
    return null;
  }
  return player;
}

function getWaitingEntries() {
  const now = Date.now();
  const entries = [];
  for (const entry of pollingPlayers.values()) {
    if (entry.gameId || entry.matchStatus === 'matched') continue;
    // 清理长期挂着不动的排队记录
    if (now - entry.joinedAt > STALE_WAITING_MS) {
      pollingPlayers.delete(entry.userId);
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * 用一组排队玩家创建对局（不足 3 人时用机器人补位）
 */
async function startMatchedGame(entries, useBots) {
  const puzzle = await gameService.pickRandomPuzzle();
  if (!puzzle) return null;

  const players = entries.map((e) => ({
    userId: e.userId,
    nickname: e.nickname,
    socketId: null,
  }));
  if (useBots) {
    for (let seat = players.length; seat < config.game.playersPerGame; seat++) {
      const bot = botService.makeBotPlayer(seat);
      players.push({ userId: bot.userId, nickname: bot.nickname, isBot: true, socketId: null, socket: null });
    }
  }
  if (players.length !== config.game.playersPerGame) return null;

  const gameId = await gameService.createGame(puzzle, players);
  if (!gameId) return null;

  entries.forEach((entry, idx) => {
    entry.gameId = gameId;
    entry.seat = idx;
    entry.matchStatus = 'matched';
  });
  gameService.startGame(gameId, null);
  return gameId;
}

/**
 * 轮询版匹配队列：3 个真人优先；2 个真人等待超过 15 秒则补 1 个机器人开局。
 * 之前只实现「接受机器人」分支，两名真人会一直互相等待，属于功能性缺失。
 */
async function tryMatch() {
  if (matching) return;
  matching = true;
  try {
    for (;;) {
      const waiting = getWaitingEntries().filter((e) => pollingPlayers.get(e.userId) === e);
      if (waiting.length >= 3) {
        const group = waiting.slice(0, 3);
        const gameId = await startMatchedGame(group, false);
        if (!gameId) return; // 题目/对局创建失败，保持排队，下一轮重试
        continue;
      }
      if (waiting.length === 2) {
        const bothWaited = waiting.every((e) => Date.now() - e.joinedAt >= TWO_PLAYER_BOT_WAIT_MS);
        if (bothWaited) {
          const gameId = await startMatchedGame(waiting, true);
          if (!gameId) return;
          continue;
        }
      }
      return;
    }
  } catch (err) {
    console.error('[matchRoutes] 匹配失败:', err.message);
  } finally {
    matching = false;
  }
}

// 每秒驱动一次匹配（unref 避免影响进程退出）
const matchTicker = setInterval(() => { tryMatch(); }, 1000);
if (typeof matchTicker.unref === 'function') matchTicker.unref();

// GET /api/match/resume - 查询是否有可重回的进行中对局（意外退出后回首页用）
router.get('/match/resume', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const player = await requirePlayer(token, { cleanup: true });
  if (!player) return res.status(401).json({ error: '请先输入昵称' });

  const entry = pollingPlayers.get(player.userId);
  if (!entry || !entry.gameId) {
    return res.json({ hasActiveGame: false });
  }

  const game = gameService.getGame(entry.gameId);
  if (game && game.status === 'playing') {
    return res.json({ hasActiveGame: true, gameId: entry.gameId, yourSeat: entry.seat });
  }

  // 游戏已结束，清理旧记录，避免残留
  pollingPlayers.delete(player.userId);
  return res.json({ hasActiveGame: false });
});

// POST /api/match/join - 加入匹配队列
router.post('/match/join', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const player = await requirePlayer(token, { cleanup: true });
  if (!player) return res.status(401).json({ error: '请先输入昵称' });

  if (pollingPlayers.has(player.userId)) {
    const existing = pollingPlayers.get(player.userId);
    if (existing.gameId) {
      // 检查游戏是否真的还在进行中，防止结束后的死循环
      const game = gameService.getGame(existing.gameId);
      if (game && game.status === 'playing') {
        return res.json({ status: 'matched', gameId: existing.gameId, yourSeat: existing.seat });
      }
      // 游戏已结束，清除旧记录，重新匹配
      pollingPlayers.delete(player.userId);
    } else {
      return res.json({ status: existing.matchStatus || 'waiting' });
    }
  }

  pollingPlayers.set(player.userId, {
    ...player,
    matchStatus: 'waiting',
    joinedAt: Date.now(),
    botPrompted: false,
  });

  // 立即尝试撮合（3 真人，或已等待足够久的 2 真人 + 1 机器人）
  tryMatch().catch((err) => console.error('[matchRoutes] tryMatch 失败:', err.message));

  res.json({ status: 'waiting', message: '已加入匹配队列' });
});

// GET /api/match/status - 轮询匹配状态
router.get('/match/status', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const player = await requirePlayer(token, { cleanup: true });
  if (!player) return res.status(401).json({ error: '请先输入昵称' });

  const entry = pollingPlayers.get(player.userId);
  if (!entry) return res.json({ status: 'idle' });

  // 已匹配成功
  if (entry.gameId) {
    // 游戏可能已结束（activeGames 已清理），此时应清除旧记录返回 idle，避免死循环
    const game = gameService.getGame(entry.gameId);
    if (game && game.status === 'playing') {
      return res.json({ status: 'matched', gameId: entry.gameId, yourSeat: entry.seat });
    }
    pollingPlayers.delete(player.userId);
    return res.json({ status: 'idle' });
  }

  // 等待中：每次轮询都顺带触发一次撮合，减少排队玩家感知延迟
  try {
    await tryMatch();
  } catch (err) {
    console.error('[matchRoutes] tryMatch 失败:', err.message);
  }

  if (entry.gameId) {
    return res.json({ status: 'matched', gameId: entry.gameId, yourSeat: entry.seat });
  }

  const waitedSec = Math.floor((Date.now() - entry.joinedAt) / 1000);

  // 30 秒到了，提示补位
  if (waitedSec >= config.game.matchTimeoutSec && !entry.botPrompted) {
    entry.botPrompted = true;
    return res.json({ status: 'prompted', waitedSec, message: '30 秒未匹配到足够真人，是否接受 AI 机器人补位？' });
  }

  res.json({
    status: entry.botPrompted ? 'prompted' : 'waiting',
    waitedSec,
  });
});

// POST /api/match/accept-bots - 接受 AI 补位
router.post('/match/accept-bots', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const player = await requirePlayer(token, { cleanup: true });
  if (!player) return res.status(401).json({ error: '请先输入昵称' });

  const entry = pollingPlayers.get(player.userId);
  if (!entry) return res.status(400).json({ error: '请先加入匹配队列' });

  // 已匹配过则直接返回，避免重复创建对局
  if (entry.gameId) {
    const existing = gameService.getGame(entry.gameId);
    if (existing && existing.status === 'playing') {
      return res.json({ status: 'matched', gameId: entry.gameId, yourSeat: entry.seat });
    }
    pollingPlayers.delete(player.userId);
    return res.status(400).json({ error: '对局已结束，请重新匹配' });
  }

  if (!entry.botPrompted && (Date.now() - entry.joinedAt) < config.game.matchTimeoutSec * 1000) {
    return res.status(400).json({ error: '尚未到补位时机' });
  }

  try {
    // 立即用机器人补足剩余座位
    const gameId = await startMatchedGame([entry], true);
    if (!gameId) return res.status(500).json({ error: '创建对局失败（可能暂无可用题目）' });

    const state = gameService.getGame(gameId);
    res.json({
      status: 'matched',
      gameId,
      yourSeat: entry.seat,
      puzzle: state ? { title: state.puzzle.title, difficulty: state.puzzle.difficulty } : null,
      players: state
        ? state.players.map((p) => ({ nickname: p.nickname, isBot: p.isBot }))
        : [],
    });
  } catch (err) {
    console.error('[matchRoutes] accept-bots 失败:', err.message);
    return res.status(500).json({ error: '创建对局失败，请稍后再试' });
  }
});

// POST /api/match/decline-bots - 拒绝补位，继续等
router.post('/match/decline-bots', async (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const player = await requirePlayer(token, { cleanup: true });
  if (!player) return res.status(401).json({ error: '请先输入昵称' });

  const entry = pollingPlayers.get(player.userId);
  if (entry) {
    entry.joinedAt = Date.now();
    entry.botPrompted = false;
  }
  res.json({ status: 'waiting' });
});

// GET /api/match/queue-size - 当前匹配队列人数（公开，无需登录）
router.get('/match/queue-size', (req, res) => {
  // 只统计状态为 waiting/prompted 的玩家
  let count = 0;
  for (const [_, entry] of pollingPlayers) {
    if (!entry.gameId && entry.matchStatus !== 'matched') count++;
  }
  res.json({ queueSize: count });
});

// POST /api/match/cancel - 取消匹配
router.post('/match/cancel', (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  // 取消不需要校验吊销：即便 token 已失效也应当允许把残留队列记录清掉
  const player = getPlayer(token);
  if (player) pollingPlayers.delete(player.userId);
  res.json({ ok: true });
});

module.exports = router;
