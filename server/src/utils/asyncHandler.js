// Express 4 不会自动捕获 async 处理函数返回的 Promise 拒绝：
// 一旦路由内 await 抛错（数据库抖动、上游异常等），请求会永久挂起。
// 统一用本包装器把异常转交给全局错误处理中间件。
function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

module.exports = asyncHandler;
