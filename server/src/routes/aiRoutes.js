const express = require('express');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const { adminAuth, requireRole } = require('../middleware/adminAuth');
const aiConfig = require('../services/aiConfigService');
const aiRouter = require('../services/aiRouter');
const { encrypt } = require('../utils/crypto');

const router = express.Router();

/**
 * API Key 落库前加密（AES-256-GCM）。
 * 未配置 API_KEY_ENCRYPTION_KEY 时退化为明文存储并告警——读取侧 decrypt() 兼容明文，
 * 避免开发环境因为缺少 KEK 而完全无法保存配置。
 */
function encodeApiKey(plain) {
  if (!plain) return '';
  try {
    return encrypt(plain);
  } catch (err) {
    console.warn('[aiRoutes] API_KEY_ENCRYPTION_KEY 不可用，API Key 将以明文存储:', err.message);
    return plain;
  }
}

const FORMAT_DEFAULTS = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

// SSRF 防护：校验 baseUrl，禁止内网/回环/链路本地地址
function validateBaseUrl(url) {
  if (!url) return { ok: false, error: 'baseUrl 不能为空' };
  let parsed;
  try { parsed = new URL(url); } catch (e) { return { ok: false, error: 'baseUrl 格式非法' }; }
  // Allow https always; allow http only in non-production
  if (parsed.protocol === 'http:' && process.env.NODE_ENV === 'production') {
    return { ok: false, error: '生产环境 baseUrl 必须使用 https' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'baseUrl 协议必须是 http 或 https' };
  }
  const host = parsed.hostname;
  // Block private/loopback/link-local IPv4 + localhost；IPv6 回环/ULA/链路本地单独处理
  const blockedIPv4 = /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|0\.)/i;
  if (host === 'localhost' || blockedIPv4.test(host)) {
    return { ok: false, error: '不允许的地址：禁止内网/回环/链路本地地址' };
  }
  // IPv6 回环 ::1、链路本地 fe80::、ULA fc00::/7 与 fd00::/7（仅当 host 是纯 IPv6 字面量时）
  if (host.includes(':') && /^(::1|fe80:|fc|fd)/i.test(host)) {
    return { ok: false, error: '不允许的地址：禁止内网/回环/链路本地地址' };
  }
  return { ok: true };
}

// 数值字段校验：仅接受有限数
function toFiniteNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// 正整数校验（上下文窗口 / 最大输出等）
function toPositiveInt(v, fallback) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 测试调用限流：每分钟 10 次
const testLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '测试调用过于频繁' },
});

// ==================== 供应商 ====================

// GET /api/admin/ai/providers
router.get('/admin/ai/providers', adminAuth, async (req, res) => {
  res.json({ items: await aiConfig.listProviders(true) });
});

// POST /api/admin/ai/providers
router.post('/admin/ai/providers', adminAuth, async (req, res) => {
  const { name, format, baseUrl, apiKey, enabled, sortOrder } = req.body || {};
  if (!name || !format) {
    return res.status(400).json({ error: '名称与协议格式均为必填' });
  }
  if (typeof name !== 'string' || name.trim().length > 128) {
    return res.status(400).json({ error: '名称长度不能超过 128 个字符' });
  }
  if (!aiConfig.VALID_FORMATS.includes(format)) {
    return res.status(400).json({ error: '格式必须为 openai / anthropic / gemini' });
  }
  const finalBaseUrl = (baseUrl || FORMAT_DEFAULTS[format] || '').trim();
  if (!finalBaseUrl) {
    return res.status(400).json({ error: 'Base URL 不能为空' });
  }
  if (finalBaseUrl.length > 512) {
    return res.status(400).json({ error: 'Base URL 长度不能超过 512 个字符' });
  }
  const urlCheck = validateBaseUrl(finalBaseUrl);
  if (!urlCheck.ok) {
    return res.status(400).json({ error: urlCheck.error });
  }
  const id = uuidv4();
  await db.run(`
    INSERT INTO ai_providers (id, name, format, base_url, api_key, enabled, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `, [id, name.trim(), format, finalBaseUrl, encodeApiKey(apiKey || ''), enabled === false ? 0 : 1, toFiniteNumber(sortOrder, 0)]);
  await aiConfig.invalidateAiConfigCache();
  const providers = await aiConfig.listProviders();
  res.json({ provider: providers.find((p) => p.id === id) });
});

