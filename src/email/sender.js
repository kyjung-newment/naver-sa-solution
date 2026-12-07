const nodemailer = require('nodemailer');

// 다우오피스 SMTP 서버 폴백 순서
const DAOU_SMTP_FALLBACKS = [
  { host: 'outbound.daouoffice.com', port: 465, secure: true },
  { host: 'send.daouoffice.com', port: 465, secure: true },
  { host: 'outbound.daouoffice.com', port: 587, secure: false },
  { host: 'send.daouoffice.com', port: 587, secure: false },
  { host: 'smtp.daouoffice.com', port: 465, secure: true },
  { host: 'smtp.daouoffice.com', port: 587, secure: false },
];

function createTransporter(host, port, user, pass) {
  pass = require('../security/secretBox').open(pass);
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
  });
}

// 인증(비밀번호) 오류는 서버를 바꿔도 동일하므로 폴백 순회가 무의미 — 즉시 중단해 크론 시간 예산 보호
function isAuthError(e) {
  return e && (e.code === 'EAUTH' || e.responseCode === 535 || e.responseCode === 553 || /auth/i.test(String(e.message || '')));
}

async function sendMailWithFallback(account, mailOptions) {
  const primaryHost = account.email_host || 'outbound.daouoffice.com';
  const primaryPort = parseInt(account.email_port) || 465;
  const user = account.email_user;
  const pass = account.email_pass;

  // 1차: 설정된 서버로 시도
  try {
    const t = createTransporter(primaryHost, primaryPort, user, pass);
    await t.sendMail(mailOptions);
    console.log(`📧 SMTP 성공: ${primaryHost}:${primaryPort}`);
    return;
  } catch (e) {
    console.warn(`⚠️ SMTP 실패 (${primaryHost}:${primaryPort}): ${e.message}`);
    if (isAuthError(e)) throw new Error(`SMTP 인증 실패(${user}): ${e.message} — 다우오피스 비밀번호를 확인하세요`);
  }

  // 2차 폴백: 다우오피스 계열 호스트면 다우 서버 순회, 그 외(Gmail 등 전역 발신)는 보조 포트만 재시도
  const isDaou = /daouoffice\.com$/i.test(primaryHost);
  const fallbacks = isDaou
    ? DAOU_SMTP_FALLBACKS
    : [{ host: primaryHost, port: primaryPort === 465 ? 587 : 465, secure: primaryPort !== 465 }];
  for (const fb of fallbacks) {
    if (fb.host === primaryHost && fb.port === primaryPort) continue;
    try {
      const t = createTransporter(fb.host, fb.port, user, pass);
      await t.sendMail(mailOptions);
      console.log(`📧 SMTP 폴백 성공: ${fb.host}:${fb.port}`);
      return;
    } catch (e) {
      console.warn(`⚠️ SMTP 폴백 실패 (${fb.host}:${fb.port}): ${e.message}`);
      if (isAuthError(e)) throw new Error(`SMTP 인증 실패(${user}): ${e.message} — ${isDaou ? '다우오피스 비밀번호' : '앱 비밀번호'}를 확인하세요`);
    }
  }

  throw new Error(`모든 SMTP 서버 연결 실패. 마지막 시도: ${fallbacks.map(f => f.host + ':' + f.port).join(', ')}`);
}

// 발송 전 SMTP 로그인 사전 검증 (메일 발송 없음) — 실패 시 무거운 리포트 생성을 건너뛰어 크론 예산 절약
async function verifySmtpAuth(account) {
  if (!account.email_user || !account.email_pass) {
    return { ok: false, error: '발신 SMTP 미설정 — 내 정보에서 다우오피스 계정을 설정하세요' };
  }
  const host = account.email_host || 'outbound.daouoffice.com';
  const pwLabel = /daouoffice\.com$/i.test(host) ? '다우오피스 비밀번호' : '앱 비밀번호';
  const t = createTransporter(host, parseInt(account.email_port) || 465, account.email_user, account.email_pass);
  try {
    await t.verify();
    return { ok: true };
  } catch (e) {
    if (isAuthError(e)) return { ok: false, error: `SMTP 인증 실패(${account.email_user}): ${e.message} — ${pwLabel}를 확인하세요` };
    // 접속 장애(일시적)는 발송 자체를 막지 않음 — sendMailWithFallback의 폴백에 맡김
    return { ok: true, warning: e.message };
  } finally {
    try { t.close(); } catch (_) {}
  }
}

// ─── 포맷 헬퍼 ────────────────────────────────────────────────────
const f = {
  num: n => Number(n || 0).toLocaleString('ko-KR'),
  pct: n => `${Number(n || 0).toFixed(2)}%`,
  won: n => `₩${Number(n || 0).toLocaleString('ko-KR')}`,
  rank: n => n ? `${Number(n).toFixed(1)}` : '-',
};

function trendBadge(curr, prev) {
  if (prev === null || prev === undefined) return '';
  const diff = curr - prev;
  if (diff > 0) return `<span style="color:#16a34a;font-size:11px">▲${f.num(Math.abs(diff))}</span>`;
  if (diff < 0) return `<span style="color:#dc2626;font-size:11px">▼${f.num(Math.abs(diff))}</span>`;
  return `<span style="color:#9ca3af;font-size:11px">-</span>`;
}

