// 共享 HTTP / 领域异常构造器，避免各核心服务重复定义 makeError* 辅助函数。

export function makeHttpError(message, statusCode = 400, code = "bad_request", extra = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(err, extra);
  }
  return err;
}
