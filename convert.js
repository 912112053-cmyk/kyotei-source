/* ================================================================
   共テ (Kyotei web) — 解答表パース専用モジュール (v11〜)
   ブラウザでは window.KyoteiConvert、Node では module.exports として使う。
   v11 で OCR 読み取り・構造化・解ける版HTML生成は廃止し、このファイルは
   解答PDFの正解・配点パース（幾何パース + 従来スキャン）だけを受け持つ。
   pdf.js 本体には依存せず、その「出力オブジェクト」を受け取って処理する。

   v22: 幾何パースを「列固定」方式に書き換え。
   - 旧方式は「1行に数字4つが揃った行」だけを拾っていたため、正解欄が
     「2又は4」(複数正解) の行や、正解欄が「＊」(注・連動問題) の行が
     丸ごと落ちて、34問が30問になる等の欠落が起きた (R6世界史Bで再現)。
   - 新方式は、ページ半分ごとに数字の x 位置を列として検出し、
     解答番号の列を軸に、正解列・配点列から同じ行の高さのセルを拾う。
     正解が無い行も、解答番号があれば行として登録する (＊扱い)。
   - 「X又はY」は alt (どちらも正解)、「＊」は脚注
     「解答番号Nでaを解答した場合はbを，cを解答した場合はdを正解」
     を解析できれば cond (連動)、できなければ star (寛容採点) とする。
   ================================================================ */