// ─── CSS 바 차트 (이메일 호환) ──────────────────────────────────────
function barChart(items, maxVal, color = '#3b82f6') {
  if (!maxVal) maxVal = 1;
  return items.map(it => {
    const w = Math.max(Math.round(it.value / maxVal * 100), 1);
    return `<div style="margin-bottom:6px;display:flex;align-items:center;gap:8px">
      <div style="width:90px;font-size:11px;color:#374151;text-align:right;flex-shrink:0">${it.label}</div>
      <div style="flex:1;background:#f3f4f6;border-radius:4px;height:18px;overflow:hidden">
        <div style="width:${w}%;background:${color};height:100%;border-radius:4px;min-width:2px"></div>
      </div>
      <div style="width:75px;font-size:11px;font-weight:600;text-align:right;flex-shrink:0">${it.display}</div>
    </div>`;
  }).join('');
}

// ─── 테이블 생성 헬퍼 ──────────────────────────────────────────────
function makeTable(headers, rows) {
  const thStyle = 'padding:8px 10px;font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:.03em;border-bottom:2px solid #e5e7eb;background:#f9fafb';
  const tdStyle = 'padding:8px 10px;font-size:12px;border-bottom:1px solid #f3f4f6';

  let html = '<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;font-size:12px">';
  html += '<thead><tr>';
  headers.forEach(h => {
    const align = h.align || 'left';
    html += `<th style="${thStyle};text-align:${align}">${h.label}</th>`;
  });
  html += '</tr></thead><tbody>';
  rows.forEach((row, i) => {
    const bg = i % 2 === 0 ? '#ffffff' : '#fafbfc';
    html += `<tr style="background:${bg}">`;
    row.forEach((cell, j) => {
      const align = headers[j]?.align || 'left';
      const color = cell.color || '#111827';
      const bold = cell.bold ? 'font-weight:600;' : '';
      const val = typeof cell === 'object' ? cell.v : cell;
      html += `<td style="${tdStyle};text-align:${align};color:${color};${bold}">${val}</td>`;
    });
    html += '</tr>';
  });
  html += '</tbody></table>';
  return html;
}

// ─── 섹션 래퍼 ────────────────────────────────────────────────────
function section(title, icon, content) {
  return `
  <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;margin-bottom:16px;overflow:hidden">
    <div style="padding:14px 20px;border-bottom:1px solid #f3f4f6;display:flex;align-items:center;gap:8px">
      <span style="font-size:16px">${icon}</span>
      <span style="font-size:14px;font-weight:700;color:#111827">${title}</span>
    </div>
    <div style="padding:16px 20px">${content}</div>
  </div>`;
}

