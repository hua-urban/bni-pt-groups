'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const scriptPath = path.resolve(__dirname, '..', '.github', 'scripts', 'reconcile-roster.js');
const notificationTokenSentinel = 'test-only-notify-token';

const runner = String.raw`
const scriptPath = process.argv[1];
const realSetTimeout = global.setTimeout;
global.setTimeout = (callback, delay, ...args) =>
  realSetTimeout(callback, [3000, 8000, 20000].includes(delay) ? 0 : delay, ...args);

process.env.PT_GAS_URL = 'https://fixture.invalid/pt';
process.env.PORTAL_URL = 'https://fixture.invalid/portal';
process.env.TRAINING_URL = 'https://fixture.invalid/training';
process.env.ETEAM_URL = 'https://fixture.invalid/eteam';
process.env.NOTIFY_URL = 'https://fixture.invalid/notify';
process.env.NOTIFY_TOKEN = 'test-only-notify-token';

const failedEndpoint = process.env.TEST_FAIL_ENDPOINT;
const createMismatch = process.env.TEST_CREATE_MISMATCH === '1';
const swapMember = process.env.TEST_SWAP_MEMBER === '1';
const notifyMode = process.env.TEST_NOTIFY_MODE || 'ok';
let failedAttempts = 0;
let notificationText = '';
let beatSummary = '';
const response = (body) => ({ ok: true, status: 200, text: async () => body });

global.fetch = async (input) => {
  const url = new URL(String(input));
  const endpoint = url.pathname.slice(1);
  if (endpoint === failedEndpoint) {
    failedAttempts += 1;
    throw new Error('The operation was aborted due to timeout');
  }
  if (endpoint === 'pt') {
    return response(JSON.stringify({ ok: true, members: swapMember
      ? [{ name: '王小明' }, { name: '陳大華' }]
      : [{ name: 'Demo' }] }));
  }
  if (endpoint === 'portal') {
    if (swapMember) return response('<tr data-n="王小明"><tr data-n="陳大華"><div data-n="林新人">');
    return response(createMismatch
      ? '<tr data-n="Demo"><tr data-n="Extra">'
      : '<tr data-n="Demo">');
  }
  if (endpoint === 'training') {
    return response(JSON.stringify({ names: swapMember ? ['王小明', '林新人'] : ['Demo'] }));
  }
  if (endpoint === 'eteam') {
    return response(swapMember
      ? 'const BRANCH_ROSTER = [\n ["王小明", "專業", ["A"]]\n];'
      : 'const BRANCH_ROSTER = [\n ["Demo", "專業", ["A"]]\n];');
  }
  if (endpoint === 'notify') {
    if (notifyMode === 'throw') throw new Error('network down');
    if (notifyMode === 'http500' && url.searchParams.get('admin') === 'notify') {
      return { ok: false, status: 500, text: async () => 'boom' };
    }
    // 只記真正的通知；之後的 admin=recon 心跳不帶 text，不能把通知內容蓋掉。
    if (url.searchParams.get('admin') === 'notify') notificationText = url.searchParams.get('text') || '';
    if (url.searchParams.get('admin') === 'recon') beatSummary = url.searchParams.get('summary') || '';
    return response(JSON.stringify({ ok: true, reason: 'sent' }));
  }
  throw new Error('Unexpected fixture endpoint');
};

process.on('beforeExit', () => {
  process.stdout.write(
    'TEST_EXIT=' + (process.exitCode ?? 0) +
    ' TEST_FAILED_ATTEMPTS=' + failedAttempts +
    ' TEST_NO_STALE_CACHE=' + notificationText.includes('本次未使用快取資料代替最新回應') +
    ' TEST_TOKEN_IN_MESSAGE=' + notificationText.includes(process.env.NOTIFY_TOKEN) + '\n'
  );
  process.stdout.write('TEST_NOTIFICATION=' + JSON.stringify(notificationText) + '\n');
});
// 全部一致時腳本直接 process.exit(0)，不會經過 beforeExit，心跳內容改在 exit 時輸出。
process.on('exit', () => {
  process.stdout.write('TEST_BEAT=' + JSON.stringify(beatSummary) + '\n');
});

require(scriptPath);
`;

