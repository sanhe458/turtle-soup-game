const { v4: uuidv4 } = require('uuid');
const config = require('../config');
const db = require('../db');
const llmService = require('./llmService');
const botService = require('./botService');

// 内存中的活跃对局
// gameId -> GameState
const activeGames = new Map();

// 单条提问的最大长度：与 REST / Socket 层校验保持一致（200 字），
// 同时兜住 LLM 生成 bot 问题时可能出现的超长文本。
const MAX_QUESTION_LEN = 200;

/**
 * 创建对局（持久化 + 内存状态）
 * @param {object} puzzle - 题目
 * @param {Array} players - [{ socketId, userId, nickname, isBot }]
 * @returns {Promise<string|null>} gameId
 */
async function createGame(puzzle, players) {
  if (activeGames.size >= 200) return null;
  const gameId = uuidv4();
  const now = Date.now();

  // 写入 games / game_players / 更新 play_count，置于同一事务
  await db.withTransaction(async (conn) => {
    await conn.execute(`
      INSERT INTO games (id, puzzle_id, status, current_round, max_rounds, progress)
      VALUES (?, ?, 'playing', 1, ?, 0)
    `, [gameId, puzzle.id, config.game.maxRounds]);

    for (let idx = 0; idx < players.length; idx++) {
      const p = players[idx];
      await conn.execute(`
        INSERT INTO game_players (game_id, user_id, nickname, is_bot, seat, questions_asked, score, stars, is_winner)
        VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0)
      `, [gameId, p.userId, p.nickname, p.isBot ? 1 : 0, idx]);
    }

    await conn.execute(`UPDATE puzzles SET play_count = play_count + 1 WHERE id = ?`, [puzzle.id]);
  });

  // 安全解析 tags（防止损坏的 JSON 导致对局创建失败）
  let puzzleTags = [];
  try { puzzleTags = puzzle.tags ? JSON.parse(puzzle.tags) : []; } catch (e) { puzzleTags = []; }

  // 内存状态
  const state = {
    id: gameId,
    puzzleId: puzzle.id,
    puzzle: {
      id: puzzle.id,
      title: puzzle.title,
      scenario: puzzle.scenario,
      truth: puzzle.truth,
      difficulty: puzzle.difficulty,
      tags: puzzleTags,
      judgeNote: puzzle.judge_note || '',
      playCount: (puzzle.play_count || 0) + 1,
    },
    players: players.map((p, idx) => ({
      userId: p.userId,
      nickname: p.nickname,
      isBot: !!p.isBot,
      seat: idx,
      socketId: p.socketId || null,
      questionsAsked: 0,
      score: 0,
      closeCount: 0,
    })),
    currentRound: 1,
    maxRounds: config.game.maxRounds,
    currentSeat: 0,
    status: 'playing',
    chat: [],
    stats: { yes: 0, no: 0, irrelevant: 0, perhaps_yes: 0, perhaps_no: 0, ambivalent: 0, total: 0 },
    progress: 0,
    closeStreak: 0,
    closeStreakRounds: new Set(),
    lastCloseSeat: null,
    timerInterval: null,
    turnTimer: null,
    timerRemaining: config.game.turnTimerSec,
    turnExpired: false,
    createdAt: now,
    botScheduleTimeout: null,
    currentTurnSubmitted: false,
    turnSeq: 0,
    revealing: false,
  };

  activeGames.set(gameId, state);
  return gameId;
}

function getGame(gameId) {
  return activeGames.get(gameId);
}

function getGameBySocketId(socketId) {
  for (const [gameId, state] of activeGames) {
    if (state.players.find((p) => p.socketId === socketId)) return { gameId, state };
  }
  return null;
}

/**
 * 该题目是否有正在进行中的对局（删除题目前的安全检查）
 * @param {string} puzzleId
 * @returns {boolean}
 */
function hasActiveGameForPuzzle(puzzleId) {
  for (const state of activeGames.values()) {
    if (state.puzzleId === puzzleId && state.status === 'playing') return true;
  }
  return false;
}

async function pickRandomPuzzle() {
  return db.getOne(`SELECT * FROM puzzles WHERE status = 'online' ORDER BY RAND() LIMIT 1`);
}

/**
 * 开始对局：下发 game:start，启动第一轮
 */