// PUT /api/admin/ai/providers/:id
router.put('/admin/ai/providers/:id', adminAuth, async (req, res) => {
  const existing = await aiConfig.getProvider(req.params.id);
  if (!existing) return res.status(404).json({ error: '供应商不存在' });
  const { name, format, baseUrl, apiKey, enabled, sortOrder } = req.body || {};
  if (format && !aiConfig.VALID_FORMATS.includes(format)) {
    return res.status(400).json({ error: '格式必须为 openai / anthropic / gemini' });
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 128)) {
    return res.status(400).json({ error: '名称长度需为 1-128 个字符' });
  }
  if (baseUrl !== undefined && (typeof baseUrl !== 'string' || baseUrl.length > 512)) {
    return res.status(400).json({ error: 'Base URL 长度不能超过 512 个字符' });
  }
  if (apiKey !== undefined && typeof apiKey !== 'string') {
    return res.status(400).json({ error: 'API Key 格式非法' });
  }
  // 未显式提交新 Key 时，直接沿用库里的密文，不做「解密→再加密」。
  // 旧写法用 existing.apiKey（解密后的明文）回写，一旦 KEK 变更导致解密失败（得到空串），
  // 仅仅是改个名字就会把原有 Key 清空。
  const rawRow = await db.getOne(`SELECT api_key FROM ai_providers WHERE id = ?`, [req.params.id]);
  const rawExistingKey = rawRow ? rawRow.api_key : '';
  const newApiKey = apiKey === undefined || apiKey === '' ? rawExistingKey : encodeApiKey(apiKey);
  const finalBaseUrl = (baseUrl || existing.baseUrl).trim();
  const urlCheck = validateBaseUrl(finalBaseUrl);
  if (!urlCheck.ok) {
    return res.status(400).json({ error: urlCheck.error });
  }
  await db.run(`
    UPDATE ai_providers SET name = ?, format = ?, base_url = ?, api_key = ?, enabled = ?, sort_order = ?, updated_at = NOW()
    WHERE id = ?
  `, [
    name !== undefined ? name.trim() : existing.name,
    format ?? existing.format,
    finalBaseUrl,
    newApiKey,
    enabled === undefined ? (existing.enabled ? 1 : 0) : (enabled ? 1 : 0),
    toFiniteNumber(sortOrder ?? existing.sortOrder, existing.sortOrder || 0),
    req.params.id,
  ]);
  await aiConfig.invalidateAiConfigCache();
  const providers = await aiConfig.listProviders();
  res.json({ provider: providers.find((p) => p.id === req.params.id) });
});

// DELETE /api/admin/ai/providers/:id
router.delete('/admin/ai/providers/:id', adminAuth, async (req, res) => {
  const existing = await aiConfig.getProvider(req.params.id);
  if (!existing) return res.status(404).json({ error: '供应商不存在' });
  // ON DELETE CASCADE 会自动删除其下模型；模型被删后角色绑定也会级联
  await db.run(`DELETE FROM ai_providers WHERE id = ?`, [req.params.id]);
  await aiConfig.invalidateAiConfigCache();
  res.json({ ok: true });
});

// ==================== 模型 ====================

// GET /api/admin/ai/models?providerId=
router.get('/admin/ai/models', adminAuth, async (req, res) => {
  res.json({ items: await aiConfig.listModels(req.query.providerId) });
});