function runReconciliation(failingEndpoint, createMismatch = false, swapMember = false, notifyMode = 'ok') {
  const result = spawnSync(process.execPath, ['-e', runner, scriptPath], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...process.env,
      TEST_FAIL_ENDPOINT: failingEndpoint,
      TEST_CREATE_MISMATCH: createMismatch ? '1' : '0',
      TEST_SWAP_MEMBER: swapMember ? '1' : '0',
      TEST_NOTIFY_MODE: notifyMode,
    },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('an unavailable baseline sends a safe warning and fails the process', () => {
  const result = runReconciliation('pt');

  assert.match(result.stdout, /PowerTeam 組別管理：查不到/);
  assert.match(result.stdout, /連續 4 次失敗/);
  assert.match(result.stdout, /TEST_EXIT=1 TEST_FAILED_ATTEMPTS=4 TEST_NO_STALE_CACHE=true TEST_TOKEN_IN_MESSAGE=false/);
  assert.doesNotMatch(result.stdout, new RegExp(notificationTokenSentinel));
  assert.equal(result.status, 1, 'an unavailable baseline must not make the workflow green');
});

test('an unavailable secondary endpoint also fails an incomplete reconciliation', () => {
  const result = runReconciliation('portal');

  assert.match(result.stdout, /對外夥伴入口頁：查不到/);
  assert.match(result.stdout, /TEST_EXIT=1 TEST_FAILED_ATTEMPTS=4 TEST_NO_STALE_CACHE=false TEST_TOKEN_IN_MESSAGE=false/);
  assert.doesNotMatch(result.stdout, new RegExp(notificationTokenSentinel));
  assert.equal(result.status, 1, 'any failed endpoint leaves the reconciliation incomplete');
});

test('a completed reconciliation with a roster mismatch remains a normal completion', () => {
  const result = runReconciliation('', true);

  assert.match(result.stdout, /對外夥伴入口頁：2 人/);
  assert.match(result.stdout, /TEST_EXIT=0 TEST_FAILED_ATTEMPTS=0 TEST_NO_STALE_CACHE=false TEST_TOKEN_IN_MESSAGE=false/);
  assert.doesNotMatch(result.stdout, new RegExp(notificationTokenSentinel));
  assert.equal(result.status, 0, 'a mismatch is a completed check, not a failed fetch');
});

test('a copy with the same headcount but a different person is still reported', () => {
  const result = runReconciliation('', false, true);
  const line = result.stdout.split('\n').find((l) => l.startsWith('TEST_NOTIFICATION=')) || 'TEST_NOTIFICATION=""';
  const notification = JSON.parse(line.slice('TEST_NOTIFICATION='.length));

  assert.match(result.stdout, /培訓進度回報：2 人/);
  assert.match(notification, /培訓進度回報/, 'one out plus one in must not cancel out to "all consistent"');
  assert.match(notification, /少了：陳大華/);
  assert.doesNotMatch(notification, /對外夥伴入口頁/, 'portal names come only from roster rows, like its count');
  assert.equal(result.status, 0);
});

test('a fully consistent reconciliation records the real number of checked systems', () => {
  const result = runReconciliation('');
  const line = result.stdout.split('\n').find((l) => l.startsWith('TEST_BEAT=')) || 'TEST_BEAT=""';
  const beat = JSON.parse(line.slice('TEST_BEAT='.length));

  assert.match(result.stdout, /全部一致/);
  assert.equal(beat, '名冊 4 處一致（1 人）', 'status must not claim more systems than were actually checked');
  assert.equal(result.status, 0);
});

test('a roster mismatch whose notification cannot be delivered fails the run', () => {
  for (const mode of ['throw', 'http500']) {
    const result = runReconciliation('', true, false, mode);
    assert.match(result.stdout, /TEST_EXIT=1 /, mode);
    assert.equal(result.status, 1, 'a gap nobody was told about must turn the workflow red (' + mode + ')');
  }
});

test('a consistent reconciliation stays green even when the notify endpoint is down', () => {
  const result = runReconciliation('', false, false, 'throw');
  assert.match(result.stdout, /全部一致/);
  assert.equal(result.status, 0, 'no gap means no false failure');
});
