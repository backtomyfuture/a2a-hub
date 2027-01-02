import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateAgentWorkspaceDispatch, publicAgentWorkspaceCapabilities, safeAgentWorkspaces } from '../src/core/capabilities.mjs';
import { startHubRuntime } from '../src/core/hub-runtime.mjs';

const agent = (workspaces, metadata = { grant_controlled: true }) => ({ id: 'computer', name: 'computer', enabled: true, workspaces, metadata });

test('受控目标按授权工作区数量选择并拒绝不安全输入', () => {
  assert.equal(validateAgentWorkspaceDispatch(agent(['alpha'])), 'alpha');
  assert.equal(validateAgentWorkspaceDispatch(agent(['alpha', 'beta']), { workspace: 'beta' }), 'beta');
  assert.throws(() => validateAgentWorkspaceDispatch(agent(['alpha', 'beta'])), (e) => e.code === 'workspace_required' && e.available_workspaces.join() === 'alpha,beta');
  assert.throws(() => validateAgentWorkspaceDispatch(agent([])), (e) => e.code === 'workspace_unavailable');
  assert.throws(() => validateAgentWorkspaceDispatch(agent(['alpha'], { grant_unavailable: true }), { workspace: 'alpha' }), (e) => e.code === 'grant_unavailable');
  assert.throws(() => validateAgentWorkspaceDispatch(agent(['alpha']), { workspace: 'beta' }), (e) => e.code === 'invalid_workspace');
  assert.equal(validateAgentWorkspaceDispatch(agent([], {})), '');
  assert.deepEqual(safeAgentWorkspaces(agent(['/secret/path', '../unsafe', 'alpha'])), ['alpha']);
  assert.deepEqual(publicAgentWorkspaceCapabilities(agent([], { grant_controlled: true, grant_mode: '/secret', grant_access_level: 'read-only', secret: '/secret' })), { grant_controlled: true, workspace_required: true, grant_access_level: 'read-only' });
});

test('扇出按目标落盘工作区，幂等重放保留原结果，失败事务不产生任务', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leader-workspace-'));
  const rt = await startHubRuntime({ configDir: dir, listen: '127.0.0.1:0', env: { AH_API_TOKEN: 'test' }, withDeviceDaemon: false });
  try {
    for (const id of ['one', 'two']) rt.store.createAgent({ id, name: id });
    const originalGetAgent = rt.store.getAgent.bind(rt.store);
    let second = ['beta'];
    rt.store.getAgent = (id) => {
      const value = originalGetAgent(id);
      if (!value || !['one', 'two'].includes(id)) return value;
      return { ...value, metadata: { grant_controlled: true }, workspaces: id === 'one' ? ['alpha'] : second };
    };
    const request = { to: ['one', 'two'], title: 'test', idempotencyKey: 'once' };
    const first = rt.taskService.dispatchTasks(request);
    assert.deepEqual(first.tasks.map((t) => t.workspace), ['alpha', 'beta']);
    second = ['new', 'other'];
    const repeated = rt.taskService.dispatchTasks(request);
    assert.deepEqual(repeated.tasks.map((t) => t.id), first.tasks.map((t) => t.id));
    assert.throws(() => rt.taskService.dispatchTasks({ to: ['one', 'two'], title: 'rollback' }), (e) => e.code === 'workspace_required');
    assert.equal(rt.store.stmt("SELECT count(*) AS n FROM tasks WHERE title = 'rollback'").get().n, 0);
  } finally { await rt.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
