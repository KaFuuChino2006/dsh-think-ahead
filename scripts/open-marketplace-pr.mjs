#!/usr/bin/env node
// 仓库满足插件市场的 24 小时最低年龄要求后，自动提交 awesome-dsh-plugin 收录 PR。
// 需要本机已登录 `gh` CLI。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const SOURCE_REPO = 'KaFuuChino2006/dsh-think-ahead';
const UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin';
const FORK_OWNER = 'KaFuuChino2006';
const FORK_REPO = `${FORK_OWNER}/awesome-dsh-plugin`;
const BRANCH = `update-dsh-think-ahead-v${VERSION}`;
const ENTRY_PATH = 'data/plugins/KaFuuChino2006__dsh-think-ahead.yml';
const ENTRY_FILE = path.join(ROOT, 'marketplace', 'KaFuuChino2006__dsh-think-ahead.yml');
const MIN_AGE_MS = 24 * 60 * 60 * 1000;

function gh(args, { json = false } = {}) {
  const out = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return json ? JSON.parse(out) : out.trim();
}

const info = gh(['api', `repos/${SOURCE_REPO}`], { json: true });
const createdAt = Date.parse(info.created_at);
const age = Date.now() - createdAt;
if (age < MIN_AGE_MS) {
  const opensAt = new Date(createdAt + MIN_AGE_MS);
  const hours = ((MIN_AGE_MS - age) / 3_600_000).toFixed(1);
  console.error(`awesome-dsh-plugin 要求仓库创建至少满 24 小时。`);
  console.error(`${SOURCE_REPO} 创建于 ${new Date(createdAt).toISOString()}。`);
  console.error(`请在 ${opensAt.toISOString()}（${opensAt.toLocaleString()}）之后重试；还剩约 ${hours} 小时。`);
  process.exit(2);
}

const TITLE = `更新 KaFuuChino2006/dsh-think-ahead 至 v${VERSION}`;
// 不限定分支名：旧版本使用的分支也可能已有同一版本号的待审核 PR。
const openPrs = gh(['pr', 'list', '--repo', UPSTREAM, '--author', FORK_OWNER, '--state', 'open', '--limit', '100', '--json', 'number,url,title'], { json: true });
const existing = openPrs.filter((pr) => pr.title === TITLE);
if (existing.length) {
  console.log(`已存在待审核的 PR：${existing[0].url}`);
  process.exit(0);
}

const fork = gh(['api', `repos/${FORK_REPO}`], { json: true });
if (!fork.fork || fork.parent?.full_name !== UPSTREAM) {
  throw new Error(`${FORK_REPO} 必须是 ${UPSTREAM} 的 fork`);
}

const baseSha = gh(['api', `repos/${UPSTREAM}/branches/main`, '--jq', '.commit.sha']);
let branchExists = false;
try {
  gh(['api', `repos/${FORK_REPO}/git/ref/heads/${BRANCH}`], { json: true });
  branchExists = true;
} catch {
  // 分支不存在时，从最新的 upstream main 创建。
}
if (branchExists) {
  // 重试时重建分支，确保它始终基于最新的 upstream main，不携带旧提交。
  gh(['api', '--method', 'DELETE', `repos/${FORK_REPO}/git/refs/heads/${BRANCH}`]);
}
gh(['api', '--method', 'POST', `repos/${FORK_REPO}/git/refs`, '-f', `ref=refs/heads/${BRANCH}`, '-f', `sha=${baseSha}`]);

const content = fs.readFileSync(ENTRY_FILE, 'utf8');
const encoded = Buffer.from(content, 'utf8').toString('base64');
let entrySha = '';
try {
  const oldEntry = gh(['api', `repos/${FORK_REPO}/contents/${ENTRY_PATH}?ref=${BRANCH}`], { json: true });
  entrySha = oldEntry.sha || '';
} catch {
  // 上游还没有收录条目，正常新增即可。
}
const putArgs = [
  'api', '--method', 'PUT', `repos/${FORK_REPO}/contents/${ENTRY_PATH}`,
  '-f', `message=更新 KaFuuChino2006/dsh-think-ahead 至 v${VERSION}`,
  '-f', `content=${encoded}`,
  '-f', `branch=${BRANCH}`,
];
if (entrySha) putArgs.push('-f', `sha=${entrySha}`);
gh(putArgs);

const body = [
  `更新 **Think Ahead（先想一步）** 收录条目至 v${VERSION}：在 DeepSeek Harness 聊天输入框内联提示下一句候选。`,
  '',
  '- 仓库：https://github.com/KaFuuChino2006/dsh-think-ahead',
  `- 发布包：https://github.com/KaFuuChino2006/dsh-think-ahead/releases/tag/v${VERSION}`,
  '- 已在 DeepSeek Harness 0.4.1-alpha.2（Windows，Web GUI）实测验证，兼容 0.4.x 新会话快照并保留 0.3.x 旧结构支持，25 项自动化测试全部通过。',
  '- 每次生成候选都会额外消耗模型 token，已在条目和中文 README 中重点说明。',
  '- 本 PR 仅更新插件商店中的上述单个收录条目 YAML 文件。',
].join('\n');

const pr = gh([
  'api', '--method', 'POST', `repos/${UPSTREAM}/pulls`,
  '-f', `title=${TITLE}`,
  '-f', `head=${FORK_OWNER}:${BRANCH}`,
  '-f', 'base=main',
  '-f', `body=${body}`,
], { json: true });
console.log(`已提交插件市场 PR：${pr.html_url}`);
