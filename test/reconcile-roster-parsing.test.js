'use strict';

// 對帳程式解析外部頁面／比對名字的行為：E 組九宮格名冊列計數、E 組容忍值、名字正規化。
// 全部用假 fetch，不連外、不送通知。

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const scriptPath = path.resolve(__dirname, '..', '.github', 'scripts', 'reconcile-roster.js');

const runner = String.raw`
const realSetTimeout = global.setTimeout;
global.setTimeout = (callback, delay, ...args) =>
  realSetTimeout(callback, [3000, 8000, 20000].includes(delay) ? 0 : delay, ...args);

process.env.PT_GAS_URL = 'https://fixture.invalid/pt';
process.env.PORTAL_URL = 'https://fixture.invalid/portal';
process.env.TRAINING_URL = 'https://fixture.invalid/training';
process.env.ETEAM_URL = 'https://fixture.invalid/eteam';
process.env.NOTIFY_URL = 'https://fixture.invalid/notify';
process.env.NOTIFY_TOKEN = 'test-only-notify-token';

const bodies = JSON.parse(process.env.TEST_BODIES);
let notificationText = null;
const response = (body) => ({ ok: true, status: 200, text: async () => body });

global.fetch = async (input) => {
  const url = new URL(String(input));
  const endpoint = url.pathname.slice(1);
  if (endpoint === 'notify') {
    if (url.searchParams.get('admin') === 'notify') notificationText = url.searchParams.get('text') || '';
    return response('{"ok":true}');
  }
  if (Object.prototype.hasOwnProperty.call(bodies, endpoint)) return response(bodies[endpoint]);
  throw new Error('Unexpected fixture endpoint');
};

process.on('exit', (code) => {
  process.stdout.write('TEST_RESULT=' + JSON.stringify({ code, notificationText }) + '\n');
});

require(process.argv[1]);
`;

function names(n, offset = 0) {
  // 產生 n 個互不重疊的中文姓名（core() 只留中文，名字必須是中文才會被比對）。
  const given = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥天地玄黃宇宙洪荒日月盈昃';
  return Array.from({ length: n }, (_, i) => '測' + given[i + offset] + '員');
}

function bodiesFor({ baseline, portal = baseline, training = baseline, eteamRows }) {
  return {
    pt: JSON.stringify({ ok: true, members: baseline.map((name) => ({ name })) }),
    portal: portal.map((n) => `<tr data-n="${n}"><td>${n}</td></tr>`).join('\n'),
    training: JSON.stringify({ names: training }),
    eteam: 'const BRANCH_ROSTER = [\n' + eteamRows.join(',\n') + '\n];\n',
  };
}

function run(bodies) {
  const result = spawnSync(process.execPath, ['-e', runner, scriptPath], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, TEST_BODIES: JSON.stringify(bodies) },
  });
  assert.ifError(result.error);
  const line = result.stdout.split('\n').find((l) => l.startsWith('TEST_RESULT='));
  assert.ok(line, result.stdout + result.stderr);
  return { ...JSON.parse(line.slice('TEST_RESULT='.length)), stdout: result.stdout, status: result.status };
}

test('E 組九宮格每列的鏈陣列不會被當成多出來的人數', () => {
  const roster = names(3);
  const result = run(bodiesFor({
    baseline: roster,
    eteamRows: [
      `["${roster[0]}","專業一",["A","B"]]`,
      `["${roster[1]}","專業二",["C","D","E"]]`,
      `  [ "${roster[2]}" , "" , [] ]`,
    ],
  }));

  assert.match(result.stdout, /E 組九宮格：3 人/, '多鏈列只能算一個人（2026-09-11 曾把 41 列數成 79）');
  assert.equal(result.notificationText, null, '各處一致時不應發通知');
  assert.equal(result.status, 0);
});