(function (global) {
"use strict";

/* ---------------- small helpers ---------------- */
function esc(s){
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function normalizeDigits(s){
  return String(s).replace(/[０-９]/g, function(c){
    return String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 0x30);
  });
}
function countJapanese(text){
  var m = String(text).match(/[぀-ゟ゠-ヿ一-鿿]/g);
  return m ? m.length : 0;
}

/* ================================================================
   解答表パース
   ================================================================ */
function tokenize(s){
  return normalizeDigits(s).split(/[^0-9]+/).filter(function(x){ return x.length; })
    .map(function(x){ return parseInt(x, 10); }).filter(function(x){ return !isNaN(x); });
}

/* 従来方式: 数字トークン列の逐次スキャン（幾何パースのフォールバック） */
function scanAnswerTokens(tokens){
  var key = {}, points = {};
  var expected = 1, i = 0;
  while(i < tokens.length){
    if(tokens[i] === expected){
      var j = i + 1;
      if(j < tokens.length && tokens[j] === expected) j += 1; /* 設問番号=解答番号の重複をスキップ */
      if(j < tokens.length && tokens[j] >= 1 && tokens[j] <= 9){
        key[expected] = tokens[j];
        if(j + 1 < tokens.length && tokens[j + 1] >= 1 && tokens[j + 1] <= 20){
          points[expected] = tokens[j + 1];
          i = j + 2;
        } else {
          i = j + 1;
        }
        expected += 1;
        continue;
      }
    }
    i += 1;
  }
  if(Object.keys(key).length >= 3) return { key: key, points: points };

  /* フォールバック: (設問番号, 解答番号, 正解, 配点) の4連続トークン */
  var pKey = {}, pPoints = {};
  for(var k = 0; k + 3 < tokens.length; k++){
    var sq = tokens[k], an = tokens[k+1], cor = tokens[k+2], pts = tokens[k+3];
    if(sq >= 1 && sq <= 20 && an >= 1 && an <= 300 && cor >= 1 && cor <= 9 &&
       pts >= 1 && pts <= 10 && pKey[an] == null){
      pKey[an] = cor; pPoints[an] = pts;
    }
  }
  return Object.keys(pKey).length > Object.keys(key).length
    ? { key: pKey, points: pPoints } : { key: key, points: points };
}

/* pdf.js の textContent から座標つき items を取り出す（ブラウザ/Node 共通） */
function textItemsFromTextContent(tc){
  var items = [];
  (tc.items || []).forEach(function(it){
    if(!it.str) return;
    var tr = it.transform || [1, 0, 0, 1, 0, 0];
    var h = it.height > 0 ? it.height : (Math.abs(tr[3]) || Math.abs(tr[0]) || 10);
    items.push({ str: it.str, x: tr[4], y: tr[5], w: it.width || 0, h: h });
  });
  return items;
}

/* pdf.js の doc から全ページの {width, height, items} を取り出す */
async function extractPdfPages(pdfjs, data){
  var doc = await pdfjs.getDocument({ data: data }).promise;
  var pages = [];
  try{
    for(var p = 1; p <= doc.numPages; p++){
      var page = await doc.getPage(p);
      var vp = page.getViewport({ scale: 1 });
      var tc = await page.getTextContent();
      pages.push({ width: vp.width, height: vp.height, items: textItemsFromTextContent(tc) });
    }
  } finally { doc.destroy(); }
  return pages;
}

/* ページ群 → 結合テキスト（従来スキャン用。items を stream 順に空白で連結） */
function answerJoinedText(pages){
  return pages.map(function(pg){
    return pg.items.map(function(it){ return it.str; }).join(" ");
  }).join(" ");
}

/* ================================================================
   解答表の幾何パース（本命・列固定方式）
   レイアウト前提: ページを左右2ブロックに分割。各ブロックの列は
   設問番号 | 解答番号 | 正解 | 配点 (古い形式では間に選択肢列が
   あるが、数字でないので列検出からは自然に外れる)。
   手順 (ブロックごと):
     1. セル候補を集める: 純数字 / 「X又はY」 / 「＊」。
     2. 数字セルの中心 x をクラスタリングして列を作る。
     3. 解答番号列 = 異なり値が最も多い列 (設問列は値が繰り返し、
        正解列は 1〜9、配点列は 2〜4 程度しかないため区別できる)。
     4. 解答番号列の各セルを行の軸にし、正解列・配点列から
        高さの近いセルを拾う。正解セルが無い行は ＊ を探し、
        無ければ行だけ登録して ＊ 扱い (行を落とさない)。
   大問の範囲は従来どおり、小計 (NN) と配点累積の一致で決める。
   ================================================================ */
function parseAnswerKeyGeometric(pages){
  var key = {}, points = {}, alt = {}, star = {}, secTotals = {};
  pages.forEach(function(pg){
    var mid = pg.width / 2;
    /* 大問の見出し（第N問）と、その真下に置かれた小計（NN） */
    var heads = [], subs = [];
    pg.items.forEach(function(it){
      var t = normalizeDigits(String(it.str || "").replace(/^\s+|\s+$/g, ""));
      var m = t.match(/^第([0-9]+)問$/);
      if(m) heads.push({ no: parseInt(m[1], 10), x: it.x, y: it.y });
      var s = t.match(/^[（(]([0-9]+)[）)]$/);
      if(s) subs.push({ v: parseInt(s[1], 10), x: it.x, y: it.y });
    });
    heads.forEach(function(hd){
      if(secTotals[hd.no] != null) return;
      var best = null;
      subs.forEach(function(sb){
        if((sb.x < mid) !== (hd.x < mid)) return;
        if(Math.abs(sb.x - hd.x) > 30) return;
        var dy = hd.y - sb.y;
        if(dy >= 10 && dy <= 40 && (!best || dy < best.dy)) best = { v: sb.v, dy: dy };
      });
      if(best) secTotals[hd.no] = best.v;
    });

    /* 「X 又は Y」が別々の item に分かれている場合 (R7 旧世界史B 型) は
       1つの alt セルに合成し、元の数字 item は消費済みにする */
    var consumed = {};
    var altTrios = [];
    pg.items.forEach(function(it, idx){
      var t = normalizeDigits(String(it.str || "").replace(/^\s+|\s+$/g, ""));
      if(t !== "又は") return;
      var left = null, right = null;
      pg.items.forEach(function(jt, jdx){
        if(jdx === idx || consumed[jdx]) return;
        var jt2 = normalizeDigits(String(jt.str || "").replace(/^\s+|\s+$/g, ""));
        if(!/^[0-9]+$/.test(jt2)) return;
        if(Math.abs(jt.y - it.y) > 3) return;
        if(jt.x + (jt.w || 0) <= it.x + 2){
          if(!left || jt.x > left.it.x) left = { idx: jdx, it: jt, v: parseInt(jt2, 10) };
        } else if(jt.x >= it.x + (it.w || 0) - 2){
          if(!right || jt.x < right.it.x) right = { idx: jdx, it: jt, v: parseInt(jt2, 10) };
        }
      });
      if(left && right){
        consumed[idx] = true; consumed[left.idx] = true; consumed[right.idx] = true;
        altTrios.push({ kind: "alt", v: left.v, v2: right.v,
          cx: (left.it.x + right.it.x + (right.it.w || 0)) / 2,
          x: left.it.x, y: it.y, h: it.h || left.it.h || 10 });
      }
    });

    /* セル候補 */
    var cells = [];
    pg.items.forEach(function(it, idx){
      if(consumed[idx]) return;
      var t = normalizeDigits(String(it.str || "").replace(/^\s+|\s+$/g, ""));
      var cx = it.x + (it.w || 0) / 2;
      if(/^[0-9]+$/.test(t)){
        var v = parseInt(t, 10);
        if(v >= 1 && v <= 999) cells.push({ kind: "num", v: v, x: it.x, cx: cx, y: it.y, h: it.h || 10 });
      } else {
        var am = t.match(/^([0-9]+)又は([0-9]+)$/);
        if(am) cells.push({ kind: "alt", v: parseInt(am[1], 10), v2: parseInt(am[2], 10), x: it.x, cx: cx, y: it.y, h: it.h || 10 });
        else if(t === "＊" || t === "*") cells.push({ kind: "star", x: it.x, cx: cx, y: it.y, h: it.h || 10 });
      }
    });
    altTrios.forEach(function(c){ cells.push(c); });
    if(!cells.length) return;
    var heights = cells.filter(function(c){ return c.kind !== "star"; })
      .map(function(c){ return c.h; }).sort(function(a, b){ return a - b; });
    var medH = heights.length ? heights[Math.floor(heights.length / 2)] : 10;
    var tolY = Math.max(3, 0.55 * medH);

    /* 列クラスタ (ページ全体)。脚注などの小さい数字 (h が中央値の
       85% 未満) は列検出・行組み立てから外す (R6 の注記数字対策)。
       列はページ全体で作るので、1表が横幅いっぱいの旧形式
       (解答番号列と正解列が中央をまたぐ) でも列が拾える。 */
    var hThresh = 0.85 * medH;
    var nums = cells.filter(function(c){ return c.kind !== "star" && c.h >= hThresh; });
    if(nums.length < 3) return;
    var sorted = nums.slice().sort(function(a, b){ return a.cx - b.cx; });
    var cols = [];
    sorted.forEach(function(c){
      var col = cols[cols.length - 1];
      if(col && c.cx - col.maxCx <= 13){ col.cells.push(c); col.maxCx = c.cx; }
      else cols.push({ cells: [c], maxCx: c.cx });
    });
    if(cols.length < 2) return;
    /* 解答番号列の候補: 異なり値が多く (設問列は値が繰り返し、正解列は
       1〜9、配点列は 2〜4 程度)、セル数も十分ある列。上位2つまで
       (左右2ブロック形式では解答番号列が2本ある)。 */
    var cands = [];
    cols.forEach(function(col, ci){
      var seen = {};
      col.cells.forEach(function(c){ if(c.kind === "num") seen[c.v] = true; });
      var d = Object.keys(seen).length;
      if(d >= 5 && col.cells.length >= 8) cands.push({ ci: ci, distinct: d });
    });
    cands.sort(function(a, b){ return b.distinct - a.distinct; });
    cands = cands.slice(0, 2);
    function nextCol(fromIdx){
      for(var i = fromIdx + 1; i < cols.length; i++){
        if(cols[i].cells.length >= 5) return i;
      }
      return -1;
    }
    function nearest(col, y){
      if(!col) return null;
      var bestC = null, bestD = Infinity;
      col.cells.forEach(function(c){
        var d = Math.abs(c.y - y);
        if(d <= tolY && d < bestD){ bestD = d; bestC = c; }
      });
      return bestC;
    }
    var starCells = cells.filter(function(c){ return c.kind === "star"; });
    cands.forEach(function(cand){
      var corIdx = nextCol(cand.ci);
      var ptsIdx = corIdx >= 0 ? nextCol(corIdx) : -1;
      var corCol = corIdx >= 0 ? cols[corIdx] : null;
      var ptsCol = ptsIdx >= 0 ? cols[ptsIdx] : null;
      var rowCells = cols[cand.ci].cells.filter(function(c){ return c.kind === "num"; })
        .sort(function(a, b){ return b.y - a.y; });
      rowCells.forEach(function(rc){
        var ansNo = rc.v;
        if(ansNo < 1 || ansNo > 300 || key[ansNo] != null) return;
        var cor = nearest(corCol, rc.y);
        var pts = nearest(ptsCol, rc.y);
        if(cor && cor.kind === "num" && cor.v >= 1 && cor.v <= 20){
          key[ansNo] = cor.v;
        } else if(cor && cor.kind === "alt"){
          key[ansNo] = cor.v;
          alt[ansNo] = [cor.v, cor.v2];
        } else {
          /* 正解セルが無い/読めない行: 落とさず ＊ 扱いで登録する */
          key[ansNo] = 0;
          star[ansNo] = true;
        }
        if(pts && pts.kind === "num" && pts.v >= 1 && pts.v <= 30) points[ansNo] = pts.v;
      });
    });
  });

  /* ＊ の脚注 (連動問題): 「解答番号Nでaを解答した場合はbを，
     cを解答した場合はdを正解とし」を全文から拾い、＊ の行へ割り当てる */
  var cond = {};
  var starNos = Object.keys(star).map(function(k){ return parseInt(k, 10); })
    .sort(function(a, b){ return a - b; });
  if(starNos.length){
    var flat = normalizeDigits(pages.map(function(pg){
      return pg.items.map(function(it){ return it.str; }).join("");
    }).join("")).replace(/[\s　]+/g, "");
    var re = /解答番号([0-9]+)で([0-9]+)を解答した場合は([0-9]+)を，([0-9]+)を解答した場合は([0-9]+)を正解/g;
    var matches = [], mm;
    while((mm = re.exec(flat)) !== null){
      var map = {};
      map[parseInt(mm[2], 10)] = parseInt(mm[3], 10);
      map[parseInt(mm[4], 10)] = parseInt(mm[5], 10);
      matches.push({ on: parseInt(mm[1], 10), map: map });
    }
    /* 割り当て: 依存先そのものには割り当てない (＊ は依存先の次の問に
       付くのが公式形式)。依存先 = 自分の直前 のマッチを優先する。 */
    var usedMatch = {};
    starNos.forEach(function(n){
      var pick = -1;
      for(var i = 0; i < matches.length; i++){
        if(usedMatch[i] || matches[i].on === n) continue;
        if(matches[i].on === n - 1){ pick = i; break; }
        if(pick < 0) pick = i;
      }
      if(pick >= 0){
        usedMatch[pick] = true;
        cond[n] = matches[pick];
        delete star[n];
      }
    });
  }

  /* 大問の範囲: 大問番号の昇順に、配点の累積がその大問の小計と一致した
     ところで区切る。全問を漏れなく覆い、大問が2つ以上あるときだけ採用。 */
  var sections = null;
  var secNos = Object.keys(secTotals).map(function(k){ return parseInt(k, 10); })
    .sort(function(a, b){ return a - b; });
  var totalCount = Object.keys(key).length;
  if(secNos.length >= 2 && totalCount >= 3){
    var groups = [], n = 1, okSec = true;
    for(var si = 0; si < secNos.length && okSec; si++){
      var from = n, sum = 0, target = secTotals[secNos[si]];
      while(n <= totalCount && sum < target){
        if(points[n] == null){ okSec = false; break; }
        sum += points[n]; n += 1;
      }
      if(sum !== target || n - 1 < from) okSec = false;
      else groups.push({ label: "第" + secNos[si] + "問", from: from, to: n - 1 });
    }
    if(okSec && n === totalCount + 1) sections = groups;
  }
  return { key: key, points: points, count: totalCount, sections: sections,
           alt: alt, cond: cond, star: star };
}

/* 幾何パースの結果が「1..max の 90% 以上をカバー」しているか */
function keyCoverage(parsed){
  var ks = Object.keys(parsed.key).map(function(k){ return parseInt(k, 10); });
  if(!ks.length) return 0;
  var max = Math.max.apply(null, ks);
  return ks.length / max;
}

/* 解答キー取得の統合: 幾何パース優先、駄目なら従来スキャン */
function parseAnswerKeyFromPages(pages){
  var geo = parseAnswerKeyGeometric(pages);
  if(geo.count >= 3 && keyCoverage(geo) >= 0.9){
    return { key: geo.key, points: geo.points, count: geo.count, method: "geometric",
             sections: geo.sections || null,
             alt: geo.alt || {}, cond: geo.cond || {}, star: geo.star || {} };
  }
  var scanned = scanAnswerTokens(tokenize(answerJoinedText(pages)));
  var sCount = Object.keys(scanned.key).length;
  if(sCount > geo.count){
    return { key: scanned.key, points: scanned.points, count: sCount, method: "scan",
             sections: null, alt: {}, cond: {}, star: {} };
  }
  return { key: geo.key, points: geo.points, count: geo.count,
           method: geo.count ? "geometric" : "none", sections: geo.sections || null,
           alt: geo.alt || {}, cond: geo.cond || {}, star: geo.star || {} };
}

var KyoteiConvert = {
  esc: esc,
  normalizeDigits: normalizeDigits,
  countJapanese: countJapanese,
  tokenize: tokenize,
  scanAnswerTokens: scanAnswerTokens,
  textItemsFromTextContent: textItemsFromTextContent,
  extractPdfPages: extractPdfPages,
  answerJoinedText: answerJoinedText,
  parseAnswerKeyGeometric: parseAnswerKeyGeometric,
  parseAnswerKeyFromPages: parseAnswerKeyFromPages
};

if(typeof module !== "undefined" && module.exports) module.exports = KyoteiConvert;
global.KyoteiConvert = KyoteiConvert;

})(typeof window !== "undefined" ? window : globalThis);
