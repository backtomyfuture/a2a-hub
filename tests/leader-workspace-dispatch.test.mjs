import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateAgentWorkspaceDispatch, publicAgentWorkspaceCapabilities, safeAgentWorkspaces } from '../src/core/capabilities.mjs';
import { startHubRuntime } from '../src/core/hub-runtime.mjs';

const agent = (workspaces, metadata = {}) => ({ id: 'computer', name: 'computer', enabled: true, workspaces, metadata });

test('工作区派前校验：省略时不强制也不自动塞入，显式传入时校验合法性与白名单', () => {
  assert.equal(validateAgentWorkspaceDispatch(agent(['alpha'])), '');
  assert.equal(validateAgentWorkspaceDispatch(agent(['alpha', 'beta'])), '');
  assert.equal(validateAgentWorkspaceDispatch(agent(['alpha', 'beta']), { workspace: 'beta' }), 'beta');
  assert.equal(validateAgentWorkspaceDispatch(agent([])), '');
  assert.throws(() => validateAgentWorkspaceDispatch(agent(['alpha']), { workspace: 'beta' }), (e) => e.code === 'invalid_workspace');
  assert.deepEqual(safeAgentWorkspaces(agent(['/secret/path', '../unsafe', 'alpha'])), ['alpha']);
  assert.deepEqual(publicAgentWorkspaceCapabilities(agent([], { grant_controlled: true, secret: '/secret' })), {});
});

test('扇出支持省略工作区且幂等重放保留原结果，无效显式工作区整批回滚', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leader-workspace-'));
  const rt = await startHubRuntime({ configDir: dir, listen: '127.0.0.1:0', env: { AH_API_TOKEN: 'test' }, withDeviceDaemon: false });
  try {
    for (const id of ['one', 'two']) rt.store.createAgent({ id, name: id });
    const originalGetAgent = rt.store.getAgent.bind(rt.store);
    rt.store.getAgent = (id) => {
      const value = originalGetAgent(id);
      if (!value || !['one', 'two'].includes(id)) return value;
      return { ...value, workspaces: id === 'one' ? ['alpha'] : ['beta'] };
    };
    const request = { to: ['one', 'two'], title: 'test', idempotencyKey: 'once' };
    const first = rt.taskService.dispatchTasks(request);
    assert.deepEqual(first.tasks.map((t) => t.workspace), ['', '']);
    const repeated = rt.taskService.dispatchTasks(request);
    assert.deepEqual(repeated.tasks.map((t) => t.id), first.tasks.map((t) => t.id));
    assert.throws(() => rt.taskService.dispatchTasks({ to: ['one', 'two'], workspace: 'alpha', title: 'rollback' }), (e) => e.code === 'invalid_workspace');
    assert.equal(rt.store.stmt("SELECT count(*) AS n FROM tasks WHERE title = 'rollback'").get().n, 0);
  } finally { await rt.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
