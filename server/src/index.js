const http = require('http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require("cookie-parser");
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const config = require('./config');
const db = require('./db');
const redis = require('./redis');
const aiConfig = require('./services/aiConfigService');
const { setupMatchSockets } = require('./sockets/matchSocket');

const app = express();
app.set('trust proxy', 1);

// 全局兜底：未捕获的 Promise 拒绝与异常只记录日志，不杀死进程（服务可用性优先）
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.stack || reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.stack || err.message);
});

// CORS 来源校验：禁止使用通配符或空值
if (!config.clientOrigin || config.clientOrigin === '*') {
  console.warn('[turtle-soup] WARNING: CLIENT_ORIGIN 未配置或为 "*"，请显式指定允许的前端来源');
}

const server = http.createServer(app);
// 端口占用等监听错误必须退出，否则进程会存活但不再提供服务
server.on('error', (err) => {
  console.error('[turtle-soup] HTTP server error:', err.message);
  process.exit(1);
});
const io = new Server(server, {
  cors: { origin: config.clientOrigin, methods: ['GET', 'POST'] },
});

// 说明：页面大量使用内联 <script> 与内联事件处理器（onclick 等），
// 若 CSP 不允许 'unsafe-inline'，由 Node 直接托管静态文件时整站脚本都会被浏览器拦截。
// 因此这里显式放行内联脚本；其余来源仍限制为 CDN 白名单。
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://unpkg.com', 'https://cdn.socket.io'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      connectSrc: ["'self'", 'ws:', 'wss:'],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));

app.use(cors({ origin: config.clientOrigin }));
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  // 对局页每秒轮询一次状态，匹配页同样每秒轮询；100 次/分钟会让正常对局被限流。
  // 这里放宽到 1200 次/分钟（约 20 次/秒），敏感接口另有独立限流。
  max: 1200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '请求过于频繁，请稍后再试' },
});
app.use('/api', apiLimiter);

// 健康检查
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), redis: redis.isAvailable() });
});


// 静态文件服务（前端页面）
const fs = require('fs');
const path = require('path');
const publicDir = path.join(__dirname, '..', '..', 'public');
app.use(express.static(publicDir));

// 路由（必须在页面回退之前注册，否则 /api 请求会被回退逻辑截获）
app.use('/api', require('./routes/userRoutes'));
app.use("/api", require("./routes/matchRoutes"));
app.use("/api", require("./routes/gamePollRoutes"));
app.use('/api', require('./routes/puzzleRoutes'));
app.use('/api', require('./routes/adminRoutes'));
app.use('/api', require('./routes/aiRoutes'));

// 未匹配的 /api 请求统一返回 JSON 404（否则会落到 Express 默认 HTML 错误页，前端 res.json() 解析为空对象）
app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在' });
});

// 页面回退：
// 1) /admin-dashboard 这类无扩展名路径优先映射到同名 .html（与 .htaccess 行为一致）
// 2) 其余页面路径回退到 index.html
app.get(/.*/, (req, res, next) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) return next();
  if (path.extname(req.path)) return next();

  let decoded = req.path;
  try { decoded = decodeURIComponent(req.path); } catch (_) { /* 非法编码按原样处理 */ }
  const relative = path.normalize(decoded).replace(/^([/\\])+/, '');
  const candidate = path.resolve(publicDir, relative + '.html');
  if (candidate.startsWith(publicDir + path.sep) && fs.existsSync(candidate)) {
    return res.sendFile(candidate);
  }
  return res.sendFile(path.join(publicDir, 'index.html'));
});

// Socket.IO
setupMatchSockets(io);

// 全局错误处理中间件：必须放在所有路由之后，避免泄漏错误堆栈
app.use((err, req, res, next) => {
  // body-parser 抛出的客户端错误要保留原状态码：
  // 之前统一按 500 返回，前端只能看到「服务器内部错误」，排查时误以为后端崩了。
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError || err.status === 400)) {
    return res.status(400).json({ error: '请求体不是合法的 JSON' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: '请求体过大' });
  }
  console.error('[unhandled error]', err.message);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: '服务器内部错误' });
});

// 端口占用探测：bind 成功后立刻关闭，真正的 listen 由 server 负责
function assertPortFree() {
  return new Promise((resolve, reject) => {
    const probe = require('net').createServer();
    probe.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[turtle-soup] 端口 ${config.port} 已被占用，启动中止`);
        process.exit(1);
      }
      // 其他错误（如 EACCES）不阻断，交给 server.listen 正式报错
      resolve();
    });
    probe.once('listening', () => probe.close(() => resolve()));
    probe.listen(config.port);
  });
}

// 异步启动：先初始化数据库 schema，再正常监听端口
async function boot() {
  // 先做一次端口可用性探测：若端口已被占用，希望立刻失败退出，
  // 而不是等 initSchema（含多次 DDL 迁移）跑完才在 listen 处报 EADDRINUSE，
  // 期间该进程仍持有 MySQL 连接池、进程信号处理器等资源，排障时容易误判。
  await assertPortFree();
  await db.initSchema();
  // 初始化 Redis（可选；失败时降级直查 DB，不阻断启动）
  redis.init();
  // 若已配置 Redis，启用 Socket.IO Redis 适配器以支持多实例水平扩展
  if (process.env.REDIS_URL || process.env.REDIS_HOST) {
    try {
      const pubClient = redis.createClient('pub');
      const subClient = redis.createClient('sub');
      await Promise.all([pubClient.connect(), subClient.connect()]);
      io.adapter(createAdapter(pubClient, subClient));
      console.log('[turtle-soup] Socket.IO Redis adapter 已启用');
    } catch (err) {
      console.warn('[turtle-soup] Socket.IO Redis adapter 启用失败，回退到内存适配器:', err.message);
    }
  }
  server.listen(config.port, () => {
    console.log(`[turtle-soup] Server running on port ${config.port}`);
    console.log(`[turtle-soup] CORS origin: ${config.clientOrigin}`);
    console.log(`[turtle-soup] Socket.IO ready`);
    console.log(`[turtle-soup] Redis: ${redis.isAvailable() ? 'ready' : 'degraded (直查 DB)'}`);
  });
  if (!(await aiConfig.hasEnabledProvider())) {
    console.warn('[turtle-soup] WARNING: 未配置任何启用的 AI 供应商，AI 角色将走降级逻辑（请在管理后台「AI 配置」页面维护）');
  }
}

boot().catch((err) => {
  console.error('[turtle-soup] 启动失败:', err.message);
  process.exit(1);
});
