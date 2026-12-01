'use strict';

// 同步快照寫入 data.json 前的檢查：GAS 偶發失敗的重試、各種不合法回應都不能動到既有快照。
// 全部用假 fetch 與暫存資料夾，不連外、不碰 repo 裡的 data.json。

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const scriptPath = path.resolve(__dirname, '..', '.github', 'scripts', 'sync-roster.js');

// TEST_SEQUENCE 是每次 fetch 依序回應的清單：{status, body} 或 {throw: 訊息}；用完就重複最後一筆。
const runner = String.raw`
const realSetTimeout = global.setTimeout;
const waits = [];
global.setTimeout = (callback, delay, ...args) => {
  if ([3000, 8000, 20000].includes(delay)) { waits.push(delay); delay = 0; }
  return realSetTimeout(callback, delay, ...args);
};
const sequence = JSON.parse(process.env.TEST_SEQUENCE);
const urls = [];
global.fetch = async (input) => {
  urls.push(String(input));
  const step = sequence[Math.min(urls.length - 1, sequence.length - 1)];
  if (step.throw) throw new Error(step.throw);
  return {
    ok: step.status >= 200 && step.status < 300,
    status: step.status,
    json: async () => (typeof step.body === 'string' ? JSON.parse(step.body) : step.body),
  };
};
process.on('exit', () => process.stdout.write('TEST_RESULT=' + JSON.stringify({ urls, waits }) + '\n'));
require(process.argv[1]);
`;

function roster(count, overrides = {}) {
  return {
    ok: true,
    schemaVersion: 2,
    rosterVersion: 3,
    effectiveAsOf: '2026-01-01',
    contentHash: 'fixture-hash',
    members: Array.from({ length: count }, (_, i) => ({ id: i + 1, name: `Fixture ${i + 1}`, profession: 'P', chains: ['A'] })),
    groups: [{ code: 'A', name: 'Fixture A', leader: 'Fixture', schedule: '' }],
    ...overrides,
  };
}

const previous = JSON.stringify({ members: Array.from({ length: 10 }, (_, i) => ({ id: i + 1 })), groups: [] });

function runSync(sequence, { prior = previous, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-sync-guard-'));
  const output = path.join(dir, 'data.json');
  if (prior !== undefined) fs.writeFileSync(output, prior);
  const result = spawnSync(process.execPath, ['-e', runner, scriptPath], {
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      GAS_URL: 'https://fixture.invalid/exec',
      ROSTER_OUTPUT_PATH: output,
      TEST_SEQUENCE: JSON.stringify(sequence),
      ALLOW_HEADCOUNT_DROP: '',
      ...env,
    },
  });
  assert.ifError(result.error);
  const written = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : null;
  fs.rmSync(dir, { recursive: true, force: true });
  const line = result.stdout.split('\n').find((l) => l.startsWith('TEST_RESULT='));
  const trace = line ? JSON.parse(line.slice('TEST_RESULT='.length)) : { urls: [], waits: [] };
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, written, ...trace };
}

test('GAS 偶發 404 後重試成功，照常寫入快照', () => {
  const result = runSync([{ status: 404, body: {} }, { throw: 'fetch failed' }, { status: 200, body: roster(10) }]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.urls.length, 3);
  assert.deepEqual(result.waits, [3000, 8000], '重試間隔照 3 秒、8 秒遞增');
  assert.match(result.stdout, /第 3 次嘗試成功/);
  assert.equal(JSON.parse(result.written).members.length, 10);
});

test('每次請求都帶不同的防快取參數', () => {
  const result = runSync([{ status: 500, body: {} }, { status: 200, body: roster(10) }]);

  assert.equal(result.status, 0, result.stderr);
  for (const url of result.urls) assert.match(url, /^https:\/\/fixture\.invalid\/exec\?t=\d+$/);
});

test('四次都失敗才放棄，退出碼 1 且既有快照不動', () => {
  const result = runSync([{ status: 503, body: {} }]);

  assert.equal(result.status, 1);
  assert.equal(result.urls.length, 4, '最多試 4 次');
  assert.deepEqual(result.waits, [3000, 8000, 20000]);
  assert.match(result.stderr, /連續 4 次都失敗，最後一次：GAS 回應非 2xx：HTTP 503/);
  assert.equal(result.written, previous);
});

test('不合法的回應一律拒收，既有快照原封不動', () => {
  const cases = {
    'ok 不是 true': roster(10, { ok: false }),
    'ok 是字串 true': roster(10, { ok: 'true' }),
    'members 是空陣列': roster(0),
    'members 不是陣列': roster(10, { members: { 1: {} } }),
    'groups 不是陣列': roster(10, { groups: null }),
    'rosterVersion 為負數': roster(10, { rosterVersion: -1 }),
    'rosterVersion 非整數': roster(10, { rosterVersion: 1.5 }),
    '回應是 null': null,
  };
  for (const [label, body] of Object.entries(cases)) {
    const result = runSync([{ status: 200, body }]);
    assert.equal(result.status, 1, label);
    assert.equal(result.written, previous, label + '：不得覆寫 data.json');
    assert.match(result.stderr, /同步失敗，不動 data\.json/, label);
  }
});

test('回應不是 JSON 時拒收，既有快照原封不動', () => {
  const result = runSync([{ status: 200, body: '<html>Google 錯誤頁</html>' }]);

  assert.equal(result.status, 1);
  assert.equal(result.written, previous);
});

test('人數剛好 80% 時放行（門檻是「少於」80% 才擋）', () => {
  const result = runSync([{ status: 200, body: roster(8) }]);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.written).members.length, 8);
});

test('現有快照壞掉讀不懂時，略過人數比較照常寫入', () => {
  const result = runSync([{ status: 200, body: roster(2) }], { prior: '{壞掉的 JSON' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /現有 data\.json 無法解析，略過人數比較/);
  assert.equal(JSON.parse(result.written).members.length, 2);
});

test('沒有設定 GAS_URL 時不發請求、不寫檔', () => {
  const result = runSync([{ status: 200, body: roster(10) }], { env: { GAS_URL: '' } });

  assert.equal(result.status, 1);
  assert.equal(result.urls.length, 0);
  assert.match(result.stderr, /缺少環境變數 GAS_URL/);
  assert.equal(result.written, previous);
});