test('E 組九宮格缺人在 20 人以內視為 E 組現役，超過 20 才報警', () => {
  const roster = names(30);

  const within = run(bodiesFor({
    baseline: roster,
    eteamRows: roster.slice(20).map((n) => `["${n}","專業",["A"]]`), // 缺 20 人
  }));
  assert.equal(within.notificationText, null, '缺 20 人仍在 E 組現役合理範圍，不該通知');
  assert.equal(within.status, 0);

  const beyond = run(bodiesFor({
    baseline: roster,
    eteamRows: roster.slice(21).map((n) => `["${n}","專業",["A"]]`), // 缺 21 人
  }));
  assert.ok(beyond.notificationText, '缺 21 人超出容忍值，必須通知');
  assert.match(beyond.notificationText, /E 組九宮格：比基準少 21 人/);
  assert.doesNotMatch(beyond.notificationText, /少了：/, '超過 5 人不逐一列名');
  assert.equal(beyond.status, 0, '名冊落差是完成的檢查，不是程式失敗');
});

test('E 組九宮格頁面格式不認得時算查不到，而不是當成 0 人一致', () => {
  const roster = names(2);
  const bodies = bodiesFor({ baseline: roster, eteamRows: [] });
  bodies.eteam = '<html>改版後沒有名冊陣列</html>';
  const result = run(bodies);

  assert.match(result.stdout, /E 組九宮格：查不到（E 組九宮格 連續 4 次失敗：頁面上找不到名冊陣列/);
  assert.ok(result.notificationText);
  assert.match(result.notificationText, /⚠️ E 組九宮格：查不到/);
  assert.equal(result.status, 1, '有端點查不到，對帳未完成要讓 workflow 紅');
});

test('名字帶英文別名或括號時，抽出中文主體後視為同一人', () => {
  const baseline = ['王小明 Tony', '陳大華（Amy）', '林新人'];
  const result = run(bodiesFor({
    baseline,
    portal: ['王小明', '陳大華', '林新人'],
    training: ['Tony 王小明', '陳大華 Amy', '林新人'],
    eteamRows: baseline.map((n) => `["${n.replace(/[^一-鿿]/g, '')}","專業",["A"]]`),
  }));

  assert.equal(result.notificationText, null, '同一人不同寫法不應被當成缺人');
  assert.equal(result.status, 0);
});

test('人數相同但真的換了一個人時，通知列出少了誰與該改哪裡', () => {
  const baseline = ['王小明', '陳大華'];
  const result = run(bodiesFor({
    baseline,
    training: ['王小明', '張新來'],
    eteamRows: baseline.map((n) => `["${n}","專業",["A"]]`),
  }));

  assert.ok(result.notificationText);
  assert.match(result.notificationText, /❌ 培訓進度回報：人數同為 2 人，但名單不同/);
  assert.match(result.notificationText, /少了：陳大華/);
  assert.match(result.notificationText, /要改：bni-training\/gas\/Code\.gs/);
  assert.doesNotMatch(result.notificationText, /對外夥伴入口頁/);
  assert.doesNotMatch(result.notificationText, /test-only-notify-token/);
});

test('副本留著基準已沒有的人（退會沒刪）時，通知列出多了誰', () => {
  const baseline = ['王小明', '陳大華'];
  const result = run(bodiesFor({
    baseline,
    training: ['王小明', '陳大華', '李退會'],
    eteamRows: baseline.map((n) => `["${n}","專業",["A"]]`),
  }));

  assert.ok(result.notificationText);
  assert.match(result.notificationText, /❌ 培訓進度回報：3 人，基準是 2 人/);
  assert.match(result.notificationText, /多了：李退會/);
  assert.doesNotMatch(result.notificationText, /少了：/, '沒有缺人時不該出現少了');
  assert.equal(result.status, 0);
});

test('人數相同但副本多一人、少一人時，兩邊名字都列出', () => {
  const baseline = ['王小明', '陳大華'];
  const result = run(bodiesFor({
    baseline,
    portal: ['王小明', '李退會'],
    eteamRows: baseline.map((n) => `["${n}","專業",["A"]]`),
  }));

  assert.match(result.notificationText, /❌ 對外夥伴入口頁：人數同為 2 人，但名單不同/);
  assert.match(result.notificationText, /少了：陳大華/);
  assert.match(result.notificationText, /多了：李退會/);
});