function startGame(gameId, io) {
  if (!io) { io = { to: () => ({ emit: () => {} }), sockets: { sockets: { get: () => null } } }; }
  const state = getGame(gameId);
  if (!state) return;
  // 给每个真人下发 game:start（包含自己的座位号）
  state.players.forEach((p) => {
    if (p.socketId) {
      io.to(p.socketId).emit('game:start', {
        gameId,
        puzzle: {
          id: state.puzzle.id,
          title: state.puzzle.title,
          scenario: state.puzzle.scenario,
          difficulty: state.puzzle.difficulty,
          tags: state.puzzle.tags,
          playCount: state.puzzle.playCount,
        },
        players: state.players.map((pl) => ({
          nickname: pl.nickname,
          seat: pl.seat,
          isBot: pl.isBot,
          questionsAsked: pl.questionsAsked,
        })),
        maxRounds: state.maxRounds,
        yourSeat: p.seat,
      });
    }
  });
  // 启动第一轮（turnSeq 防止旧定时器在新回合触发）
  const seq = ++state.turnSeq;
  setTimeout(() => {
    if (state.turnSeq === seq) beginTurn(gameId, io);
  }, 500);
}

/**
 * 开始一轮：下发 game:turn，启动倒计时
 */
function beginTurn(gameId, io) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) return;
  // 该回合已经有人提交（可能发生在 nextTurn→beginTurn 的窗口期），
  // 不能再启动倒计时/机器人调度，否则会重复推进同一回合。
  if (state.currentTurnSubmitted) return;
  const room = `game:${gameId}`;
  // 防御：players 为空或 currentSeat 越界时直接结束对局，避免除零/崩溃
  if (!state.players || state.players.length === 0) {
    console.error('[beginTurn] players 为空，对局异常终止:', gameId);
    state.status = 'revealed';
    setTimeout(() => activeGames.delete(gameId), 5000);
    return;
  }
  state.currentSeat = ((state.currentSeat % state.players.length) + state.players.length) % state.players.length;
  const currentPlayer = state.players[state.currentSeat];
  if (!currentPlayer) {
    console.error('[beginTurn] currentPlayer 不存在，对局异常终止:', gameId);
    state.status = 'revealed';
    setTimeout(() => activeGames.delete(gameId), 5000);
    return;
  }
  // 注意：这里不再重置 currentTurnSubmitted —— 回合提交标记由 nextTurn 在推进座位时重置，
  // 否则玩家在 nextTurn→beginTurn 的 800ms 窗口内提交后，会被这里重新置为 false 导致同一回合可重复提交。
  state.turnExpired = false;
  // 清理上一回合可能残留的机器人调度，避免旧定时器在新回合触发
  if (state.botScheduleTimeout) {
    clearTimeout(state.botScheduleTimeout);
    state.botScheduleTimeout = null;
  }

  if (io) {
    io.to(room).emit('game:turn', {
      round: state.currentRound,
      seat: state.currentSeat,
      nickname: currentPlayer.nickname,
      isBot: currentPlayer.isBot,
      timerSec: config.game.turnTimerSec,
    });
  }

  // 倒计时
  state.timerRemaining = config.game.turnTimerSec;
  if (state.timerInterval) clearInterval(state.timerInterval);
  state.timerInterval = setInterval(() => {
    state.timerRemaining -= 1;
    if (io) io.to(room).emit('game:timer', { remaining: state.timerRemaining });
    if (state.timerRemaining <= 0) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
      handleTurnTimeout(gameId, io);
    }
  }, 1000);

  // 如果是 bot，调度 bot 提问
  if (currentPlayer.isBot) {
    const thinkMs = botService.randomThinkMs();
    const schedSeq = state.turnSeq;
    state.botScheduleTimeout = setTimeout(() => {
      // 回调触发后必须清空句柄，否则 handleTurnTimeout 会误判「已有调度在飞」而跳过兜底
      const st = getGame(gameId);
      if (!st) return;
      st.botScheduleTimeout = null;
      // 回合已被推进（或对局已结束）时丢弃这次过期调度
      if (st.turnSeq !== schedSeq || st.status !== 'playing' || st.revealing) return;
      handleBotTurn(gameId, io);
    }, thinkMs);
  }
}

/**
 * 处理 bot 提问
 */
