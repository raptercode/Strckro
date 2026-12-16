import test from 'node:test';
import assert from 'node:assert/strict';
import { projectDeploymentProgress } from '../src/project-view.mjs';

test('project progress summaries never expose messages, logs or failure details', async () => {
  const jobs = [
    { id: 'old', projectSlug: 'one', status: 'failed' },
    { id: 'other', projectSlug: 'two', status: 'running' },
    { id: 'new', projectSlug: 'one', status: 'running', failureLog: 'private', events: [{ phase: 'build', status: 'started', at: 'now', message: 'secret' }] }
  ];
  const progress = projectDeploymentProgress(jobs, 'one');
  assert.equal(progress.id, 'new');
  assert.equal(progress.phase, 'build');
  assert.deepEqual(Object.keys(progress).sort(), ['id', 'phase', 'phaseStatus', 'status', 'updatedAt']);
  assert.equal(projectDeploymentProgress(jobs, 'missing'), null);
});
