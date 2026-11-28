// 安全说明：API Key 使用 AES-256-GCM 加密存储。
// 历史明文 Key 会在读取时通过 decrypt() 的向后兼容逻辑自动透传（未加密的值原样返回）。
// 建议运行迁移脚本 encrypt 历史数据，或通过管理后台重新保存每个供应商以触发加密。

// AI 配置读取服务：从数据库查询 providers / models / roles / 绑定关系
// 读路径全部走 Redis 读穿透缓存（TTL 120s 兜底）；写路径在 aiRoutes.js 中调用
// invalidateAiConfigCache() 主动失效（delByPrefix 'ai:*'）。
const db = require('../db');
const redis = require('../redis');
const { encrypt, decrypt } = require('../utils/crypto');

const VALID_FORMATS = ['openai', 'anthropic', 'gemini'];
const VALID_STRATEGIES = ['round_robin', 'failover', 'weighted_random', 'load_balance'];

// AI 配置缓存 TTL（秒）
const TTL_AI = 120;
const TTL_HAS_ENABLED = 60;

/** API Key 掩码：sk-****后4位 */
function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return key.slice(0, 3) + '****' + key.slice(-4);
}

/**
 * 解密失败（KEK 变更、数据损坏）时不应让整个后台 / 对局判定 500。
 * 返回空串，由调用方按「未配置 Key」处理。
 */
function safeDecrypt(value, hint) {
  try {
    return decrypt(value);
  } catch (err) {
    console.warn(`[aiConfigService] 解密失败(${hint || 'unknown'}):`, err.message);
    return '';
  }
}

function parseModalities(raw) {
  if (!raw) return ['text'];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : ['text'];
  } catch {
    return ['text'];
  }
}

// ===== 供应商 =====

async function listProviders(includeDisabled = true) {
  return redis.getOrSet(`ai:providers:${includeDisabled ? 1 : 0}`, TTL_AI, async () => {
    const where = includeDisabled ? '' : 'WHERE enabled = 1';
    const rows = await db.query(`SELECT * FROM ai_providers ${where} ORDER BY sort_order, created_at`);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      format: r.format,
      baseUrl: r.base_url,
      apiKey: maskKey(safeDecrypt(r.api_key, 'provider:' + r.id)),
      enabled: !!r.enabled,
      sortOrder: r.sort_order,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  });
}