async function handleBotTurn(gameId, io) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) return;
  const player = state.players[state.currentSeat];
  if (!player || !player.isBot) return;

  // 构建 history 给 LLM
  const history = state.chat.map((c) => ({
    question: c.question,
    judgmentLabel: c.judgmentLabel,
  }));

  let question = null;
  try {
    question = await botService.generateQuestion(state.puzzle.scenario, history);
  } catch (err) {
    console.error('[gameService] handleBotTurn generateQuestion error:', err.message);
  }
  // LLM 失败时用兜底问题，保证 bot 回合不卡死
  if (!question || typeof question !== 'string' || !question.trim()) {
    question = '这件事发生在白天吗？';
  }
  // await 期间 currentSeat 可能已推进（超时兜底会重复调度），重新校验当前回合仍是同一个 bot
  const now = getGame(gameId);
  if (!now || now.status !== 'playing' || now.revealing) return;
  const nowPlayer = now.players[now.currentSeat];
  if (!nowPlayer || !nowPlayer.isBot || nowPlayer.userId !== player.userId) return;
  receiveQuestion(gameId, now.currentSeat, question, io, true).catch((err) => {
    console.error('[gameService] handleBotTurn receiveQuestion error:', err.message);
  });
}

/**
 * 接收玩家提问
 */