// ─── 메인 HTML 리포트 빌더 ─────────────────────────────────────────
function buildHtmlReport({ type, period, accountName, data, prevData, dateRange, prevRange, isCustom }) {
  // 기간 선택(맞춤) 리포트는 '월간/주간' 대신 '맞춤'으로 표기 (수신자 혼동 방지)
  const typeLabel = isCustom ? '맞춤' : ({ daily: '일간', weekly: '주간', monthly: '월간' }[type] || type);
  const now = new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric' });
  const t = data.total;
  const pt = prevData?.total || null;

  // ── 공통 테이블 헤더 ────────────────────────────────────────────
  const metricHeaders = [
    { label: '총비용', align: 'right' },
    { label: '노출수', align: 'right' },
    { label: '클릭수', align: 'right' },
    { label: 'CPC', align: 'right' },
    { label: 'CTR', align: 'right' },
    { label: '구매완료', align: 'right' },
    { label: '구매매출', align: 'right' },
    { label: 'ROAS', align: 'right' },
  ];

  function metricRow(d) {
    return [
      { v: f.won(d.cost) },
      { v: f.num(d.imp) },
      { v: f.num(d.clk), color: '#1d4ed8', bold: true },
      { v: f.won(d.cpc) },
      { v: f.pct(d.ctr) },
      { v: f.num(d.purchaseCnt), color: '#16a34a', bold: true },
      { v: f.won(d.purchaseAmt), color: '#16a34a' },
      { v: d.roas + '%', color: d.roas >= 100 ? '#16a34a' : '#dc2626', bold: true },
    ];
  }

  // ══════════════════════════════════════════════════════════════
  // 1. 헤더
  // ══════════════════════════════════════════════════════════════
  let html = `<!DOCTYPE html><html lang="ko"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${accountName} ${typeLabel} 리포트</title>
<style>*{box-sizing:border-box}body{margin:0;padding:0;background:#f0f2f5;font-family:'Apple SD Gothic Neo','Noto Sans KR','Malgun Gothic',sans-serif;color:#111827;font-size:13px}</style>
</head><body>
<div style="max-width:900px;margin:0 auto;padding:20px 12px">

<!-- 헤더 배너 -->
<div style="background:linear-gradient(135deg,#03c75a,#02a84e);border-radius:14px 14px 0 0;padding:28px 28px 22px">
  <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px">
    <div>
      <p style="margin:0;color:rgba(255,255,255,0.7);font-size:12px;letter-spacing:.05em">NAVER SEARCH AD REPORT</p>
      <h1 style="margin:6px 0 0;color:#fff;font-size:22px;font-weight:800">${accountName} · ${typeLabel} 성과 리포트</h1>
      <p style="margin:8px 0 0;color:rgba(255,255,255,0.85);font-size:13px">📅 ${period}</p>
    </div>
    <div style="text-align:right">
      <p style="margin:0;color:rgba(255,255,255,0.6);font-size:11px">발송일</p>
      <p style="margin:2px 0 0;color:#fff;font-size:13px;font-weight:600">${now}</p>
    </div>
  </div>
</div>
`;

  // ══════════════════════════════════════════════════════════════
  // 2. 요약 KPI 카드
  // ══════════════════════════════════════════════════════════════
  const kpiCards = [
    { icon: '💰', label: '총비용', value: f.won(t.cost), trend: pt ? trendBadge(t.cost, pt.cost) : '', color: '#ef4444' },
    { icon: '👁', label: '노출수', value: f.num(t.imp), trend: pt ? trendBadge(t.imp, pt.imp) : '' },
    { icon: '🖱', label: '클릭수', value: f.num(t.clk), trend: pt ? trendBadge(t.clk, pt.clk) : '', color: '#2563eb' },
    { icon: '📊', label: 'CTR', value: f.pct(t.ctr), trend: '' },
    { icon: '💵', label: 'CPC', value: f.won(t.cpc), trend: '' },
    { icon: '🛒', label: '구매완료전환매출', value: f.won(t.purchaseAmt), trend: pt ? trendBadge(t.purchaseAmt, pt.purchaseAmt) : '', color: '#16a34a' },
    { icon: '📈', label: 'ROAS', value: t.roas + '%', trend: '', color: t.roas >= 100 ? '#16a34a' : '#ef4444' },
    { icon: '🔄', label: '구매완료전환수', value: f.num(t.purchaseCnt), trend: pt ? trendBadge(t.purchaseCnt, pt.purchaseCnt) : '' },
    { icon: '✅', label: '전환율', value: f.pct(t.clk ? (t.purchaseCnt / t.clk) * 100 : 0), trend: '', color: '#16a34a' },
    { icon: '🎯', label: '전환당비용', value: f.won(t.purchaseCnt ? t.cost / t.purchaseCnt : 0), trend: '' },
  ];

  html += `<div style="background:#fff;border-left:1px solid #e5e7eb;border-right:1px solid #e5e7eb;padding:20px 20px 10px">
  <table width="100%" cellspacing="0" cellpadding="0"><tr>`;
  kpiCards.forEach((card, i) => {
    if (i > 0 && i % 5 === 0) html += '</tr></table><table width="100%" cellspacing="0" cellpadding="0" style="margin-top:8px"><tr>';
    html += `<td style="width:20%;padding:4px 5px;vertical-align:top">
      <table width="100%" cellspacing="0" cellpadding="0" style="background:#f9fafb;border-radius:10px;border:1px solid #f0f0f0;height:110px">
        <tr><td style="text-align:center;padding:12px 8px;vertical-align:middle">
          <div style="font-size:18px;margin-bottom:4px">${card.icon}</div>
          <div style="font-size:10px;color:#6b7280;margin-bottom:3px;text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">${card.label}</div>
          <div style="font-size:17px;font-weight:800;color:${card.color || '#111827'}">${card.value}</div>
          ${card.trend ? `<div style="margin-top:2px;font-size:11px">${card.trend}</div>` : ''}
        </td></tr>
      </table>
    </td>`;
  });
  html += '</tr></table></div>';

  // ══════════════════════════════════════════════════════════════
  // 3. 캠페인별 성과
  // ══════════════════════════════════════════════════════════════
  const campEntries = Object.entries(data.byCampaign).sort((a, b) => b[1].cost - a[1].cost);
  if (campEntries.length > 0) {
    const maxCost = Math.max(...campEntries.map(([, d]) => d.cost), 1);
    const chartHtml = barChart(
      campEntries.map(([, d]) => ({ label: d.name, value: d.cost, display: f.won(d.cost) })),
      maxCost, '#ef4444'
    );

    const rows = campEntries.map(([, d]) => [{ v: d.name, bold: true }, ...metricRow(d)]);
    // 합계 행 추가
    rows.push([{ v: '합계', bold: true, color: '#111827', bg: '#f1f5f9' }, ...metricRow(data.total).map(c => ({ ...c, bg: '#f1f5f9', bold: true }))]);
    const tableHtml = makeTable([{ label: '캠페인', align: 'left' }, ...metricHeaders], rows);

    html += section('캠페인별 성과', '📋', `
      <div style="margin-bottom:16px">${chartHtml}</div>
      <div style="overflow-x:auto">${tableHtml}</div>
    `);
  }

  // ══════════════════════════════════════════════════════════════
  // 3-1. 기간비교 (주간/월간만)
  // ══════════════════════════════════════════════════════════════
  if (prevData && type !== 'daily') {
    function fmtRange(r) {
      if (!r) return '';
      const a = (r.since || '').replace(/-/g, '.'); const b = (r.until || '').replace(/-/g, '.');
      return a === b ? a : `${a}~${b}`;
    }
    const currLabel = isCustom ? `당기 (${fmtRange(dateRange)})` : ({ weekly: '금주', monthly: '당월' }[type] || '당기');
    const prevLabelStr = isCustom ? `전기 (${fmtRange(prevRange)})` : ({ weekly: '전주', monthly: '전월' }[type] || '전기');
    const cmpLabel = isCustom ? '전기 대비' : ({ weekly: '전주 대비', monthly: '전월 대비' }[type] || '전기 대비');

    function cmpBadge(curr, prev) {
      if (!prev) return '';
      const diff = curr - prev;
      const pct = prev !== 0 ? Math.round((curr - prev) / Math.abs(prev) * 100) : (curr > 0 ? 100 : 0);
      if (diff > 0) return `<span style="color:#16a34a;font-size:11px">▲${pct}%</span>`;
      if (diff < 0) return `<span style="color:#dc2626;font-size:11px">▼${Math.abs(pct)}%</span>`;
      return `<span style="color:#9ca3af;font-size:11px">-</span>`;
    }

    // 캠페인유형별 비교
    const currCt = data.byCampaignType || {};
    const prevCt = prevData.byCampaignType || {};
    const allTypes = [...new Set([...Object.keys(currCt), ...Object.keys(prevCt)])];
    if (allTypes.length > 0) {
      const cmpHeaders = [
        { label: '유형', align: 'left' },
        { label: '기간', align: 'center' },
        { label: '총비용', align: 'right' },
        { label: '노출수', align: 'right' },
        { label: '클릭수', align: 'right' },
        { label: 'CTR', align: 'right' },
        { label: 'CPC', align: 'right' },
        { label: '구매전환', align: 'right' },
        { label: '구매매출', align: 'right' },
        { label: 'ROAS', align: 'right' },
      ];
      const emptyM = { cost: 0, imp: 0, clk: 0, ctr: 0, cpc: 0, purchaseCnt: 0, purchaseAmt: 0, roas: 0 };
      const cmpRows = [];
      for (const tp of allTypes) {
        const c = currCt[tp] || emptyM;
        const p = prevCt[tp] || emptyM;
        cmpRows.push([
          { v: tp, bold: true }, { v: currLabel },
          { v: f.won(c.cost) }, { v: f.num(c.imp) }, { v: f.num(c.clk), color: '#1d4ed8', bold: true },
          { v: f.pct(c.ctr) }, { v: f.won(c.cpc) },
          { v: f.num(c.purchaseCnt), color: '#16a34a', bold: true }, { v: f.won(c.purchaseAmt), color: '#16a34a' },
          { v: c.roas + '%', color: c.roas >= 100 ? '#16a34a' : '#dc2626', bold: true },
        ]);
        cmpRows.push([
          { v: tp, color: '#9ca3af' }, { v: prevLabelStr, color: '#9ca3af' },
          { v: f.won(p.cost), color: '#9ca3af' }, { v: f.num(p.imp), color: '#9ca3af' }, { v: f.num(p.clk), color: '#9ca3af' },
          { v: f.pct(p.ctr), color: '#9ca3af' }, { v: f.won(p.cpc), color: '#9ca3af' },
          { v: f.num(p.purchaseCnt), color: '#9ca3af' }, { v: f.won(p.purchaseAmt), color: '#9ca3af' },
          { v: p.roas + '%', color: '#9ca3af' },
        ]);
        cmpRows.push([
          { v: '' }, { v: cmpLabel, color: '#6b7280' },
          { v: cmpBadge(c.cost, p.cost) }, { v: cmpBadge(c.imp, p.imp) }, { v: cmpBadge(c.clk, p.clk) },
          { v: cmpBadge(c.ctr, p.ctr) }, { v: cmpBadge(c.cpc, p.cpc) },
          { v: cmpBadge(c.purchaseCnt, p.purchaseCnt) }, { v: cmpBadge(c.purchaseAmt, p.purchaseAmt) },
          { v: cmpBadge(c.roas, p.roas) },
        ]);
      }
      const cmpTable = makeTable(cmpHeaders, cmpRows);
      html += section(`캠페인유형별 ${cmpLabel}`, '📊', `<div style="overflow-x:auto">${cmpTable}</div>`);
    }

    // 광고그룹별 비교 (Top 10)
    const currAg = data.byAdgroup || {};
    const prevAg = prevData.byAdgroup || {};
    const allAgIds = [...new Set([...Object.keys(currAg), ...Object.keys(prevAg)])];
    const sortedAg = allAgIds.sort((a, b) => ((currAg[b]||{}).cost||0) - ((currAg[a]||{}).cost||0)).slice(0, 10);
    if (sortedAg.length > 0) {
      const agCmpHeaders = [
        { label: '광고그룹', align: 'left' },
        { label: '기간', align: 'center' },
        { label: '총비용', align: 'right' },
        { label: '클릭수', align: 'right' },
        { label: 'CTR', align: 'right' },
        { label: '구매매출', align: 'right' },
        { label: 'ROAS', align: 'right' },
      ];
      const emptyM = { cost: 0, clk: 0, ctr: 0, purchaseAmt: 0, roas: 0 };
      const agCmpRows = [];
      for (const agId of sortedAg) {
        const c = currAg[agId] || emptyM;
        const p = prevAg[agId] || emptyM;
        const agName = c.name || p.name || agId;
        agCmpRows.push([
          { v: agName, bold: true }, { v: currLabel },
          { v: f.won(c.cost) }, { v: f.num(c.clk), color: '#1d4ed8', bold: true },
          { v: f.pct(c.ctr) }, { v: f.won(c.purchaseAmt), color: '#16a34a' },
          { v: c.roas + '%', color: c.roas >= 100 ? '#16a34a' : '#dc2626', bold: true },
        ]);
        agCmpRows.push([
          { v: agName, color: '#9ca3af' }, { v: prevLabelStr, color: '#9ca3af' },
          { v: f.won(p.cost), color: '#9ca3af' }, { v: f.num(p.clk), color: '#9ca3af' },
          { v: f.pct(p.ctr), color: '#9ca3af' }, { v: f.won(p.purchaseAmt), color: '#9ca3af' },
          { v: p.roas + '%', color: '#9ca3af' },
        ]);
        agCmpRows.push([
          { v: '' }, { v: cmpLabel, color: '#6b7280' },
          { v: cmpBadge(c.cost, p.cost) }, { v: cmpBadge(c.clk, p.clk) },
          { v: cmpBadge(c.ctr, p.ctr) }, { v: cmpBadge(c.purchaseAmt, p.purchaseAmt) },
          { v: cmpBadge(c.roas, p.roas) },
        ]);
      }
      const agCmpTable = makeTable(agCmpHeaders, agCmpRows);
      html += section(`광고그룹별 ${cmpLabel} (Top 10)`, '📂', `<div style="overflow-x:auto">${agCmpTable}</div>`);
    }
  }

  // ══════════════════════════════════════════════════════════════
  // 4. 광고그룹별 성과 (Top 20)
  // ══════════════════════════════════════════════════════════════
  const agEntries = Object.entries(data.byAdgroup).sort((a, b) => b[1].cost - a[1].cost).slice(0, 20);
  if (agEntries.length > 0) {
    const rows = agEntries.map(([, d]) => [
      { v: d.campaignName, color: '#6b7280' },
      { v: d.name, bold: true },
      ...metricRow(d),
    ]);
    const tableHtml = makeTable([
      { label: '캠페인', align: 'left' },
      { label: '광고그룹', align: 'left' },
      ...metricHeaders,
    ], rows);
    html += section('광고그룹별 성과 (Top 20)', '📂', `<div style="overflow-x:auto">${tableHtml}</div>`);
  }

  // ══════════════════════════════════════════════════════════════
  // 5. PC / 모바일 성과
  // ══════════════════════════════════════════════════════════════
  const deviceEntries = Object.entries(data.byDevice).sort((a, b) => b[1].cost - a[1].cost);
  if (deviceEntries.length > 0) {
    // 파이 차트 대용: 비율 바
    const totalDeviceCost = deviceEntries.reduce((s, [, d]) => s + d.cost, 0) || 1;
    const totalDeviceClk = deviceEntries.reduce((s, [, d]) => s + d.clk, 0) || 1;
    let deviceChart = '<div style="display:flex;gap:16px;margin-bottom:16px;flex-wrap:wrap">';
    deviceEntries.forEach(([device, d]) => {
      const costPct = Math.round(d.cost / totalDeviceCost * 100);
      const clkPct = Math.round(d.clk / totalDeviceClk * 100);
      const color = device === 'PC' ? '#3b82f6' : '#f97316';
      deviceChart += `<div style="flex:1;min-width:150px;background:#f9fafb;border-radius:10px;padding:16px;text-align:center;border:1px solid #f0f0f0">
        <div style="font-size:24px;margin-bottom:6px">${device === 'PC' ? '🖥' : '📱'}</div>
        <div style="font-size:16px;font-weight:800;color:${color}">${device}</div>
        <div style="font-size:12px;color:#6b7280;margin-top:4px">비용 ${costPct}% · 클릭 ${clkPct}%</div>
        <div style="font-size:11px;color:#374151;margin-top:6px">CTR ${f.pct(d.ctr)} · CPC ${f.won(d.cpc)}</div>
      </div>`;
    });
    deviceChart += '</div>';

    const rows = deviceEntries.map(([device, d]) => [{ v: device, bold: true }, ...metricRow(d)]);
    const tableHtml = makeTable([{ label: '매체', align: 'left' }, ...metricHeaders], rows);
    html += section('PC / 모바일 성과', '📱', deviceChart + `<div style="overflow-x:auto">${tableHtml}</div>`);
  }

  // ══════════════════════════════════════════════════════════════
  // 6. 시간대별 성과
  // ══════════════════════════════════════════════════════════════
  const hourEntries = Object.entries(data.byHour).sort((a, b) => a[0].localeCompare(b[0]));
  if (hourEntries.length > 0) {
    const maxHourClk = Math.max(...hourEntries.map(([, d]) => d.clk), 1);
    const maxHourImp = Math.max(...hourEntries.map(([, d]) => d.imp), 1);

    // 시간대 히트맵 스타일 바 차트
    let hourChart = '<div style="margin-bottom:16px">';
    hourChart += '<div style="display:flex;align-items:flex-end;gap:2px;height:80px">';
    for (let h = 0; h < 24; h++) {
      const hKey = String(h).padStart(2, '0');
      const d = data.byHour[hKey];
      const clk = d ? d.clk : 0;
      const barH = Math.max(Math.round(clk / maxHourClk * 70), 2);
      const opacity = clk > 0 ? Math.max(0.3, clk / maxHourClk) : 0.1;
      hourChart += `<div style="flex:1;display:flex;flex-direction:column;align-items:center">
        <div style="width:100%;height:${barH}px;background:rgba(59,130,246,${opacity});border-radius:3px 3px 0 0"></div>
        <div style="font-size:9px;color:#9ca3af;margin-top:2px">${h}</div>
      </div>`;
    }
    hourChart += '</div>';
    hourChart += '<div style="text-align:center;font-size:10px;color:#9ca3af;margin-top:4px">시간대별 클릭수 분포 (0~23시)</div>';
    hourChart += '</div>';

    // 시간대별 전환은 최근 ~45일만 제공 → 과거기간이면 전환 비어옴(0). 0 오인 방지 위해 '-' 표기.
    const accountHasConv = (data.total.purchaseCnt || 0) > 0;
    const hourHasConv = hourEntries.some(([, d]) => (d.purchaseCnt || 0) > 0);
    const convMissing = accountHasConv && !hourHasConv;
    // 00시~23시 순서대로 전체 표시 (전환 컬럼=구매완료·구매매출·ROAS = metricRow 인덱스 5·6·7)
    const rows = hourEntries.map(([h, d]) => {
      const mr = metricRow(d);
      if (convMissing) { mr[5] = { v: '-' }; mr[6] = { v: '-' }; mr[7] = { v: '-' }; }
      return [{ v: `${parseInt(h)}시`, bold: true }, ...mr];
    });
    const hourNote = convMissing ? '<div style="font-size:11px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:8px 10px;margin-bottom:10px">⚠️ 시간대별 전환은 네이버 정책상 최근 약 45일까지만 제공되어 본 기간은 미표시(-)됩니다. 비용·클릭은 정확합니다. (시간대별 전환은 네이버 다차원보고서 이용)</div>' : '';
    const tableHtml = makeTable([{ label: '시간', align: 'left' }, ...metricHeaders], rows);

    html += section('시간대별 성과', '🕐', hourNote + hourChart + `<div style="overflow-x:auto">${tableHtml}</div>`);
  }

  // ══════════════════════════════════════════════════════════════
  // 7. 일자별 추이 (주간/월간만)
  // ══════════════════════════════════════════════════════════════
  const dateEntries = Object.entries(data.byDate).sort((a, b) => a[0].localeCompare(b[0]));
  if (dateEntries.length > 1) {
    const maxDateCost = Math.max(...dateEntries.map(([, d]) => d.cost), 1);
    const dateChart = barChart(
      dateEntries.map(([dt, d]) => {
        const dayOfWeek = ['일', '월', '화', '수', '목', '금', '토'][new Date(dt).getDay()];
        return { label: `${dt.slice(5)} (${dayOfWeek})`, value: d.cost, display: f.won(d.cost) };
      }),
      maxDateCost, '#8b5cf6'
    );

    const rows = dateEntries.map(([dt, d]) => {
      const dayOfWeek = ['일', '월', '화', '수', '목', '금', '토'][new Date(dt).getDay()];
      return [{ v: `${dt.slice(5)} (${dayOfWeek})`, bold: true }, ...metricRow(d)];
    });
    const tableHtml = makeTable([{ label: '일자', align: 'left' }, ...metricHeaders], rows);

    html += section('일자별 성과 추이', '📆', `
      <div style="margin-bottom:16px">${dateChart}</div>
      <div style="overflow-x:auto">${tableHtml}</div>
    `);
  }

  // ══════════════════════════════════════════════════════════════
  // 8. 핵심 인사이트 요약
  // ══════════════════════════════════════════════════════════════
  let insights = '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">';

  // 비용 TOP 3 광고그룹
  const topCostAg = Object.entries(data.byAdgroup).sort((a, b) => b[1].cost - a[1].cost).slice(0, 3);
  insights += '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px">';
  insights += '<div style="font-size:12px;font-weight:700;color:#dc2626;margin-bottom:8px">💸 비용 TOP 3 광고그룹</div>';
  topCostAg.forEach(([, d], i) => {
    insights += `<div style="font-size:12px;margin-bottom:3px;color:#374151">${i + 1}. <strong>${d.name}</strong> — ${f.won(d.cost)}</div>`;
  });
  insights += '</div>';

  // 클릭 TOP 3 광고그룹
  const topClkAg = Object.entries(data.byAdgroup).sort((a, b) => b[1].clk - a[1].clk).slice(0, 3);
  insights += '<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:14px">';
  insights += '<div style="font-size:12px;font-weight:700;color:#2563eb;margin-bottom:8px">🖱 클릭 TOP 3 광고그룹</div>';
  topClkAg.forEach(([, d], i) => {
    insights += `<div style="font-size:12px;margin-bottom:3px;color:#374151">${i + 1}. <strong>${d.name}</strong> — ${f.num(d.clk)}회 (CTR ${f.pct(d.ctr)})</div>`;
  });
  insights += '</div>';

  // CTR TOP 3 (최소 10 노출)
  const topCtrAg = Object.entries(data.byAdgroup).filter(([, d]) => d.imp >= 10).sort((a, b) => b[1].ctr - a[1].ctr).slice(0, 3);
  insights += '<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:14px">';
  insights += '<div style="font-size:12px;font-weight:700;color:#16a34a;margin-bottom:8px">📊 CTR TOP 3 광고그룹</div>';
  topCtrAg.forEach(([, d], i) => {
    insights += `<div style="font-size:12px;margin-bottom:3px;color:#374151">${i + 1}. <strong>${d.name}</strong> — CTR ${f.pct(d.ctr)}</div>`;
  });
  insights += '</div>';

  // 구매전환 TOP 3 (있는 경우)
  const topPurchaseAg = Object.entries(data.byAdgroup).filter(([, d]) => d.purchaseAmt > 0).sort((a, b) => b[1].purchaseAmt - a[1].purchaseAmt).slice(0, 3);
  insights += '<div style="background:#faf5ff;border:1px solid #e9d5ff;border-radius:10px;padding:14px">';
  insights += '<div style="font-size:12px;font-weight:700;color:#7c3aed;margin-bottom:8px">🏆 구매매출 TOP 광고그룹</div>';
  if (topPurchaseAg.length > 0) {
    topPurchaseAg.forEach(([, d], i) => {
      insights += `<div style="font-size:12px;margin-bottom:3px;color:#374151">${i + 1}. <strong>${d.name}</strong> — ${f.won(d.purchaseAmt)} (ROAS ${d.roas}%)</div>`;
    });
  } else {
    insights += '<div style="font-size:12px;color:#9ca3af">해당 기간 구매완료 전환 없음</div>';
  }
  insights += '</div>';
  insights += '</div>';

  // 최적 시간대
  if (hourEntries.length > 0) {
    const bestHours = [...hourEntries].sort((a, b) => b[1].clk - a[1].clk).slice(0, 3);
    insights += `<div style="margin-top:12px;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:14px">
      <div style="font-size:12px;font-weight:700;color:#d97706;margin-bottom:8px">⏰ 클릭 최적 시간대</div>
      <div style="font-size:12px;color:#374151">${bestHours.map(([h, d]) => `<strong>${h}시</strong>(${f.num(d.clk)}회)`).join(' · ')}</div>
    </div>`;
  }

  html += section('핵심 인사이트 요약', '💡', insights);

  // ══════════════════════════════════════════════════════════════
  // 9. 푸터
  // ══════════════════════════════════════════════════════════════
  html += `
<div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:0 0 14px 14px;padding:14px 20px;text-align:center">
  <p style="margin:0;font-size:11px;color:#9ca3af">이 리포트는 뉴먼트 솔루션에서 발송되었습니다 · ${accountName}</p>
  <p style="margin:4px 0 0;font-size:10px;color:#d1d5db">데이터 출처: 네이버 검색광고 API (AD_DETAIL + AD_CONVERSION_DETAIL)</p>
</div>
</div></body></html>`;

  return html;
}

