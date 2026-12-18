/* ================================================================
   共テ (Kyotei web) — 解答表パース専用モジュール (v11〜)
   ブラウザでは window.KyoteiConvert、Node では module.exports として使う。
   解答PDFの正解・配点パースだけを受け持つ (OCR は使わない)。

   v23: 根本から作り直し。特定レイアウトへの当てはめをやめ、
   「表として読む」方式にした。

   主方式 (table): 見出し語 (解答番号 / 正解 or 解答 / 配点) を探して
   列の意味を決め、解答番号の列を行の軸にしてセル単位で読む。
   セルの中身は結合テキストから解釈するので、数字が分かれていても、
   行の高さがずれていても、「2又は4」「＊」でも読める。
   配点セルが2行にまたがる (一括配点) は、配点の数字が自分の行の
   基準線から大きくずれて隣の行に寄っていることで検出する。

   副方式 (columns): v22 の列クラスタ方式。見出しが見つからない
   PDF 用の保険。

   検証: どちらの結果も「番号が 1 から連続しているか」「配点が
   全問そろっているか」「(N点満点) の宣言と配点合計が一致するか」
   で採点し、良い方を採用する。従来スキャンは最終手段。
   検証で不足が残れば missingPoints / gaps として返し、
   アプリ側が利用者へ知らせる (黙って壊れたシートにしない)。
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
  }).replace(/[①-⑳]/g, function(c){
    return String(c.charCodeAt(0) - 0x2460 + 1);
  });
}
function countJapanese(text){
  var m = String(text).match(/[぀-ゟ゠-ヿ一-鿿]/g);
  return m ? m.length : 0;
}
function cellCenterX(it){ return it.x + (it.w || 0) / 2; }
function cleanText(s){
  return normalizeDigits(String(s || "").replace(/^\s+|\s+$/g, ""));
}

/* ================================================================
   従来スキャン (最終手段)
   ================================================================ */