async function receiveQuestion(gameId, seat, question, io, isBot = false) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) {
    return { ok: false, error: '对局不存在或已结束' };
  }
  if (seat !== state.currentSeat) return { ok: false, error: '当前不是你的回合' };
  // 防御：seat 越界或玩家不存在时直接拒绝，避免后续崩溃
  const player = state.players[seat];
  if (!player) return { ok: false, error: '玩家信息无效' };
  // 防御：isBot 调用必须对应真实 bot 座位，防止超时竞态下 bot 问题替真人提交
  if (isBot && !player.isBot) return { ok: false, error: '回合状态异常' };
  // 长度/类型兜底：REST 与 Socket 层已各自校验真人输入，但 bot 的问题来自 LLM
  // （提示词里并没有长度约束），异常超长文本会直接落进 game_chat 并把判定提示词撑爆。
  if (typeof question !== 'string' || !question.trim()) {
    return { ok: false, error: '提问内容无效' };
  }
  question = question.trim().slice(0, MAX_QUESTION_LEN);
  // 用显式标记判断超时：turnExpired=true 才是真超时，避免 nextTurn→beginTurn 窗口误拒
  if (state.turnExpired && !isBot) return { ok: false, error: '回合已结束' };
  if (state.currentTurnSubmitted) return { ok: false, error: '本回合已提交' };
  state.currentTurnSubmitted = true;
  // 清除倒计时与 bot 调度
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
  if (state.botScheduleTimeout) {
    clearTimeout(state.botScheduleTimeout);
    state.botScheduleTimeout = null;
  }

  const room = `game:${gameId}`;
  // 1) 广播提问（仅 Socket.IO 模式下需要）
  if (io) {
    io.to(room).emit('game:question_posted', {
      round: state.currentRound,
      seat,
      nickname: player.nickname,
      question,
    });
  }

  // 2) 调用 LLM 判定（llmService 内部已降级，这里再兜一层，确保异常不会卡死回合）
  const history = state.chat.map((c) => ({
    question: c.question,
    judgmentLabel: c.judgmentLabel,
  }));
  let judgment;
  try {
    judgment = await llmService.judgeQuestion(
      state.puzzle.scenario,
      state.puzzle.truth,
      history,
      question,
      player.userId,
      state.puzzle.judgeNote
    );
  } catch (err) {
    console.error('[gameService] judgeQuestion 异常，使用降级判定:', err.message);
    judgment = { judgment: 'irrelevant', judgmentLabel: '无关', closeToTruth: false };
  }

  // 判定期间对局可能已被揭晓（例如玩家点了「评估进度」），此时丢弃本次结果
  if (state.status !== 'playing' || state.revealing) {
    return { ok: false, error: '对局已结束' };
  }

  // 3) 更新状态
  const chatEntry = {
    round: state.currentRound,
    seat,
    nickname: player.nickname,
    question,
    judgment: judgment.judgment,
    judgmentLabel: judgment.judgmentLabel,
    closeHint: judgment.closeToTruth,
  };
  if (state.chat.length > 500) state.chat.shift();
  state.chat.push(chatEntry);
  player.questionsAsked += 1;
  state.stats.total += 1;
  if (Object.prototype.hasOwnProperty.call(state.stats, judgment.judgment)) {
    state.stats[judgment.judgment] += 1;
  }
  player.score += 2;

  if (judgment.closeToTruth) {
    player.closeCount += 1;
    player.score += 10;
    state.closeStreak += 1;
    state.closeStreakRounds.add(state.currentRound);
    state.lastCloseSeat = seat;
  } else {
    state.closeStreak = 0;
    state.closeStreakRounds.clear();
  }

  // 4) 计算进度
  const closeTotal = state.players.reduce((s, p) => s + p.closeCount, 0);
  state.progress = Math.min(
    100,
    closeTotal * 20 + Math.floor((state.currentRound / state.maxRounds) * 30)
  );

  // 5) 写入 game_chat（持久化失败不应阻断对局继续）
  try {
    await db.run(`
      INSERT INTO game_chat (game_id, round, seat, nickname, question, judgment, close_hint)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [gameId, chatEntry.round, chatEntry.seat, chatEntry.nickname, chatEntry.question, chatEntry.judgment, chatEntry.closeHint ? 1 : 0]);
  } catch (err) {
    console.error('[gameService] 写入 game_chat 失败:', err.message);
  }

  // 6) 广播判定（仅 Socket.IO 模式下需要）
  if (io) {
    io.to(room).emit('game:judgment', {
      round: state.currentRound,
      seat,
      nickname: player.nickname,
      question,
      judgment: judgment.judgment,
      judgmentLabel: judgment.judgmentLabel,
      closeHint: judgment.closeToTruth,
      progress: state.progress,
      stats: state.stats,
      ranking: getRanking(state),
    });
  }

  // 7) 接近真相提示
  if (judgment.closeToTruth && state.progress >= 80 && io) {
    io.to(room).emit('game:insight', { message: '有人在接近真相…' });
  }

  // 8) 检查揭晓条件
  // 安全约束：连续 close 需跨越至少 2 个不同轮次（closeStreakRounds），
  // 防止同一轮内多次 close 被重复计数而误触发提前揭晓；closeStreak 机制本身保留
  const shouldReveal =
    (state.closeStreak >= 2 && state.closeStreakRounds.size >= 2) ||
    // 达到最大轮数时，必须等本轮最后一个座位提问完再揭晓，
    // 否则第 10 轮第一问就会结束对局（实际只玩了 9 轮多）。
    (state.currentRound >= state.maxRounds && state.currentSeat === state.players.length - 1);
  if (shouldReveal) {
    const revealed = await revealGame(gameId, io);
    if (revealed) return { ok: true, revealed: true };
    // 揭晓持久化失败：不要推进对局（否则轮次会无限增长），改为退避重试
    scheduleRevealRetry(gameId, io);
    return { ok: true };
  }

  // 9) 下一轮
  await nextTurn(gameId, io);
  return { ok: true };
}

async function nextTurn(gameId, io) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) return;
  if (!state.players || state.players.length === 0) {
    console.error('[nextTurn] players 为空，无法推进回合:', gameId);
    return;
  }
  state.currentSeat = (state.currentSeat + 1) % state.players.length;
  // 立即重置回合提交标记：nextTurn 到 beginTurn 之间有 800ms 窗口，
  // 前端轮询会看到「轮到我了」，若此时仍保留上一回合的 true 会误报「本回合已提交」。
  state.currentTurnSubmitted = false;
  state.turnExpired = false;
  if (state.currentSeat === 0) {
    state.currentRound += 1;
    try {
      await db.run(`UPDATE games SET current_round = ?, progress = ? WHERE id = ?`,
        [state.currentRound, state.progress, gameId]);
    } catch (err) {
      // 持久化失败不影响内存中的对局推进
      console.error('[nextTurn] 更新 games 失败:', err.message);
    }
    // 全员超时的情况下不会经过 receiveQuestion，必须在这里兜底结束对局，
    // 否则轮次会无限增长。
    if (state.currentRound > state.maxRounds) {
      const revealed = await revealGame(gameId, io);
      // 持久化失败时不能再推进回合（轮次会继续膨胀），交给退避重试收尾
      if (!revealed) scheduleRevealRetry(gameId, io);
      return;
    }
  }
  const seq = ++state.turnSeq;
  setTimeout(() => {
    // 若期间回合已被推进（例如窗口期提交），丢弃这次过期的 beginTurn
    if (state.turnSeq === seq) beginTurn(gameId, io);
  }, 800);
}

/**
 * 揭晓持久化失败后的退避重试。
 * 数据库短暂不可用时不应让对局永久卡在 playing（无定时器推进、玩家一直等）。
 * @param {string} gameId
 * @param {object} io
 * @param {number} attempt 第几次重试（从 1 开始）
 */
function scheduleRevealRetry(gameId, io, attempt = 1) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing') return;
  if (attempt > 3) {
    // 重试仍失败：内存标记结束并清理，避免无限重试；数据在下一局不受影响
    console.error('[gameService] 揭晓连续失败，强制结束内存对局:', gameId);
    state.status = 'revealed';
    state.revealing = false;
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
    setTimeout(() => activeGames.delete(gameId), 60000);
    return;
  }
  setTimeout(async () => {
    const st = getGame(gameId);
    if (!st || st.status !== 'playing') return;
    try {
      const ok = await revealGame(gameId, io);
      if (!ok) scheduleRevealRetry(gameId, io, attempt + 1);
    } catch (err) {
      console.error('[gameService] 揭晓重试异常:', err.message);
      scheduleRevealRetry(gameId, io, attempt + 1);
    }
  }, 1000 * attempt);
}

function handleTurnTimeout(gameId, io) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) return;
  // 标记本轮已超时（显式标记，供 receiveQuestion 判断，避免与 nextTurn 窗口混淆）
  state.turnExpired = true;
  const player = state.players[state.currentSeat];
  if (!player) return;
  if (io) {
    io.to(`game:${gameId}`).emit('game:insight', {
      message: `${player.nickname} 未在规定时间内提问，跳过本轮`,
    });
  }
  // bot 不应超时，但兜底：若已有 bot 调度在飞（botScheduleTimeout 未清），等待其完成即可，
  // 避免重复调度 handleBotTurn 造成并发提交/替真人提交
  if (player.isBot) {
    // 倒计时已归零，若不兜底就会整局卡死；
    // receiveQuestion 内部有「同回合重复提交」守卫，并发两次也只会成功一次。
    if (state.botScheduleTimeout) {
      clearTimeout(state.botScheduleTimeout);
      state.botScheduleTimeout = null;
    }
    handleBotTurn(gameId, io).catch((err) => {
      console.error('[gameService] handleTurnTimeout handleBotTurn error:', err.message);
    });
    return;
  }
  nextTurn(gameId, io).catch((err) => {
    console.error('[gameService] handleTurnTimeout nextTurn error:', err.message);
  });
}

function getRanking(state) {
  return state.players
    .map((p) => ({ nickname: p.nickname, seat: p.seat, score: p.score, isBot: p.isBot }))
    .sort((a, b) => b.score - a.score);
}

/**
 * 揭晓对局
 * @returns {Promise<boolean>} 是否成功揭晓（数据库持久化失败时返回 false，由调用方决定后续）
 */
async function revealGame(gameId, io) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) return false;
  // 置位后立即拒绝新的提问/回合推进，避免揭晓期间写入脏数据
  state.revealing = true;
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
  if (state.botScheduleTimeout) {
    clearTimeout(state.botScheduleTimeout);
    state.botScheduleTimeout = null;
  }

  const room = `game:${gameId}`;
  // 计算胜者（最后触发 close 的玩家）
  let winnerSeat = state.lastCloseSeat;
  if (winnerSeat === null || winnerSeat === undefined || !state.players[winnerSeat]) {
    // 无人触发 close，选得分最高者
    const ranking = getRanking(state);
    winnerSeat = ranking.length > 0 && ranking[0].score > 0 ? ranking[0].seat : null;
  }

  // 计算星级与持久化：批量写入置于同一事务
  const durationSec = Math.floor((Date.now() - state.createdAt) / 1000);
  const winnerUserId = winnerSeat !== null ? state.players[winnerSeat].userId : null;
  // 全员超时的路径会把 currentRound 推到 maxRounds+1，落库时收敛，避免揭晓页显示「第 11/10 轮」
  const finalRound = Math.min(state.currentRound, state.maxRounds);

  try {
    await db.withTransaction(async (conn) => {
      for (const p of state.players) {
        const stars = Math.max(1, Math.min(5, p.closeCount * 2 + Math.floor(p.questionsAsked / 2)));
        const isWinner = winnerSeat === p.seat ? 1 : 0;
        await conn.execute(`
          UPDATE game_players SET questions_asked = ?, score = ?, stars = ?, is_winner = ?
          WHERE game_id = ? AND user_id = ?
        `, [p.questionsAsked, p.score, stars, isWinner, gameId, p.userId]);
        if (isWinner && !p.isBot) {
          await conn.execute(`
            UPDATE users SET total_games = total_games + 1, wins = wins + 1, current_streak = current_streak + 1
            WHERE id = ?
          `, [p.userId]);
        } else if (!p.isBot) {
          await conn.execute(`
            UPDATE users SET total_games = total_games + 1, current_streak = 0
            WHERE id = ?
          `, [p.userId]);
        }
      }

      await conn.execute(`
        UPDATE games SET status = 'revealed', current_round = ?, progress = ?,
        winner_user_id = ?, duration_sec = ?, ended_at = NOW()
        WHERE id = ?
      `, [finalRound, state.progress, winnerUserId, durationSec, gameId]);
    });
  } catch (err) {
    console.error('[gameService] 揭晓持久化失败:', err.message);
    state.revealing = false;
    return false;
  }

  // 数据库写入成功后才切换状态，保证揭晓页一定能读到数据
  state.status = 'revealed';
  state.revealing = false;

  // 广播揭晓（仅 Socket.IO 模式下需要）
  if (io) {
    io.to(room).emit('game:reveal', {
      gameId,
      winner: winnerSeat !== null ? { seat: winnerSeat, nickname: state.players[winnerSeat].nickname } : null,
    });
  }

  // 清理内存（延迟，给前端时间跳转）
  setTimeout(() => {
    activeGames.delete(gameId);
  }, 60000);
  return true;
}

/**
 * 玩家离开对局
 */
function leaveGame(gameId, socketId, io) {
  const state = getGame(gameId);
  if (!state || state.status !== 'playing' || state.revealing) return;
  const player = state.players.find((p) => p.socketId === socketId);
  if (!player) return;
  // 标记为断线（bot 接管？暂简单处理：跳过该玩家轮次）
  player.socketId = null;
  // 若当前是该玩家回合，跳过
  if (state.currentSeat === player.seat && state.status === 'playing') {
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
    if (state.botScheduleTimeout) {
      clearTimeout(state.botScheduleTimeout);
      state.botScheduleTimeout = null;
    }
    if (io) {
      io.to(`game:${gameId}`).emit('game:insight', {
        message: `${player.nickname} 已离开，跳过其回合`,
      });
    }
    nextTurn(gameId, io).catch((err) => {
      console.error('[gameService] leaveGame nextTurn error:', err.message);
    });
  }
}

/**
 * 获取揭晓数据（供 REST API）
 */
async function getRevealData(gameId) {
  const game = await db.getOne(`SELECT * FROM games WHERE id = ?`, [gameId]);
  if (!game) return null;
  if (game.status !== 'revealed') return null;
  const puzzle = await db.getOne(`SELECT * FROM puzzles WHERE id = ?`, [game.puzzle_id]);
  if (!puzzle) return null;
  const players = await db.query(`SELECT * FROM game_players WHERE game_id = ? ORDER BY seat`, [gameId]);
  const chat = await db.query(`SELECT * FROM game_chat WHERE game_id = ? ORDER BY id`, [gameId]);

  const winner = players.find((p) => p.is_winner);
  return {
    gameId,
    winner: winner ? { nickname: winner.nickname, seat: winner.seat } : null,
    truth: puzzle.truth,
    originalScenario: puzzle.scenario,
    puzzleTitle: puzzle.title,
    difficulty: puzzle.difficulty,
    playersStats: players.map((p) => ({
      nickname: p.nickname,
      seat: p.seat,
      isBot: !!p.is_bot,
      questionsCount: p.questions_asked,
      stars: p.stars,
      isWinner: !!p.is_winner,
    })),
    totalRounds: game.current_round,
    duration: game.duration_sec,
    chat: chat.map((c) => ({
      round: c.round,
      seat: c.seat,
      nickname: c.nickname,
      question: c.question,
      judgment: c.judgment,
      closeHint: !!c.close_hint,
    })),
  };
}

/**
 * 获取揭晓数据（带参与者鉴权，供 REST API）
 * 防止 IDOR：仅当对局已揭晓且调用者为该对局参与者时才返回真相数据。
 * @param {string} gameId
 * @param {string} userId
 * @returns {Promise<object|null>}
 */
async function getRevealDataForUser(gameId, userId) {
  const data = await getRevealData(gameId);
  if (!data) return null;
  if (!userId) return null;
  const participant = await db.getOne(
    `SELECT 1 FROM game_players WHERE game_id = ? AND user_id = ?`,
    [gameId, userId]
  );
  if (!participant) return null;
  return data;
}

module.exports = {
  createGame,
  getGame,
  getGameBySocketId,
  hasActiveGameForPuzzle,
  pickRandomPuzzle,
  startGame,
  beginTurn,
  receiveQuestion,
  leaveGame,
  revealGame,
  getRevealData,
  getRevealDataForUser,
};