// ─── 엑셀 리포트 (외부 모듈) ─────────────────────────────────────────
const { buildExcelReport } = require('./excelReport');

// 계정의 report_config(JSON 문자열) 안전 파싱
function parseAccountReportConfig(account) {
  if (!account || !account.report_config) return null;
  try {
    const c = typeof account.report_config === 'string' ? JSON.parse(account.report_config) : account.report_config;
    return { sheets: c.sheets || {}, customSheets: Array.isArray(c.customSheets) ? c.customSheets : [] };
  } catch (_) { return null; }
}

// ─── 이메일 발송 ────────────────────────────────────────────────────
async function sendReport({ account, type, period, data, prevData, dateRange, prevRange, isCustom, daReport }) {
  // 기간 선택(맞춤) 리포트: 메일 제목·본문·첨부 파일명 모두 '맞춤'으로 표기
  const typeLabel = isCustom ? '맞춤' : ({ daily: '일간', weekly: '주간', monthly: '월간' }[type] || type);
  const today = new Date().toLocaleDateString('ko-KR');
  const recipients = (account.report_emails || '').split(',').map(e => e.trim()).filter(Boolean);

  // 미설정 시 조용히 리턴하면 크론이 '발송 성공'으로 집계·스탬프해 미발송이 은폐됨 → 명시적 실패
  if (!recipients.length) {
    throw new Error(`수신 이메일 미설정 — 광고주 설정에서 리포트 수신 이메일을 등록하세요`);
  }
  if (!account.email_user || !account.email_pass) {
    throw new Error(`발신 SMTP 미설정 — 내 정보에서 다우오피스 이메일을 연동하세요`);
  }

  const saHtml = buildHtmlReport({ type, period, accountName: account.name, data, prevData, dateRange, prevRange, isCustom });
  const html = daReport
    ? require('../report/gfaReport').buildCombinedHtml({ accountName: account.name, period, typeLabel, data, prevData, saHtml, daReport })
    : saHtml;

  // 엑셀 리포트 생성 (계정별 시트 커스터마이징 적용)
  let excelBuffer = null;
  try {
    const reportConfig = parseAccountReportConfig(account);
    excelBuffer = await buildExcelReport({ type, period, accountName: account.name, data, prevData, dateRange, prevRange, isCustom, reportConfig, daReport });
    console.log(`📊 [${account.name}] 엑셀 리포트 생성 완료 (${Math.round(excelBuffer.length / 1024)}KB)`);
  } catch (e) {
    console.warn(`⚠️ [${account.name}] 엑셀 리포트 생성 실패:`, e.message);
  }

  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  // 맞춤 리포트 제목은 발송일 대신 리포트 대상 기간을 표기 (발송일 표기가 기간으로 오독되는 혼동 방지)
  const subjectTail = isCustom ? `(${String(period).replace(/\s*\(맞춤\)\s*$/, '')})` : `- ${today}`;
  const mailOptions = {
    from: account.email_user,
    to: recipients.join(', '),
    subject: `📊 [${account.name}] ${typeLabel} 성과 리포트${daReport ? ' (SA+DA)' : ''} ${subjectTail}`,
    html,
    text: `네이버 SA ${typeLabel} 리포트\n광고주: ${account.name}\n기간: ${period}\n총비용: ${f.won(data.total.cost)}\n클릭: ${f.num(data.total.clk)}`,
  };

  // 엑셀 첨부파일 추가
  if (excelBuffer) {
    mailOptions.attachments = [{
      filename: `${account.name}_${daReport ? 'SA+DA_' : ''}${typeLabel}_리포트_${dateStr}.xlsx`,
      content: Buffer.from(excelBuffer),
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }];
  }

  await sendMailWithFallback(account, mailOptions);

  console.log(`✅ [${account.name}] ${typeLabel} 리포트 → ${recipients.join(', ')}${excelBuffer ? ' (엑셀 첨부)' : ''}`);
}

