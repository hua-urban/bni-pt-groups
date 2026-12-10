// 名冊每日對帳：去打下方 targets 列的線上端點（目前四個），比對「各自認為分會有幾個人」。
//
// 【為什麼要有這支】
//   同一份會員名冊在分會六套系統各存一份副本，每次有人進出要手動改六處。
//   漏改一處，那個網站就默默錯著——網站照常運作，只是少一個人，不會有任何徵兆。
//   實際發生過：2026-09-08 發現培訓系統線上停在 57 人，漏了三次退會、錯了將近兩個月；
//   2026-09-11 058 王振伊入會，六處全都沒有他，是會員自己來反映才發現。
//
//   **人工盤點抓不到這種錯**——2026-09-08 那次的教訓是「因為本機檔案看起來是對的，
//   歷次盤點都判它已完成」，線上其實是錯的。只有機器逐一去打線上端點才抓得到。
//
// 【正常就完全安靜】各處一致 → 不發任何通知、不寫任何檔案，exit 0。
//   只有對不上才發一則到 LINE，內容直接寫明哪個系統少了誰、該去改哪裡。
//
// 【額度】通知走小幫手的 notifyInfoLead，那邊有每日去重與每月上限，這裡不必再管。
//   帶固定 dedupeKey='roster-mismatch'，所以同一個落差一天只響一次。
'use strict';

const FETCH_TIMEOUT_MS = 30000;
const MAX_ATTEMPTS = 4;
const RETRY_DELAY_MS = [3000, 8000, 20000];

