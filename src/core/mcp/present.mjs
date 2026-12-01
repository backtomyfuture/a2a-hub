// 线程 / 任务 / 协作流的只读视图与脱敏。MCP 与 HTTP GET /api/v1/threads/:id 共用此唯一出口。

export function readerActorId(ctx) {
  if (ctx.actorKind === "agent") return String(ctx.agentId || "");
  if (ctx.agentId && ctx.agentId !== "owner") return String(ctx.agentId);
  return "owner";
}

export function tagTaskMine(task, actorId) {
  if (!task || typeof task !== "object") return task;
  const fromNode = task.from_node || "";
  return { ...task, from_node: fromNode, mine: fromNode === actorId };
}

export function annotateThreadView(thread, actorId, { includeMessages = true, actor = null } = {}) {
  const tasks = (thread.tasks || []).map((task) => {
    const tagged = tagTaskMine(task, actorId);
    if (includeMessages) return tagged;
    const copy = { ...tagged };
    delete copy.messages;
    return copy;
  });
  const origin = thread.from_node || tasks.find((t) => t.from_node)?.from_node || "";
  let recent = origin;
  let recentAt = -1;
  for (const task of tasks) {
    const stamp = Number(task.updated_at || task.created_at || 0);
    if (task.from_node && stamp >= recentAt) {
      recentAt = stamp;
      recent = task.from_node;
    }
  }
  const fromNode = origin || recent || "";
  return presentThreadForReader({
    ...thread,
    from_node: fromNode,
    mine: fromNode === actorId,
    ...(tasks.length || Array.isArray(thread.tasks) ? { tasks } : {}),
  }, actor);
}

// 协作流全文只给机主和该 run 的发起方。其他总管走线程只读时只留进度摘要，
// 与 a2a_get_task 的 workflow_run、以及 a2a_get_workflow 的 from_node 限制对齐。
export function presentThreadForReader(thread, actor) {
  if (!thread || typeof thread !== "object") return thread;
  const canSeeFull = (run) => {
    if (!run) return true;
    if (actor?.kind === "owner") return true;
    if ((actor?.kind === "agent" || actor?.kind === "controller") && run.from_node === actor.id) return true;
    return false;
  };
  const next = { ...thread };
  if (Object.prototype.hasOwnProperty.call(thread, "workflow_run")) {
    next.workflow_run = !thread.workflow_run || canSeeFull(thread.workflow_run)
      ? thread.workflow_run
      : summarizeWorkflowRun(thread.workflow_run);
  }
  if (Array.isArray(thread.workflow_runs)) {
    next.workflow_runs = thread.workflow_runs.map((run) => (
      canSeeFull(run) ? run : summarizeWorkflowRun(run)
    ));
  }
  return next;
}

export function collectTaskAttachments(task) {
  const input = Array.isArray(task?.attachments) ? task.attachments : [];
  const receipt = Array.isArray(task?.receipt?.attachments) ? task.receipt.attachments : [];
  return [...input, ...receipt];
}

export function summarizeWorkflowRun(run) {
  if (!run) return null;
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const idx = Number(run.current_step_index ?? 0);
  const current = steps[idx] || null;
  return {
    id: run.id,
    context_id: run.context_id,
    status: run.status,
    playbook_id: run.playbook_id ?? null,
    playbook_name: run.playbook_name || "",
    from_node: run.from_node || "",
    title: run.title || "",
    current_step_index: idx,
    total_steps: steps.length,
    current_step_name: current?.name || "",
    final_summary: run.final_summary ? String(run.final_summary).slice(0, 800) : "",
  };
}
