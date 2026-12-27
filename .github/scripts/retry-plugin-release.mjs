import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { fetchMain, releaseInputsMatch } from './check-release-inputs.mjs';

const allocationFailure = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const platforms = ['windows-2025', 'ubuntu-24.04', 'macos-15'];
const version = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function notAllocated(job, annotations) {
  if (!['failure', 'cancelled'].includes(job.conclusion) || job.runner_name || job.steps.length) return false;
  const failures = annotations(job.id).filter(note => note.annotation_level === 'failure');
  return failures.length > 0 && failures.every(note => note.message === allocationFailure);
}

// --failed 会重新运行依赖作业，包括 publish。只允许此前每次都卡在分配运行器的发布。
export function retryMinutes(attempt, plugin, jobs, annotations) {
  const delay = [0, 5, 15][attempt];
  if (!delay || jobs.length !== attempt * (platforms.length + 1)) return 0;
  for (let n = 1; n <= attempt; n++) {
    const batch = jobs.filter(job => job.run_attempt === n);
    const publish = batch.find(job => job.name === 'publish');
    if (publish?.conclusion !== 'skipped' || publish.steps.length) return 0;
    let blocked = false;
    for (const os of platforms) {
      const job = batch.find(job => job.name === `test / ${plugin} (${os})`);
      if (!job) return 0;
      if (job.conclusion === 'success') continue;
      if (!notAllocated(job, annotations)) return 0;
      blocked = true;
    }
    if (!blocked) return 0;
  }
  return delay;
}

// 与发布工作流一样，按版本倒序读取轻量标签。首次发布允许空仓库。
export function unpublished(tag, refs) {
  if (!version.test(tag)) return false;
  if (!refs) return true;
  const entries = refs.split('\n').map(line => line.split('\t'));
  const main = entries.find(([, ref]) => ref === 'refs/heads/main');
  const latest = entries.find(([, ref]) => ref.startsWith('refs/tags/v'));
  if (!main || !latest || main[0] !== latest[0]) return false;
  const current = latest[1].slice('refs/tags/'.length);
  return version.test(current) && current.localeCompare(tag, 'en', { numeric: true }) < 0;
}

function command(program, ...args) {
  return execFileSync(program, args, { encoding: 'utf8' }).trim();
}

function api(path) {
  return JSON.parse(command('gh', 'api', `repos/${process.env.GITHUB_REPOSITORY}/${path}`));
}

// 等待期间可能已有人工重试、更新的发布请求或新的 main 提交。
export function stillCurrent(run, checkedMain, get) {
  const releases = get('actions/workflows/release-plugin.yml/runs?branch=main&event=workflow_dispatch');
  const latest = releases.workflow_runs.find(item => item.display_title === run.display_title);
  if (latest?.id !== run.id || get('git/ref/heads/main').object.sha !== checkedMain) return false;
  const current = get(`actions/runs/${run.id}`);
  return current.run_attempt === run.run_attempt && current.head_sha === run.head_sha &&
    current.status === 'completed' && current.conclusion === 'failure';
}

async function retry(run) {
  const plugin = /^Release (pi-(?:[a-z0-9]+-)*[a-z0-9]+) from main$/.exec(run.display_title)?.[1];
  if (!plugin) throw new Error('Unexpected release title');
  const history = api(`actions/runs/${run.id}/jobs?filter=all&per_page=100`);
  const minutes = retryMinutes(run.run_attempt, plugin, history.jobs, id => api(`check-runs/${id}/annotations`));
  if (!minutes) return console.log('Not an isolated hosted runner allocation failure. No retry.');

  if (!releaseInputsMatch(plugin, run.head_sha, process.env.GITHUB_SHA)) {
    return console.log('Original release inputs no longer match main. No retry.');
  }
  console.log(`Waiting ${minutes} minutes before retrying failed jobs: ${run.html_url}`);
  await wait(minutes * 60_000);
  const main = fetchMain();
  if (!releaseInputsMatch(plugin, run.head_sha, main)) {
    return console.log('Release inputs changed during backoff. No retry.');
  }
  const manifest = JSON.parse(command('git', 'show', `${run.head_sha}:work/scripts/pi/${plugin}/package.json`));
  const url = `https://github.com/${process.env.GITHUB_REPOSITORY_OWNER}/${plugin}.git`;
  const refs = command('git', 'ls-remote', '--refs', '--sort=-v:refname', url, 'refs/heads/main', 'refs/tags/v*');
  if (manifest.name !== plugin || !unpublished(`v${manifest.version}`, refs)) {
    throw new Error('Cannot confirm an unpublished version. Check distribution main and tags.');
  }
  if (!stillCurrent(run, main, api)) return console.log('Release superseded or already retried. No retry.');
  command('gh', 'run', 'rerun', String(run.id), '--failed');
  console.log(`Requested attempt ${run.run_attempt + 1}: ${run.html_url}`);
}

if (import.meta.main) {
  const { workflow_run } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  await retry(workflow_run);
}