// 基準：分會中央名冊（PT_GAS_URL＝中央端點，看板 index.html 也讀它）。它是唯一有正式寫入機制、有快照、有稽核軌跡的一份。
// 顯示名稱沿用「PowerTeam 組別管理」，避免通知與去重鍵的文字跟著變。
const BASELINE = 'PowerTeam 組別管理';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchText(url) {
  const res = await fetch(url + (url.indexOf('?') === -1 ? '?' : '&') + '_t=' + Date.now(), {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': 'hua-urban-roster-reconcile' },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

// Google Apps Script 的 /exec 偶發回 404（實測約 20%），同一個 URL 手動打卻是通的。
// 單次失敗就報警等於天天發假警報，所以重試到底，全掛才算真的壞了。
async function withRetry(label, fn) {
  let lastErr;
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    try { return await fn(); }
    catch (err) {
      lastErr = err;
      if (i < MAX_ATTEMPTS - 1) await sleep(RETRY_DELAY_MS[i]);
    }
  }
  throw new Error(label + ' 連續 ' + MAX_ATTEMPTS + ' 次失敗：' + lastErr.message);
}

// ── 各處各自怎麼數 ─────────────────────────────────────────────────────
// 每一項回傳 { count, names }。names 用來算「少了誰」。

async function countPtGroups(url) {
  const d = JSON.parse(await fetchText(url));
  if (!d || d.ok !== true || !Array.isArray(d.members)) throw new Error('回應格式不符');
  return { count: d.members.length, names: d.members.map((m) => String(m.name || '')) };
}

async function countTraining(url) {
  const d = JSON.parse(await fetchText(url + '?names=1'));
  if (!d || !Array.isArray(d.names)) throw new Error('回應格式不符');
  return { count: d.names.length, names: d.names.map(String) };
}

// 入口頁與 E 組九宮格沒有 API，數頁面上的固定標記。
// 標記選得很窄（名冊列才有的 data-n / BRANCH_ROSTER 的三欄陣列），
// 避免頁面改版後數到不相干的東西還以為對得上。
async function countPortal(url) {
  const html = await fetchText(url);
  // 人數和名字都只從名冊列取，頁面別處的 data-n 不算，避免名字清單比人數多、掩蓋缺人。
  const names = Array.from(html.matchAll(/<tr\s+data-n="([^"]*)"/g), (m) => m[1]);
  if (names.length === 0) throw new Error('頁面上找不到名冊列，可能改版了');
  return { count: names.length, names };
}

async function countETeam(url) {
  const html = await fetchText(url);
  const m = html.match(/const BRANCH_ROSTER\s*=\s*\[([\s\S]*?)\n\s*\];/);
  if (!m) throw new Error('頁面上找不到名冊陣列，可能改版了');
  // ⚠️ 每一列長這樣：["姓名","專業別",["A","B"]]——所屬鏈本身也是 ["A"] 形狀，
  //   只抓 [" 會把鏈代碼一起數進來（2026-09-11 實測：41 列被數成 79）。
  //   所以整列比對：姓名、專業別、鏈陣列三段一起匹配才算一列。
  const rows = m[1].match(/\[\s*"([^"]+)"\s*,\s*"([^"]*)"\s*,\s*\[/g) || [];
  if (rows.length === 0) throw new Error('名冊陣列的格式不認得，可能改版了');
  return {
    count: rows.length,
    names: rows.map((r) => (r.match(/^\[\s*"([^"]+)"/) || [])[1] || ''),
  };
}

// ── 主流程 ─────────────────────────────────────────────────────────────
async function main() {
  const S = process.env;
  const targets = [
    { name: BASELINE,          run: () => countPtGroups(S.PT_GAS_URL),    fix: '分會中央名冊正本，從會員與網站管理（中央會員管理流程）新增或退會' },
    { name: '對外夥伴入口頁',   run: () => countPortal(S.PORTAL_URL),     fix: 'hua-urban.github.io 的 index.html，四處都要改' },
    { name: '培訓進度回報',     run: () => countTraining(S.TRAINING_URL),  fix: 'bni-training/gas/Code.gs 的 ROSTER，改完要 clasp deploy' },
    { name: 'E 組九宮格',       run: () => countETeam(S.ETEAM_URL),        fix: 'e-team-grid/index.html 的 BRANCH_ROSTER（只列非 E 組者）' },
  ];

  const results = [];
  const errors = [];
  for (const t of targets) {
    try {
      const r = await withRetry(t.name, t.run);
      results.push({ name: t.name, count: r.count, names: r.names, fix: t.fix });
      console.log(`  ${t.name}：${r.count} 人`);
    } catch (err) {
      errors.push({ name: t.name, message: err.message, fix: t.fix });
      console.log(`  ${t.name}：查不到（${err.message}）`);
    }
  }

  const baseline = results.find((r) => r.name === BASELINE);

  // 基準本身抓不到就不比了——拿一個不確定的數字去說別人錯，只會製造假警報。
  if (!baseline) {
    await notify(
      '⚠️ 名冊對帳未完成\n\n' +
      `基準（${BASELINE}）連續 ${MAX_ATTEMPTS} 次請求失敗，今天無法核對其餘名冊副本。\n` +
      '本次未使用快取資料代替最新回應。請查看本次工作記錄及 PowerTeam 服務狀態。',
      'roster-baseline-down'
    );
    process.exitCode = 1;
    return;
  }

  // E 組九宮格列的是「非現役 E 組者」，人數天生比全分會少，不能直接比數字。
  // 改成檢查「基準有、它卻整個查不到的人」——它少的人應該都是 E 組成員，
  // 真正要抓的是「新人入會後各處都沒補」，那種情況它也會缺。
  const mismatches = [];

  for (const r of results) {
    if (r.name === BASELINE) continue;
    if (r.name === 'E 組九宮格') {
      const missing = missingFrom(baseline.names, r.names);
      // E 組現役成員本來就不在這張表裡，扣掉之後還缺人才算異常。
      // 這裡不知道誰是 E 組現役，只能用容忍值：缺的人超過 20（E 組現役上限）才報，
      // 否則每天都會把 E 組現役成員當成缺人誤報。
      if (missing.length > 20) {
        mismatches.push({ name: r.name, detail: `比基準少 ${missing.length} 人，超出 E 組現役人數的合理範圍`, fix: r.fix, missing });
      }
      continue;
    }
    // 人數相同不代表名單相同：同一週一人退會、一人入會，只改了數字對得上的那一半，
    // 光比人數會互相抵銷、判成一致。所以人數對得上也要比名字。
    const missing = missingFrom(baseline.names, r.names);
    // 反方向也要列：副本裡留著基準已沒有的人（退會沒刪），通知才講得出該刪誰。
    // 2026-09-08 培訓系統就是多留了三位退會者，只報人數得自己逐一比對。
    const extra = missingFrom(r.names, baseline.names);
    if (r.count !== baseline.count || missing.length > 0 || extra.length > 0) {
      mismatches.push({
        name: r.name,
        detail: r.count !== baseline.count
          ? `${r.count} 人，基準是 ${baseline.count} 人`
          : `人數同為 ${r.count} 人，但名單不同`,
        fix: r.fix,
        missing,
        extra,
      });
    }
  }

  if (mismatches.length === 0 && errors.length === 0) {
    console.log('\n✅ 全部一致，不發通知。');
    // 處數照實際查了幾個系統算，不寫死——目標清單增減時，/系統狀態 才不會講錯。
    await recordBeat(`名冊 ${results.length} 處一致（${baseline.count} 人）`);
    process.exit(0);
  }

  // ── 有落差才組訊息 ───────────────────────────────────────────────────
  const lines = ['⚠️ 分會名冊對不起來', ''];
  lines.push(`基準（${BASELINE}）：${baseline.count} 人`);
  lines.push('');

  for (const m of mismatches) {
    lines.push(`❌ ${m.name}：${m.detail}`);
    if (m.missing && m.missing.length > 0 && m.missing.length <= 5) {
      lines.push(`   少了：${m.missing.join('、')}`);
    }
    if (m.extra && m.extra.length > 0 && m.extra.length <= 5) {
      lines.push(`   多了：${m.extra.join('、')}`);
    }
    lines.push(`   要改：${m.fix}`);
    lines.push('');
  }

  for (const e of errors) {
    lines.push(`⚠️ ${e.name}：查不到（${e.message}）`);
    lines.push('');
  }

  lines.push('完整的異動檢查表在名冊正本筆記裡（會員異動要改哪幾處）。');

  const sent = await notify(lines.join('\n'), 'roster-mismatch');
  const summary = errors.length > 0
    ? `名冊對帳未完成，${errors.length} 處無法讀取`
    : `名冊對帳發現 ${mismatches.length} 處落差`;
  await recordBeat(summary);

  // 名冊落差是成功完成的檢查；端點取不到資料則代表本次未完成核對。
  if (errors.length > 0) process.exitCode = 1;
  // 有落差、通知卻沒送出去：只印在 log 沒人會看，等於漏報。讓這次排程失敗，GitHub 才會寄失敗信。
  // 限定「有落差」才失敗，平常無落差不會出現假失敗（見 notify 的說明：通知失敗平常不拖垮對帳）。
  if (mismatches.length > 0 && !sent) {
    console.log('\n❌ 名冊有落差但通知沒送出去，本次排程標記失敗，請看上面的對帳結果。');
    process.exitCode = 1;
  }
}

// 基準有、對方沒有的人。兩邊命名格式不完全一致（有人帶英文別名、有人帶括號），
// 所以比對前先抽出中文主體，沿用各系統既有的 normalizeName 思路。
function core(s) { return String(s).replace(/[^一-鿿]/g, ''); }
function missingFrom(baseNames, otherNames) {
  const have = (otherNames || []).map(core).filter(Boolean);
  return (baseNames || []).filter((n) => {
    const c = core(n);
    if (!c) return false;
    return !have.some((h) => h === c || h.indexOf(c) !== -1 || c.indexOf(h) !== -1);
  });
}

async function notify(text, key) {
  const url = process.env.NOTIFY_URL;
  const token = process.env.NOTIFY_TOKEN;
  if (!url || !token) {
    console.log('\n[notify] 未設定通知端點，只輸出到 log：\n' + text);
    return false;
  }
  try {
    const u = url + '?admin=notify&t=' + encodeURIComponent(token) +
      '&key=' + encodeURIComponent(key) + '&text=' + encodeURIComponent(text);
    const res = await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    console.log('\n[notify] 送出結果：HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
    return res.ok;
  } catch (err) {
    // 通知送不出去不得讓「各處一致」或「端點取不到」的對帳整支失敗——對帳結果已經寫在 log 裡了。
    // 只有「有落差又沒送出」由 main 判成失敗，這裡回報有沒有送成。
    console.log('\n[notify] 送出失敗：' + err.message);
    return false;
  }
}

// 把「今天跑過了」記進小幫手，讓 /系統狀態 查得到。失敗不影響對帳。
async function recordBeat(summary) {
  const url = process.env.NOTIFY_URL;
  const token = process.env.NOTIFY_TOKEN;
  if (!url || !token) return;
  try {
    const u = url + '?admin=recon&t=' + encodeURIComponent(token) + '&summary=' + encodeURIComponent(summary);
    await fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    console.log('[recordBeat] 略過：' + err.message);
  }
}

main().catch((err) => {
  // 這裡才是真的壞了（程式自己丟例外），讓 Actions 紅給資訊組看。
  console.error('對帳程式異常：' + err.stack);
  process.exit(1);
});