async function getProvider(id) {
  // 缓存里只落密文（apiKeyCipher）： Redis 若被读取，不应直接泄露所有供应商的 API Key。
  const cached = await redis.getOrSet(`ai:provider:v2:${id}`, TTL_AI, async () => {
    const r = await db.getOne(`SELECT * FROM ai_providers WHERE id = ?`, [id]);
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      format: r.format,
      baseUrl: r.base_url,
      apiKeyCipher: r.api_key,
      enabled: !!r.enabled,
      sortOrder: r.sort_order,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
  if (!cached) return null;
  return {
    id: cached.id,
    name: cached.name,
    format: cached.format,
    baseUrl: cached.baseUrl,
    apiKey: safeDecrypt(cached.apiKeyCipher, 'provider:' + cached.id), // 解密后明文，仅内部用
    enabled: cached.enabled,
    sortOrder: cached.sortOrder,
    createdAt: cached.createdAt,
    updatedAt: cached.updatedAt,
  };
}

async function providerModelCount(providerId) {
  const row = await db.getOne(`SELECT COUNT(*) as c FROM ai_models WHERE provider_id = ?`, [providerId]);
  return row ? row.c : 0;
}

// ===== 模型 =====

async function listModels(providerId) {
  return redis.getOrSet(`ai:models:${providerId || 'all'}`, TTL_AI, async () => {
    const params = [];
    let where = '';
    if (providerId) {
      where = 'WHERE m.provider_id = ?';
      params.push(providerId);
    }
    const rows = await db.query(`
      SELECT m.*, p.name as provider_name, p.format as provider_format
      FROM ai_models m
      JOIN ai_providers p ON p.id = m.provider_id
      ${where}
      ORDER BY m.sort_order, m.created_at
    `, params);
    return rows.map((r) => ({
      id: r.id,
      providerId: r.provider_id,
      providerName: r.provider_name,
      providerFormat: r.provider_format,
      name: r.name,
      modelId: r.model_id,
      contextWindow: r.context_window,
      maxOutput: r.max_output,
      modalities: parseModalities(r.modalities),
      enabled: !!r.enabled,
      sortOrder: r.sort_order,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  });
}

async function getModel(id) {
  // 同上：缓存只存密文，出口解密
  const cached = await redis.getOrSet(`ai:model:v2:${id}`, TTL_AI, async () => {
    const r = await db.getOne(`
      SELECT m.*, p.name as provider_name, p.format as provider_format, p.base_url as provider_base_url, p.api_key as provider_api_key, p.enabled as provider_enabled
      FROM ai_models m
      JOIN ai_providers p ON p.id = m.provider_id
      WHERE m.id = ?
    `, [id]);
    if (!r) return null;
    return {
      id: r.id,
      providerId: r.provider_id,
      name: r.name,
      modelId: r.model_id,
      contextWindow: r.context_window,
      maxOutput: r.max_output,
      modalities: parseModalities(r.modalities),
      enabled: !!r.enabled,
      sortOrder: r.sort_order,
      provider: {
        id: r.provider_id,
        name: r.provider_name,
        format: r.provider_format,
        baseUrl: r.provider_base_url,
        apiKeyCipher: r.provider_api_key,
        enabled: !!r.provider_enabled,
      },
    };
  });
  if (!cached) return null;
  return {
    ...cached,
    provider: {
      id: cached.provider.id,
      name: cached.provider.name,
      format: cached.provider.format,
      baseUrl: cached.provider.baseUrl,
      apiKey: safeDecrypt(cached.provider.apiKeyCipher, 'model:' + cached.id),
      enabled: cached.provider.enabled,
    },
  };
}

// ===== 角色 =====

// 修复 N+1：单条 SQL 用相关子查询统计每个角色的模型数
async function listRoles() {
  return redis.getOrSet('ai:roles', TTL_AI, async () => {
    const rows = await db.query(`
      SELECT r.*, (SELECT COUNT(*) FROM ai_role_models rm WHERE rm.role_id = r.id) AS model_count
      FROM ai_roles r
      ORDER BY is_builtin DESC, created_at
    `);
    return rows.map((r) => ({
      id: r.id,
      roleKey: r.role_key,
      name: r.name,
      description: r.description,
      isBuiltin: !!r.is_builtin,
      pollingStrategy: r.polling_strategy,
      enabled: !!r.enabled,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      modelCount: r.model_count || 0,
    }));
  });
}

async function getRoleById(id) {
  return redis.getOrSet(`ai:role_by_id:${id}`, TTL_AI, async () => {
    const r = await db.getOne(`SELECT * FROM ai_roles WHERE id = ?`, [id]);
    if (!r) return null;
    return {
      id: r.id,
      roleKey: r.role_key,
      name: r.name,
      description: r.description,
      isBuiltin: !!r.is_builtin,
      pollingStrategy: r.polling_strategy,
      enabled: !!r.enabled,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

async function getRoleByKey(roleKey) {
  // models 里的 apiKey 在缓存中保持密文（apiKeyCipher），出口统一解密
  const cached = await redis.getOrSet(`ai:role_key:v2:${roleKey}`, TTL_AI, async () => {
    const r = await db.getOne(`SELECT * FROM ai_roles WHERE role_key = ?`, [roleKey]);
    if (!r) return null;
    const role = {
      id: r.id,
      roleKey: r.role_key,
      name: r.name,
      pollingStrategy: r.polling_strategy,
      enabled: !!r.enabled,
    };
    if (!role.enabled) return { ...role, models: [] };
    role.models = await getRoleBindings(r.id);
    return role;
  });
  if (!cached) return null;
  return {
    ...cached,
    models: (cached.models || []).map((b) => {
      const provider = {
        ...b.provider,
        apiKey: b.provider.apiKeyCipher
          ? safeDecrypt(b.provider.apiKeyCipher, 'binding:' + b.bindingId)
          : '',
      };
      delete provider.apiKeyCipher;
      return { ...b, provider };
    }),
  };
}

/**
 * 获取角色绑定的模型列表（含供应商信息），按策略排序
 * - round_robin / load_balance: 按 sort_order
 * - failover: 按 priority 升序
 * - weighted_random: 任意顺序（按 sort_order 保持稳定）
 *
 * 注意：本函数不单独缓存，由调用方 getRoleByKey 整体缓存含 models 的对象。
 */
async function getRoleBindings(roleId) {
  const rows = await db.query(`
    SELECT rm.id as binding_id, rm.priority, rm.weight, rm.enabled as rm_enabled, rm.sort_order,
      m.id as model_uuid, m.model_id, m.name, m.context_window, m.max_output, m.modalities,
      p.id as provider_id, p.format, p.base_url, p.api_key, p.enabled as provider_enabled
    FROM ai_role_models rm
    JOIN ai_models m ON m.id = rm.model_id
    JOIN ai_providers p ON p.id = m.provider_id
    WHERE rm.role_id = ? AND rm.enabled = 1 AND m.enabled = 1 AND p.enabled = 1
    ORDER BY rm.sort_order, rm.priority
  `, [roleId]);
  return rows.map((r) => ({
    bindingId: r.binding_id,
    // 注意：m.id 与 m.model_id 是两回事（前者是行 UUID，后者是供应商侧的模型名）。
    // 旧实现两列都别名为 model_id，导致 modelId 实际拿到模型名字符串，字段语义错位。
    modelId: r.model_uuid,
    modelIdStr: r.model_id,
    name: r.name,
    contextWindow: r.context_window,
    maxOutput: r.max_output,
    modalities: parseModalities(r.modalities),
    priority: r.priority,
    weight: r.weight,
    sortOrder: r.sort_order,
    provider: {
      id: r.provider_id,
      format: r.format,
      baseUrl: r.base_url,
      // 这里保留密文，由 getRoleByKey 出口解密（避免明文 Key 进入 Redis 缓存）
      apiKeyCipher: r.api_key,
    },
  }));
}

/** 角色绑定的模型列表（管理后台展示用，含未启用项与模型详情） */
async function getRoleBindingsAdmin(roleId) {
  return redis.getOrSet(`ai:bindings_admin:${roleId}`, TTL_AI, async () => {
    const rows = await db.query(`
      SELECT rm.id as binding_id, rm.priority, rm.weight, rm.enabled as rm_enabled, rm.sort_order,
        m.id as model_uuid, m.model_id, m.name, m.context_window, m.max_output, m.modalities,
        p.name as provider_name, p.format as provider_format
      FROM ai_role_models rm
      JOIN ai_models m ON m.id = rm.model_id
      JOIN ai_providers p ON p.id = m.provider_id
      WHERE rm.role_id = ?
      ORDER BY rm.sort_order
    `, [roleId]);
    return rows.map((r) => ({
      bindingId: r.binding_id,
      modelId: r.model_uuid,
      modelIdStr: r.model_id,
      name: r.name,
      contextWindow: r.context_window,
      maxOutput: r.max_output,
      modalities: parseModalities(r.modalities),
      priority: r.priority,
      weight: r.weight,
      enabled: !!r.rm_enabled,
      sortOrder: r.sort_order,
      providerName: r.provider_name,
      providerFormat: r.provider_format,
    }));
  });
}

async function hasEnabledProvider() {
  return redis.getOrSet('ai:has_enabled', TTL_HAS_ENABLED, async () => {
    const row = await db.getOne(`SELECT COUNT(*) as c FROM ai_providers WHERE enabled = 1 AND api_key != ''`);
    return row ? row.c > 0 : false;
  });
}

/**
 * 失效全部 AI 配置缓存（delByPrefix 'ai:*'）。
 * 由 aiRoutes.js 在任何 AI 配置写操作（provider/model/role/binding 增删改）成功后调用。
 */
async function invalidateAiConfigCache() {
  return redis.delByPrefix('ai:*');
}

module.exports = {
  VALID_FORMATS,
  VALID_STRATEGIES,
  maskKey,
  parseModalities,
  // providers
  listProviders,
  getProvider,
  providerModelCount,
  // models
  listModels,
  getModel,
  // roles
  listRoles,
  getRoleById,
  getRoleByKey,
  getRoleBindings,
  getRoleBindingsAdmin,
  // misc
  hasEnabledProvider,
  invalidateAiConfigCache,
};
