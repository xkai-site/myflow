import assert from 'node:assert/strict';
import test from 'node:test';
import { retryMinutes, stillCurrent, unpublished } from './retry-plugin-release.mjs';

const plugin = 'pi-skill-tools';
const allocation = {
  annotation_level: 'failure',
  message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
};
const capacity = { annotation_level: 'notice', message: 'Due to capacity constraints, jobs may be delayed.' };
const annotations = () => [allocation, capacity];

function batch(attempt) {
  return [
    { name: 'test / pi-skill-tools (windows-2025)', conclusion: 'success' },
    { name: 'test / pi-skill-tools (ubuntu-24.04)', conclusion: 'success' },
    { name: 'test / pi-skill-tools (macos-15)', conclusion: 'cancelled', runner_name: '', steps: [] },
    { name: 'publish', conclusion: 'skipped', steps: [] },
  ].map((job, index) => ({ ...job, id: attempt * 10 + index, run_attempt: attempt }));
}

test('delay retries by 5 then 15 minutes and count manual attempts toward the limit', () => {
  const jobs = batch(1);
  assert.equal(retryMinutes(1, plugin, jobs, annotations), 5);
  jobs.push(...batch(2));
  assert.equal(retryMinutes(2, plugin, jobs, annotations), 15);
  jobs.push(...batch(3));
  assert.equal(retryMinutes(3, plugin, jobs, annotations), 0);
});

test('every blocked platform needs explicit allocation evidence, not just a cancellation or capacity notice', () => {
  const jobs = batch(1);
  jobs[1] = { ...jobs[1], conclusion: 'failure', steps: [] };
  assert.equal(retryMinutes(1, plugin, jobs, annotations), 5);
  assert.equal(retryMinutes(1, plugin, jobs, id => id === 12 ? [capacity] : annotations()), 0);
  assert.equal(retryMinutes(1, plugin, jobs, () => [allocation, { ...allocation, message: 'Other failure' }]), 0);
  jobs[1].runner_name = 'GitHub Actions 123';
  assert.equal(retryMinutes(1, plugin, jobs, annotations), 0);
});

test('never retry an incomplete matrix, a test error, or a release that already entered publish', () => {
  const jobs = [...batch(1), ...batch(2)];
  assert.equal(retryMinutes(2, plugin, jobs.slice(1), annotations), 0);
  assert.equal(retryMinutes(2, 'pi-notification', jobs, annotations), 0);
  jobs[2].steps = [{ name: 'Run plugin tests', conclusion: 'failure' }];
  assert.equal(retryMinutes(2, plugin, jobs, annotations), 0);
  jobs[2].steps = [];
  jobs[3].conclusion = 'failure';
  assert.equal(retryMinutes(2, plugin, jobs, annotations), 0);
});

test('distribution must be empty or have main at a strictly older latest tag', () => {
  const refs = 'abc\trefs/tags/v0.9.0\ndef\trefs/tags/v0.8.0\nabc\trefs/heads/main';
  assert.ok(unpublished('v0.1.0', ''));
  assert.ok(unpublished('v0.10.0', refs));
  assert.ok(!unpublished('v0.9.0', refs));
  assert.ok(!unpublished('v0.8.0', refs));
  assert.ok(!unpublished('v0.10.0', refs.replace('abc\trefs/heads', 'xyz\trefs/heads')));
  assert.ok(!unpublished('v0.10.0', 'abc\trefs/heads/main'));
  assert.ok(!unpublished('v0.10.0', 'abc\trefs/tags/v0.9.0'));
});

test('pin the original run and the independently verified main, not necessarily the same commit', () => {
  const run = { id: 42, display_title: 'Release pi-skill-tools from main', head_sha: 'abc', run_attempt: 1 };
  const current = { ...run, status: 'completed', conclusion: 'failure' };
  const releases = [{ ...run, id: 43, display_title: 'Release pi-notification from main' }, run];
  const checkedMain = 'newer-but-equivalent';
  const main = { sha: checkedMain };
  const get = path => {
    if (path === 'actions/runs/42') return current;
    if (path === 'git/ref/heads/main') return { object: main };
    assert.match(path, /^actions\/workflows\/release-plugin\.yml\/runs\?/);
    return { workflow_runs: releases };
  };
  const eligible = () => stillCurrent(run, checkedMain, get);
  assert.ok(eligible());
  current.head_sha = checkedMain;
  assert.ok(!eligible());
  current.head_sha = run.head_sha;
  current.run_attempt++;
  assert.ok(!eligible());
  current.run_attempt--;
  current.conclusion = 'cancelled';
  assert.ok(!eligible());
  current.conclusion = 'failure';
  main.sha = 'changed-after-check';
  assert.ok(!eligible());
  main.sha = checkedMain;
  releases.unshift({ ...run, id: 44 });
  assert.ok(!eligible());
});
