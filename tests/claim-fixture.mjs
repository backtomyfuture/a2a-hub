// 仅用于独立的执行器测试。真实 HTTP 与进程内客户端由集成测试覆盖。
export function verifiedClaim(id) {
  const serverNow = Date.now();
  return {
    ok: true,
    verify_only: true,
    server_now: serverNow,
    task: { id, state: "working", lease_until: serverNow + 120_000 },
  };
}