function tokenize(s){
  return normalizeDigits(s).split(/[^0-9]+/).filter(function(x){ return x.length; })
    .map(function(x){ return parseInt(x, 10); }).filter(function(x){ return !isNaN(x); });
}
function scanAnswerTokens(tokens){
  var key = {}, points = {};
  var expected = 1, i = 0;
  while(i < tokens.length){
    if(tokens[i] === expected){
      var j = i + 1;
      if(j < tokens.length && tokens[j] === expected) j += 1;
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

/* ================================================================
   pdf.js からの items 抽出
   ================================================================ */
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
function answerJoinedText(pages){
  return pages.map(function(pg){
    return pg.items.map(function(it){ return it.str; }).join(" ");
  }).join(" ");
}

/* ================================================================
   共通: 大問見出しと小計、満点宣言
   ================================================================ */
function collectHeads(pages){
  var secTotals = {}, statedTotal = null;
  pages.forEach(function(pg){
    var mid = pg.width / 2;
    var heads = [], subs = [];
    pg.items.forEach(function(it){
      var t = cleanText(it.str);
      var m = t.match(/^第([0-9]+)問$/);
      if(m) heads.push({ no: parseInt(m[1], 10), x: it.x, y: it.y });
      var s = t.match(/^[（(]([0-9]+)[）)]$/);
      if(s) subs.push({ v: parseInt(s[1], 10), x: it.x, y: it.y });
      if(statedTotal == null){
        var tm = normalizeDigits(String(it.str || "")).match(/([0-9]+)点満点/);
        if(tm) statedTotal = parseInt(tm[1], 10);
      }
    });
    /* 第N問や（小計）が複数itemに割れている表向け: 行に結合してから拾う */
    buildLines(pg.items).forEach(function(line){
      var re, m;
      re = /第([0-9]+)問/g;
      while((m = re.exec(line.text)) !== null){
        heads.push({ no: parseInt(m[1], 10),
                     x: spanCenter(line, m.index, m[0].length), y: line.y });
      }
      re = /[（(]([0-9]{1,3})[）)]/g;
      while((m = re.exec(line.text)) !== null){
        subs.push({ v: parseInt(m[1], 10),
                    x: spanCenter(line, m.index, m[0].length), y: line.y });
      }
    });
    heads.sort(function(a, b){ return b.y - a.y; });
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
  });
  return { secTotals: secTotals, statedTotal: statedTotal };
}

/* 大問の範囲: 小計と配点累積の一致で区切る (全問そろった時だけ採用) */
function computeSections(key, points, secTotals){
  var secNos = Object.keys(secTotals).map(function(k){ return parseInt(k, 10); })
    .sort(function(a, b){ return a - b; });
  var totalCount = Object.keys(key).length;
  if(secNos.length < 2 || totalCount < 3) return null;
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
  return (okSec && n === totalCount + 1) ? groups : null;
}

/* 小計がない表向け: 各行の大問ラベル (第N問) から範囲を決める。
   ラベルは行内に横書きの場合と、大問列に縦書き (第/数字/問) の
   場合がある。全解答番号にラベルが付き、番号順に大問が単調に
   進む時だけ採用する。 */
function sectionsFromRowLabels(pages, key){
  var maxNo = 0;
  Object.keys(key).forEach(function(k){ maxNo = Math.max(maxNo, parseInt(k, 10)); });
  if(maxNo < 3) return null;
  var secOf = {};
  pages.forEach(function(pg){
    var lines = buildLines(pg.items);
    detectBlocks(pg).forEach(function(block){
      pg.items.forEach(function(it){
        var t = cleanText(it.str);
        if(!/^[0-9]+$/.test(t)) return;
        var v = parseInt(t, 10);
        if(v < 1 || v > maxNo || key[v] == null || secOf[v] != null) return;
        if(it.y >= block.headerY - 4) return;
        if(Math.abs(cellCenterX(it) - block.ansCx) > 22) return;
        var sec = null;
        /* 横書きラベル: 同じ行の左側にある 第N問 */
        lines.forEach(function(line){
          if(sec != null || Math.abs(line.y - it.y) > 8) return;
          var re = /第([0-9]+)問/g, m;
          while((m = re.exec(line.text)) !== null){
            var cx = spanCenter(line, m.index, m[0].length);
            if(cx != null && cx < block.ansCx - 10) sec = parseInt(m[1], 10);
          }
        });
        /* 縦書きラベル: 第 (上) / 数字 (行と同じ高さ) / 問 (下) */
        if(sec == null){
          pg.items.forEach(function(dai){
            if(sec != null || cleanText(dai.str) !== "第") return;
            if(dai.x >= block.ansCx - 10) return;
            var dyTop = dai.y - it.y;
            if(dyTop < 5 || dyTop > 35) return;
            var digit = null, mon = false;
            pg.items.forEach(function(jt){
              if(Math.abs(jt.x - dai.x) > 4) return;
              var jt2 = cleanText(jt.str);
              if(/^[0-9]$/.test(jt2) && Math.abs(jt.y - it.y) <= 8)
                digit = parseInt(jt2, 10);
              var dyBot = it.y - jt.y;
              if(jt2 === "問" && dyBot >= 5 && dyBot <= 35) mon = true;
            });
            if(digit != null && mon) sec = digit;
          });
        }
        if(sec != null) secOf[v] = sec;
      });
    });
  });
  var groups = [], prev = 0;
  for(var n = 1; n <= maxNo; n++){
    if(secOf[n] == null || secOf[n] < prev) return null;
    if(secOf[n] !== prev){
      groups.push({ label: "第" + secOf[n] + "問", from: n, to: n });
      prev = secOf[n];
    } else {
      groups[groups.length - 1].to = n;
    }
  }
  return groups.length >= 2 ? groups : null;
}

/* ＊ の脚注 (連動問題) を全文から拾い、＊ の行へ割り当てる。
   依存先そのものには割り当てず、依存先の直後の ＊ を優先する。 */
function attachCond(pages, star){
  var cond = {};
  var starNos = Object.keys(star).map(function(k){ return parseInt(k, 10); })
    .sort(function(a, b){ return a - b; });
  if(!starNos.length) return { cond: cond, star: star };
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
  return { cond: cond, star: star };
}

/* 結果の検証情報: 番号の抜けと、配点が読めなかった問 */
function qualityOf(key, points, pair){
  var ks = Object.keys(key).map(function(k){ return parseInt(k, 10); });
  var maxNo = ks.length ? Math.max.apply(null, ks) : 0;
  var gaps = [], missingPoints = [];
  for(var n = 1; n <= maxNo; n++){
    if(key[n] == null) gaps.push(n);
    else if(points[n] == null && !(pair && pair[n] != null)) missingPoints.push(n);
  }
  return { maxNo: maxNo, gaps: gaps, missingPoints: missingPoints };
}
function keyCoverage(parsed){
  var ks = Object.keys(parsed.key).map(function(k){ return parseInt(k, 10); });
  if(!ks.length) return 0;
  var max = Math.max.apply(null, ks);
  return ks.length / max;
}
function scoreParse(parsed, statedTotal){
  var q = qualityOf(parsed.key, parsed.points, parsed.pair);
  var sum = 0;
  Object.keys(parsed.points).forEach(function(k){ sum += parsed.points[k] || 0; });
  var s = keyCoverage(parsed) * 100 - q.gaps.length * 5 - q.missingPoints.length * 2;
  if(statedTotal != null && sum === statedTotal) s += 10;
  if(parsed.sections) s += 5;
  return s;
}
function finishParse(raw, method, secTotals, pages){
  raw.method = method;
  raw.count = Object.keys(raw.key).length;
  raw.sections = computeSections(raw.key, raw.points, secTotals) ||
    (pages ? sectionsFromRowLabels(pages, raw.key) : null);
  var q = qualityOf(raw.key, raw.points, raw.pair);
  raw.gaps = q.gaps;
  raw.missingPoints = q.missingPoints;
  return raw;
}

/* ================================================================
   主方式: 見出し基準の表読み取り
   ================================================================ */
/* items を行 (y 近接) にまとめ、各行について空白を除いた文字列と
   文字ごとの中心 x を返す (見出し語の位置特定用) */
function buildLines(items){
  var sorted = items.slice().sort(function(a, b){ return (b.y - a.y) || (a.x - b.x); });
  var lines = [];
  sorted.forEach(function(it){
    var line = lines[lines.length - 1];
    if(line && Math.abs(line.y - it.y) <= 3) line.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  });
  lines.forEach(function(line){
    line.items.sort(function(a, b){ return a.x - b.x; });
    var chars = [];
    line.items.forEach(function(it){
      var raw = String(it.str || "");
      var norm = normalizeDigits(raw);
      var len = Math.max(1, raw.length);
      for(var i = 0; i < norm.length; i++){
        var ch = norm[i];
        if(ch === " " || ch === "　") continue;
        chars.push({ ch: ch, cx: it.x + (it.w || 0) * (i + 0.5) / len });
      }
    });
    line.text = chars.map(function(c){ return c.ch; }).join("");
    line.chars = chars;
  });
  return lines;
}
function spanCenter(line, start, len){
  var a = line.chars[start], b = line.chars[start + len - 1];
  if(!a || !b) return null;
  return (a.cx + b.cx) / 2;
}
/* 見出し行から表ブロック (列の中心 x 群) を検出する */
function detectBlocks(pg){
  var blocks = [];
  buildLines(pg.items).forEach(function(line){
    var idx = 0;
    while(true){
      var p = line.text.indexOf("解答番号", idx);
      if(p < 0) break;
      var ansCx = spanCenter(line, p, 4);
      var corCx = null, ptsCx = null;
      var restBase = p + 4;
      var pc = line.text.indexOf("正解", restBase);
      if(pc < 0) pc = line.text.indexOf("解答", restBase);
      if(pc >= 0){
        corCx = spanCenter(line, pc, 2);
        var pp = line.text.indexOf("配点", pc + 2);
        if(pp >= 0) ptsCx = spanCenter(line, pp, 2);
      }
      if(ansCx != null && corCx != null){
        blocks.push({ ansCx: ansCx, corCx: corCx, ptsCx: ptsCx, headerY: line.y });
      }
      idx = p + 4;
    }
  });
  if(blocks.length) return blocks;
  /* 二段見出し (解答/番号・正/解・配/点 が上下に分かれる表) */
  function stacked(top, bottom){
    var out = [];
    pg.items.forEach(function(it){
      if(cleanText(it.str) !== top) return;
      pg.items.forEach(function(jt){
        if(cleanText(jt.str) !== bottom) return;
        var dy = it.y - jt.y;
        if(dy > 0 && dy < 30 && Math.abs(cellCenterX(it) - cellCenterX(jt)) < 15){
          out.push({ cx: cellCenterX(jt), y: jt.y });
        }
      });
    });
    return out;
  }
  stacked("解答", "番号").forEach(function(ans){
    var cor = stacked("正", "解").filter(function(c){
      return c.cx > ans.cx && Math.abs(c.y - ans.y) < 5;
    })[0];
    if(!cor) cor = stacked("解", "答").filter(function(c){
      return c.cx > ans.cx && Math.abs(c.y - ans.y) < 5;
    })[0];
    if(!cor) return;
    var pts = stacked("配", "点").filter(function(c){
      return c.cx > cor.cx && Math.abs(c.y - ans.y) < 5;
    })[0];
    blocks.push({ ansCx: ans.cx, corCx: cor.cx,
                  ptsCx: pts ? pts.cx : null, headerY: ans.y });
  });
  return blocks;
}

var COL_WIN = 22; /* 列の中心からセルとみなす横幅 (±pt) */

function parseAnswerKeyTable(pages){
  var key = {}, points = {}, alt = {}, star = {}, pair = {};
  pages.forEach(function(pg){
    /* 脚注などの小さい数字を混ぜないための高さ基準 (ページ内の数字の中央値) */
    var digitHs = [];
    pg.items.forEach(function(it){
      if(/^[0-9]+$/.test(cleanText(it.str))) digitHs.push(it.h || 10);
    });
    digitHs.sort(function(a, b){ return a - b; });
    var medDigitH = digitHs.length ? digitHs[Math.floor(digitHs.length / 2)] : 10;
    function hOk(it){ return (it.h || 10) >= 0.85 * medDigitH; }
    /* 列の中心は見出し位置で当たりを付け、実際の数字の集まりで補正する
       (見出し語が列より幅広く、中心がずれる形式があるため) */
    function refineCx(headerCx, headerY){
      var cands = [];
      pg.items.forEach(function(it){
        if(it.y >= headerY - 4 || !hOk(it)) return;
        if(!/^[0-9]+$/.test(cleanText(it.str))) return;
        var cx = cellCenterX(it);
        if(Math.abs(cx - headerCx) <= 45) cands.push({ cx: cx, v: parseInt(cleanText(it.str), 10) });
      });
      if(!cands.length) return headerCx;
      cands.sort(function(a, b){ return a.cx - b.cx; });
      var clusters = [];
      cands.forEach(function(c){
        var cl = clusters[clusters.length - 1];
        if(cl && c.cx - cl.maxCx <= 13){ cl.items.push(c); cl.maxCx = c.cx; }
        else clusters.push({ items: [c], maxCx: c.cx });
      });
      /* 見出し中心に最も近いクラスタを採る (距離は 15pt 単位で丸め、
         同程度なら異なり値が多い方)。配点列 (異なり値が少ない) を
         正解列と取り違えないための順序。 */
      var best = null, bestRank = null;
      clusters.forEach(function(cl){
        var seen = {}, sum = 0;
        cl.items.forEach(function(c){ seen[c.v] = true; sum += c.cx; });
        var mean = sum / cl.items.length;
        var rank = [Math.round(Math.abs(mean - headerCx) / 15),
                    -Object.keys(seen).length, -cl.items.length];
        if(!bestRank || rank[0] < bestRank[0] ||
           (rank[0] === bestRank[0] && (rank[1] < bestRank[1] ||
            (rank[1] === bestRank[1] && rank[2] < bestRank[2])))){
          best = mean; bestRank = rank;
        }
      });
      return best != null ? best : headerCx;
    }
    detectBlocks(pg).forEach(function(block){
      block.ansCx = refineCx(block.ansCx, block.headerY);
      block.corCx = refineCx(block.corCx, block.headerY);
      if(block.ptsCx != null) block.ptsCx = refineCx(block.ptsCx, block.headerY);
      /* 行の軸: 解答番号列の純数字 (見出しより下) */
      var anchors = [];
      pg.items.forEach(function(it){
        if(Math.abs(cellCenterX(it) - block.ansCx) > COL_WIN) return;
        if(it.y >= block.headerY - 4 || !hOk(it)) return;
        var t = cleanText(it.str);
        if(!/^[0-9]+$/.test(t)) return;
        var v = parseInt(t, 10);
        if(v >= 1 && v <= 300) anchors.push({ v: v, y: it.y });
      });
      anchors.sort(function(a, b){ return b.y - a.y; });
      var rows = [], seenRow = {};
      anchors.forEach(function(a){
        if(seenRow[a.v]) return;
        seenRow[a.v] = true;
        rows.push(a);
      });
      if(!rows.length) return;
      var diffs = [];
      for(var i = 0; i + 1 < rows.length; i++) diffs.push(rows[i].y - rows[i + 1].y);
      diffs = diffs.filter(function(d){ return d > 2 && d < 80; })
        .sort(function(a, b){ return a - b; });
      var medSpacing = diffs.length ? diffs[Math.floor(diffs.length / 2)] : 16;
      function cellItems(cx, top, bottom){
        if(cx == null) return [];
        return pg.items.filter(function(it){
          return Math.abs(cellCenterX(it) - cx) <= COL_WIN && it.y <= top && it.y > bottom && hOk(it);
        }).sort(function(a, b){ return a.x - b.x; });
      }
      function cellText(items){
        return normalizeDigits(items.map(function(it){ return it.str; }).join(""))
          .replace(/[\s　]+/g, "");
      }
      var rowInfo = [];
      rows.forEach(function(r, ri){
        var top = ri === 0 ? r.y + medSpacing / 2 : (rows[ri - 1].y + r.y) / 2;
        var bottom = ri === rows.length - 1 ? r.y - medSpacing / 2 : (r.y + rows[ri + 1].y) / 2;
        rowInfo.push({ no: r.v, y: r.y, top: top, bottom: bottom, ptsItemY: null, ptsVal: null });
      });
      rowInfo.forEach(function(r){
        if(key[r.no] != null) return;
        /* --- 正解セル --- */
        var corText = cellText(cellItems(block.corCx, r.top, r.bottom));
        var am = corText.match(/^([0-9]+)又は([0-9]+)$/);
        if(!am) am = corText.match(/([0-9])又は([0-9])/);
        if(am && +am[1] >= 1 && +am[1] <= 20 && +am[2] >= 1 && +am[2] <= 20){
          key[r.no] = parseInt(am[1], 10);
          alt[r.no] = [parseInt(am[1], 10), parseInt(am[2], 10)];
        } else if(corText.indexOf("＊") >= 0 || corText.indexOf("*") >= 0 ||
                  corText.length > 7 || corText.indexOf("場合") >= 0 ||
                  corText.indexOf("解答番号") >= 0){
          key[r.no] = 0;
          star[r.no] = true;
        } else {
          var nm = corText.match(/^([0-9]+)$/);
          if(nm && +nm[1] >= 1 && +nm[1] <= 20) key[r.no] = +nm[1];
          else { key[r.no] = 0; star[r.no] = true; }
        }
        /* --- 配点セル --- */
        if(block.ptsCx != null){
          var ptsItems = cellItems(block.ptsCx, r.top, r.bottom);
          for(var pi = 0; pi < ptsItems.length; pi++){
            var pm = normalizeDigits(String(ptsItems[pi].str || "")).match(/([0-9]+)/);
            if(pm && +pm[1] >= 1 && +pm[1] <= 30){
              r.ptsVal = +pm[1];
              r.ptsItemY = ptsItems[pi].y;
              points[r.no] = r.ptsVal;
              break;
            }
          }
        }
      });
      /* --- 一括配点: 配点が無い行の隣に、基準線から大きくずれた
             配点数字がある行があれば、その2行で一括とみなす --- */
      rowInfo.forEach(function(r, ri){
        if(points[r.no] != null || key[r.no] == null) return;
        [ri - 1, ri + 1].forEach(function(si){
          if(points[r.no] != null) return;
          var s = rowInfo[si];
          if(!s || s.ptsVal == null || s.ptsItemY == null || points[s.no] == null) return;
          var offset = s.ptsItemY - s.y;
          if(Math.abs(offset) > Math.max(3, 0.3 * medSpacing) &&
             Math.sign(offset) === Math.sign(r.y - s.y)){
            var first = Math.min(r.no, s.no), second = Math.max(r.no, s.no);
            points[first] = s.ptsVal;
            points[second] = 0;
            pair[second] = first;
            if(second === s.no) s.ptsVal = s.ptsVal; /* 値は first へ移した */
          }
        });
      });
    });
  });
  var ac = attachCond(pages, star);
  return { key: key, points: points, alt: alt, cond: ac.cond, star: ac.star, pair: pair };
}

/* ================================================================
   副方式: 列クラスタ方式 (v22)。見出しが読めない PDF 用の保険。
   ================================================================ */
function parseAnswerKeyColumns(pages){
  var key = {}, points = {}, alt = {}, star = {};
  pages.forEach(function(pg){
    var mid = pg.width / 2;
    var cells = [];
    var consumed = {};
    var altTrios = [];
    pg.items.forEach(function(it, idx){
      var t = cleanText(it.str);
      if(t !== "又は") return;
      var left = null, right = null;
      pg.items.forEach(function(jt, jdx){
        if(jdx === idx || consumed[jdx]) return;
        var jt2 = cleanText(jt.str);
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
    pg.items.forEach(function(it, idx){
      if(consumed[idx]) return;
      var t = cleanText(it.str);
      var cx = cellCenterX(it);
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
          key[ansNo] = 0;
          star[ansNo] = true;
        }
        if(pts && pts.kind === "num" && pts.v >= 1 && pts.v <= 30) points[ansNo] = pts.v;
      });
    });
  });
  var ac = attachCond(pages, star);
  return { key: key, points: points, alt: alt, cond: ac.cond, star: ac.star, pair: {} };
}

/* ================================================================
   統合: 表方式 → 列方式 → 従来スキャンの順に検証し、最良を採用
   ================================================================ */
function parseAnswerKeyFromPages(pages){
  var heads = collectHeads(pages);
  var table = finishParse(parseAnswerKeyTable(pages), "table", heads.secTotals, pages);
  if(table.count >= 3 && keyCoverage(table) >= 0.9 &&
     scoreParse(table, heads.statedTotal) >= 95){
    return table;
  }
  var cols = finishParse(parseAnswerKeyColumns(pages), "columns", heads.secTotals, pages);
  var best = scoreParse(cols, heads.statedTotal) > scoreParse(table, heads.statedTotal) ? cols : table;
  if(best.count >= 3 && keyCoverage(best) >= 0.9) return best;
  var scanned = scanAnswerTokens(tokenize(answerJoinedText(pages)));
  var scanParsed = finishParse({ key: scanned.key, points: scanned.points,
    alt: {}, cond: {}, star: {}, pair: {} }, "scan", heads.secTotals, pages);
  if(scoreParse(scanParsed, heads.statedTotal) > scoreParse(best, heads.statedTotal)) best = scanParsed;
  return best;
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
  parseAnswerKeyGeometric: parseAnswerKeyTable,
  parseAnswerKeyFromPages: parseAnswerKeyFromPages
};

if(typeof module !== "undefined" && module.exports) module.exports = KyoteiConvert;
global.KyoteiConvert = KyoteiConvert;

})(typeof window !== "undefined" ? window : globalThis);