// POST /api/admin/ai/models
router.post('/admin/ai/models', adminAuth, async (req, res) => {
  const { providerId, name, modelId, contextWindow, maxOutput, modalities, enabled, sortOrder } = req.body || {};
  if (!providerId || !name || !modelId) {
    return res.status(400).json({ error: '所属供应商、显示名称、模型 ID 均为必填' });
  }
  if (typeof name !== 'string' || typeof modelId !== 'string' || name.trim().length > 128 || modelId.trim().length > 191) {
    return res.status(400).json({ error: '显示名称最长 128 字符，模型 ID 最长 191 字符' });
  }
  if (modalities !== undefined && !Array.isArray(modalities)) {
    return res.status(400).json({ error: 'modalities 必须为数组' });
  }
  if (!(await aiConfig.getProvider(providerId))) {
    return res.status(400).json({ error: '所属供应商不存在' });
  }
  const id = uuidv4();
  const modalitiesJson = JSON.stringify(Array.isArray(modalities) && modalities.length > 0 ? modalities : ['text']);
  await db.run(`
    INSERT INTO ai_models (id, provider_id, name, model_id, context_window, max_output, modalities, enabled, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    id, providerId, name.trim(), modelId.trim(),
    toPositiveInt(contextWindow, 128000), toPositiveInt(maxOutput, 4096), modalitiesJson,
    enabled === false ? 0 : 1, toFiniteNumber(sortOrder, 0),
  ]);
  await aiConfig.invalidateAiConfigCache();
  const models = await aiConfig.listModels();
  res.json({ model: models.find((m) => m.id === id) });
});

// PUT /api/admin/ai/models/:id
router.put('/admin/ai/models/:id', adminAuth, async (req, res) => {
  const existing = await db.getOne(`SELECT * FROM ai_models WHERE id = ?`, [req.params.id]);
  if (!existing) return res.status(404).json({ error: '模型不存在' });
  const { providerId, name, modelId, contextWindow, maxOutput, modalities, enabled, sortOrder } = req.body || {};
  if (providerId && !(await aiConfig.getProvider(providerId))) {
    return res.status(400).json({ error: '所属供应商不存在' });
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 128)) {
    return res.status(400).json({ error: '显示名称长度需为 1-128 个字符' });
  }
  if (modelId !== undefined && (typeof modelId !== 'string' || !modelId.trim() || modelId.trim().length > 191)) {
    return res.status(400).json({ error: '模型 ID 长度需为 1-191 个字符' });
  }
  if (modalities !== undefined && !Array.isArray(modalities)) {
    return res.status(400).json({ error: 'modalities 必须为数组' });
  }
  const modalitiesJson = Array.isArray(modalities) ? JSON.stringify(modalities) : existing.modalities;
  await db.run(`
    UPDATE ai_models SET provider_id = ?, name = ?, model_id = ?, context_window = ?, max_output = ?, modalities = ?, enabled = ?, sort_order = ?, updated_at = NOW()
    WHERE id = ?
  `, [
    providerId ?? existing.provider_id,
    name !== undefined ? name.trim() : existing.name,
    modelId !== undefined ? modelId.trim() : existing.model_id,
    toPositiveInt(contextWindow, existing.context_window),
    toPositiveInt(maxOutput, existing.max_output),
    modalitiesJson,
    enabled === undefined ? existing.enabled : (enabled ? 1 : 0),
    toFiniteNumber(sortOrder ?? existing.sort_order, existing.sort_order || 0),
    req.params.id,
  ]);
  await aiConfig.invalidateAiConfigCache();
  const models = await aiConfig.listModels();
  res.json({ model: models.find((m) => m.id === req.params.id) });
});

// DELETE /api/admin/ai/models/:id
router.delete('/admin/ai/models/:id', adminAuth, async (req, res) => {
  const existing = await db.getOne(`SELECT id FROM ai_models WHERE id = ?`, [req.params.id]);
  if (!existing) return res.status(404).json({ error: '模型不存在' });
  await db.run(`DELETE FROM ai_models WHERE id = ?`, [req.params.id]);
  await aiConfig.invalidateAiConfigCache();
  res.json({ ok: true });
});

// ==================== 角色 ====================

// GET /api/admin/ai/roles
router.get('/admin/ai/roles', adminAuth, async (req, res) => {
  res.json({ items: await aiConfig.listRoles() });
});

// POST /api/admin/ai/roles
router.post('/admin/ai/roles', adminAuth, async (req, res) => {
  const { roleKey, name, description, pollingStrategy, enabled } = req.body || {};
  if (!roleKey || !name) {
    return res.status(400).json({ error: 'role_key 与名称均为必填' });
  }
  if (typeof roleKey !== 'string' || typeof name !== 'string' || name.trim().length > 128) {
    return res.status(400).json({ error: '名称最长 128 个字符' });
  }
  if (description !== undefined && typeof description !== 'string') {
    return res.status(400).json({ error: '描述必须为字符串' });
  }
  if (!/^[a-z][a-z0-9_]*$/.test(roleKey)) {
    return res.status(400).json({ error: 'role_key 必须以小写字母开头，仅含小写字母/数字/下划线' });
  }
  if (await db.getOne(`SELECT id FROM ai_roles WHERE role_key = ?`, [roleKey])) {
    return res.status(400).json({ error: 'role_key 已存在' });
  }
  if (pollingStrategy && !aiConfig.VALID_STRATEGIES.includes(pollingStrategy)) {
    return res.status(400).json({ error: 'polling_strategy 必须为 ' + aiConfig.VALID_STRATEGIES.join(' / ') });
  }
  const id = uuidv4();
  await db.run(`
    INSERT INTO ai_roles (id, role_key, name, description, is_builtin, polling_strategy, enabled)
    VALUES (?, ?, ?, ?, 0, ?, ?)
  `, [id, roleKey, name.trim(), description || '', pollingStrategy || 'round_robin', enabled === false ? 0 : 1]);
  await aiConfig.invalidateAiConfigCache();
  res.json({ role: await aiConfig.getRoleById(id) });
});

// PUT /api/admin/ai/roles/:id
router.put('/admin/ai/roles/:id', adminAuth, async (req, res) => {
  const existing = await aiConfig.getRoleById(req.params.id);
  if (!existing) return res.status(404).json({ error: '角色不存在' });
  const { name, description, pollingStrategy, enabled, roleKey } = req.body || {};
  if (pollingStrategy && !aiConfig.VALID_STRATEGIES.includes(pollingStrategy)) {
    return res.status(400).json({ error: 'polling_strategy 必须为 ' + aiConfig.VALID_STRATEGIES.join(' / ') });
  }
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.trim().length > 128)) {
    return res.status(400).json({ error: '名称长度需为 1-128 个字符' });
  }
  if (description !== undefined && typeof description !== 'string') {
    return res.status(400).json({ error: '描述必须为字符串' });
  }
  // role_key 仅非内置角色可改，且需唯一
  if (roleKey && !existing.isBuiltin) {
    if (!/^[a-z][a-z0-9_]*$/.test(roleKey)) {
      return res.status(400).json({ error: 'role_key 必须以小写字母开头，仅含小写字母/数字/下划线' });
    }
    const dup = await db.getOne(`SELECT id FROM ai_roles WHERE role_key = ? AND id != ?`, [roleKey, req.params.id]);
    if (dup) return res.status(400).json({ error: 'role_key 已存在' });
  }
  await db.run(`
    UPDATE ai_roles SET name = ?, description = ?, polling_strategy = ?, enabled = ?, role_key = ?, updated_at = NOW()
    WHERE id = ?
  `, [
    name ?? existing.name,
    description ?? existing.description,
    pollingStrategy ?? existing.pollingStrategy,
    enabled === undefined ? (existing.enabled ? 1 : 0) : (enabled ? 1 : 0),
    (existing.isBuiltin ? existing.roleKey : (roleKey || existing.roleKey)),
    req.params.id,
  ]);
  await aiConfig.invalidateAiConfigCache();
  res.json({ role: await aiConfig.getRoleById(req.params.id) });
});

// DELETE /api/admin/ai/roles/:id
router.delete('/admin/ai/roles/:id', adminAuth, async (req, res) => {
  const existing = await aiConfig.getRoleById(req.params.id);
  if (!existing) return res.status(404).json({ error: '角色不存在' });
  if (existing.isBuiltin) {
    return res.status(400).json({ error: '内置角色不可删除' });
  }
  await db.run(`DELETE FROM ai_roles WHERE id = ?`, [req.params.id]);
  await aiConfig.invalidateAiConfigCache();
  res.json({ ok: true });
});

// ==================== 角色-模型绑定 ====================

// GET /api/admin/ai/roles/:id/models
router.get('/admin/ai/roles/:id/models', adminAuth, async (req, res) => {
  const role = await aiConfig.getRoleById(req.params.id);
  if (!role) return res.status(404).json({ error: '角色不存在' });
  res.json({ items: await aiConfig.getRoleBindingsAdmin(req.params.id) });
});

// PUT /api/admin/ai/roles/:id/models  — 整体替换绑定列表
router.put('/admin/ai/roles/:id/models', adminAuth, async (req, res) => {
  const role = await aiConfig.getRoleById(req.params.id);
  if (!role) return res.status(404).json({ error: '角色不存在' });
  const bindings = Array.isArray(req.body) ? req.body : (req.body.bindings || []);
  if (!Array.isArray(bindings)) {
    return res.status(400).json({ error: 'bindings 必须为数组' });
  }
  // 校验并去重：同一角色重复绑定同一模型会撞唯一约束
  const seenModels = new Set();
  for (const b of bindings) {
    if (!b || !b.modelId) return res.status(400).json({ error: '绑定项缺少 modelId' });
    if (seenModels.has(b.modelId)) {
      return res.status(400).json({ error: `模型 ${b.modelId} 重复绑定` });
    }
    seenModels.add(b.modelId);
    const m = await db.getOne(`SELECT id FROM ai_models WHERE id = ?`, [b.modelId]);
    if (!m) return res.status(400).json({ error: `模型 ${b.modelId} 不存在` });
  }
  await db.withTransaction(async (conn) => {
    await conn.execute(`DELETE FROM ai_role_models WHERE role_id = ?`, [req.params.id]);
    for (let idx = 0; idx < bindings.length; idx++) {
      const b = bindings[idx];
      await conn.execute(
        `INSERT INTO ai_role_models (id, role_id, model_id, priority, weight, enabled, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), req.params.id, b.modelId,
          toFiniteNumber(b.priority, 0), toFiniteNumber(b.weight, 1),
          b.enabled === false ? 0 : 1,
          toFiniteNumber(b.sortOrder != null ? b.sortOrder : idx, idx),
        ]
      );
    }
  });
  await aiConfig.invalidateAiConfigCache();
  res.json({ items: await aiConfig.getRoleBindingsAdmin(req.params.id) });
});