// ─── 광고주 열람 초대 메일 ────────────────────────────────────────
async function sendInviteEmail(account, { to, accountName, inviteUrl, inviterName }) {
  const loginUrl = String(inviteUrl).replace(/\/invite\/[^/]*$/, '/login');
  const from = account.email_user;
  const html = `
  <div style="max-width:520px;margin:0 auto;font-family:'Apple SD Gothic Neo','Malgun Gothic',sans-serif;background:#f5f6fa;padding:28px">
    <div style="background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.06)">
      <div style="background:#6366f1;padding:24px 28px;color:#fff">
        <div style="font-size:13px;opacity:.85;letter-spacing:.04em">NEWMENT · 뉴먼트 솔루션</div>
        <div style="font-size:20px;font-weight:800;margin-top:4px">광고 대시보드 열람 초대</div>
      </div>
      <div style="padding:28px">
        <p style="font-size:15px;color:#111827;margin:0 0 14px">안녕하세요,</p>
        <p style="font-size:14px;color:#374151;line-height:1.7;margin:0 0 18px">
          <b>${inviterName || '광고 담당자'}</b>님이 <b style="color:#4f46e5">${accountName}</b> 광고 성과 대시보드를
          열람하실 수 있도록 초대했습니다. 아래 버튼을 눌러 계정을 만들고 대시보드를 확인하세요.
        </p>
        <div style="text-align:center;margin:24px 0">
          <a href="${inviteUrl}" style="display:inline-block;background:#6366f1;color:#fff;font-weight:700;font-size:15px;padding:13px 32px;border-radius:10px;text-decoration:none">초대 수락하고 대시보드 열기</a>
        </div>
        <div style="background:#eef2ff;border-radius:10px;padding:14px 16px;font-size:13px;color:#312e81;line-height:1.7">
          <b>로그인 아이디: ${to}</b><br>
          계정을 만든 뒤 다시 접속할 때는 이름이 아니라 이 <b>이메일 주소</b>를 아이디로 입력하세요.<br>
          로그인 주소: <a href="${loginUrl}" style="color:#4f46e5">${loginUrl}</a>
        </div>
        <p style="font-size:12px;color:#9ca3af;line-height:1.6;margin:18px 0 0">
          버튼이 작동하지 않으면 아래 주소를 복사해 브라우저에 붙여넣으세요.<br>
          <span style="color:#6366f1;word-break:break-all">${inviteUrl}</span>
        </p>
        <p style="font-size:12px;color:#9ca3af;margin:16px 0 0;border-top:1px solid #f1f5f9;padding-top:14px">
          본 초대는 ${accountName} 광고 대시보드 <b>열람(읽기 전용)</b> 권한만 부여합니다.
        </p>
      </div>
    </div>
  </div>`;
  await sendMailWithFallback(account, {
    from: `"뉴먼트 솔루션" <${from}>`,
    to,
    subject: `[뉴먼트 솔루션] ${accountName} 광고 대시보드 열람 초대`,
    html,
  });
  console.log(`✅ [${account.name}] 열람 초대 메일 → ${to}`);
}

module.exports = { sendReport, buildHtmlReport, buildExcelReport, sendMailWithFallback, sendInviteEmail, verifySmtpAuth };
