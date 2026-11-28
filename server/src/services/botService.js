const { v4: uuidv4 } = require('uuid');
const config = require('../config');
const llmService = require('./llmService');

const BOT_NAME_POOL = ['推理达人', '逻辑大师', '海龟学徒', '谜题猎手', '侦探少女', '谜雾行者'];

function pickBotNames(count) {
  const pool = [...BOT_NAME_POOL];
  const result = [];
  for (let i = 0; i < count && pool.length > 0; i++) {
    const idx = Math.floor(Math.random() * pool.length);
    result.push(pool.splice(idx, 1)[0]);
  }
  return result;
}

function randomThinkMs() {
  const { botThinkMinMs, botThinkMaxMs } = config.game;
  return botThinkMinMs + Math.floor(Math.random() * (botThinkMaxMs - botThinkMinMs));
}

function makeBotPlayer(seat) {
  const name = BOT_NAME_POOL[seat % BOT_NAME_POOL.length];
  return {
    // 直接使用 uuid（36 字符，与 CHAR(36) 列宽一致）。
    // 旧实现用 ('b' + uuid).slice(0,36) 会丢掉 uuid 最后一位，属无意义的截断。
    userId: uuidv4(),
    nickname: name,
    isBot: true,
    seat,
  };
}

async function generateQuestion(scenario, history) {
  return llmService.generateBotQuestion(scenario, history);
}

module.exports = { pickBotNames, randomThinkMs, makeBotPlayer, generateQuestion, BOT_NAME_POOL };