// PATCH /api/admin/ai/roles/:id/strategy
router.patch('/admin/ai/roles/:id/strategy', adminAuth, async (req, res) => {
  const role = await aiConfig.getRoleById(req.params.id);
  if (!role) return res.status(404).json({ error: '角色不存在' });
  const { strategy } = req.body || {};
  if (!aiConfig.VALID_STRATEGIES.includes(strategy)) {
    return res.status(400).json({ error: 'strategy 必须为 ' + aiConfig.VALID_STRATEGIES.join(' / ') });
  }
  await db.run(`UPDATE ai_roles SET polling_strategy = ?, updated_at = NOW() WHERE id = ?`, [strategy, req.params.id]);
  await aiConfig.invalidateAiConfigCache();
  res.json({ role: await aiConfig.getRoleById(req.params.id) });
});

// ==================== 测试 ====================

// POST /api/admin/ai/test  { modelId, prompt }
router.post('/admin/ai/test', adminAuth, requireRole('superadmin'), testLimiter, async (req, res) => {
  const { modelId, prompt } = req.body || {};
  if (!modelId || !prompt) {
    return res.status(400).json({ error: 'modelId 与 prompt 均为必填' });
  }
  if (typeof prompt !== 'string' || prompt.length > 2000) {
    return res.status(400).json({ error: 'prompt 长度不能超过 2000 字符' });
  }
  try {
    const content = await aiRouter.testModel(modelId, prompt);
    res.json({ ok: true, content });
  } catch (err) {
    console.error('[aiRoutes] testModel 失败:', err.message);
    res.status(502).json({ ok: false, error: '供应商调用失败，请查看服务端日志' });
  }
});

module.exports = router;
