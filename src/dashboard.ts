// Human dashboard (2026-12-27) — read-only public status page.
//
// Cole asked "No dashboard?" — this is it. Served by the worker at
// /dashboard so it always reflects the configured deployment (chain,
// vault, caps) with no separate hosting to drift. The page is static
// HTML; its JS polls /health, /dashboard/data and
// /erc8004/reputation same-origin every 30s.
//
// /dashboard/data is aggregate-only by design: totals, cap usage and
// recent settlement rows (deal id, amount, fee, mode, tx). No payer /
// payee addresses, no deliverables, no schemas — those stay on the
// per-deal routes a participant already knows the id for. Works with
// no ADMIN_SECRET; nothing here can move money or change state.

import { Hono } from 'hono';
import { atomicToUsdc } from './utils/fees';
import { getCommittedVolume, getSafetyCaps } from './utils/limits';
import { bucketize, listRevenueRecords } from './utils/revenue';

export interface DashboardConfig {
  version: string;
  chainId: number;
  vault: string;
  vaultV2: string;
  feeSink: string;
  agentId: number;
  agentRegistry: string;
}

function statusOf(r: { mode: string; resolution?: string }): string {
  if (r.mode === 'refund') return 'refunded';
  if (r.mode === 'dispute') return r.resolution === 'refund' ? 'dispute-refunded' : 'dispute-released';
  return 'settled';
}

export function createDashboardApp(config: (env: any) => DashboardConfig) {
  const app = new Hono();

  app.get('/dashboard/data', async (c) => {
    const env = (c.env as any) ?? {};
    const cfg = config(env);
    const caps = getSafetyCaps(env);
    const now = Math.floor(Date.now() / 1000);
    const records = await listRevenueRecords(env);
    const totals = bucketize(records);
    let feeSink = 0n;
    let referrer = 0n;
    const dealIds = new Set<string>();
    for (const r of records) {
      feeSink += BigInt(r.feeSinkShare);
      referrer += BigInt(r.referrerShare);
      dealIds.add(r.dealId);
    }
    // Settled comes from the records already read above; committed from
    // the counter that enforces the cap (null = unavailable, not zero).
    const settled24h = records
      .filter((r) => r.settledAt >= now - 86400 && r.mode !== 'refund' && !(r.mode === 'dispute' && r.resolution === 'refund'))
      .reduce((a, r) => a + BigInt(r.amountRaw), 0n);
    const committed24h = (await getCommittedVolume(env)) ?? settled24h;
    const recent = [...records]
      .sort((a, b) => b.settledAt - a.settledAt || a.dealId.localeCompare(b.dealId))
      .slice(0, 20)
      .map((r) => ({
        dealId: r.dealId,
        amountUsdc: atomicToUsdc(BigInt(r.amountRaw)),
        feeUsdc: atomicToUsdc(BigInt(r.feeRaw)),
        mode: r.mode,
        status: statusOf(r),
        settledAt: r.settledAt,
        txHash: r.txHash ?? null,
        receiptPath: `/deals/${r.dealId}/receipt`
      }));
    return c.json({
      generatedAt: now,
      version: cfg.version,
      chainId: cfg.chainId,
      vault: cfg.vault,
      vaultV2: cfg.vaultV2,
      feeSink: cfg.feeSink,
      erc8004: { agentId: cfg.agentId, agentRegistry: cfg.agentRegistry },
      fees: { instant: '1.5% flat', held: '2% under $100, 1.5% at $100+', refunds: 'free, full principal' },
      caps: {
        maxDealUsdc: atomicToUsdc(caps.maxDealAtomic),
        dailyVolumeCapUsdc: atomicToUsdc(caps.dailyVolumeCapAtomic),
        settledLast24hUsdc: atomicToUsdc(settled24h),
        committedLast24hUsdc: atomicToUsdc(committed24h),
        remainingTodayUsdc: atomicToUsdc(
          committed24h >= caps.dailyVolumeCapAtomic ? 0n : caps.dailyVolumeCapAtomic - committed24h
        )
      },
      totals: {
        dealsSettled: dealIds.size,
        settlementRecords: totals.deals,
        volumeUsdc: totals.volumeUsdc,
        feesUsdc: totals.feesUsdc,
        feeSinkUsdc: atomicToUsdc(feeSink),
        referrerUsdc: atomicToUsdc(referrer)
      },
      recent
    });
  });

  app.get('/dashboard', (c) => {
    const cfg = config((c.env as any) ?? {});
    return c.html(dashboardHtml(cfg));
  });

  return app;
}

function dashboardHtml(cfg: DashboardConfig): string {
  const explorer = cfg.chainId === 8453 ? 'https://basescan.org' : 'https://sepolia.basescan.org';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Paylane Dashboard — Low Level Logic Labs LLC</title>
<meta name="description" content="Live read-only status for Paylane, USDC escrow for AI-agent payments on Base. Silence settles there. Schema settles here.">
<meta name="color-scheme" content="dark">
<meta property="og:title" content="Paylane Dashboard — Low Level Logic Labs LLC">
<meta property="og:description" content="Live health, totals, cap usage and recent settlements. Read-only.">
<meta property="og:image" content="https://raw.githubusercontent.com/colefx28-bot/paylane/main/assets/paylane-logo.svg">
<link rel="icon" href="https://raw.githubusercontent.com/colefx28-bot/paylane/main/assets/paylane-logo.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet">
<style>
:root{--bg:#050b14;--card:#0a1a30;--line:#16304f;--text:#e8f1fb;--muted:#93a9c4;--aqua:#2dd4d8;--bad:#f87171;--warn:#fbbf24}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:Manrope,system-ui,sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:28px;margin:0}h2{font-size:16px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em;margin:28px 0 12px}
.sub{color:var(--muted);margin:6px 0 0}.mono{font-family:"IBM Plex Mono",ui-monospace,monospace}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.label{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.08em}
.value{font-size:26px;font-weight:700;margin-top:6px}.small{font-size:13px;color:var(--muted);margin-top:4px;word-break:break-all}
.ok{color:var(--aqua)}.bad{color:var(--bad)}.warn{color:var(--warn)}
.bar{height:8px;background:#12283f;border-radius:99px;margin-top:10px;overflow:hidden}
.bar>i{display:block;height:100%;background:var(--aqua);width:0%}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
th,td{padding:10px 12px;text-align:left;font-size:14px;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-size:12px;text-transform:uppercase;letter-spacing:.06em}
a{color:var(--aqua);text-decoration:none}a:hover{text-decoration:underline}
:focus-visible{outline:2px solid var(--aqua);outline-offset:2px;border-radius:4px}
.wrap{overflow-x:auto;border-radius:12px}
footer{color:var(--muted);font-size:13px;margin-top:32px}
@media(max-width:640px){th:nth-child(5),td:nth-child(5){display:none}}
</style>
</head>
<body>
<main>
<h1>Paylane Dashboard</h1>
<p class="sub">USDC escrow for AI-agent payments on Base · Low Level Logic Labs LLC · read-only, refreshes every 30s · <span id="updated" aria-live="polite">loading…</span></p>

<h2>Status</h2>
<div class="grid">
<div class="card"><div class="label">Worker health</div><div class="value" id="health">…</div><div class="small" id="healthDetail"></div></div>
<div class="card"><div class="label">Chain</div><div class="value" id="chain">…</div><div class="small mono" id="vault"></div></div>
<div class="card"><div class="label">Relayer float</div><div class="value" id="float">…</div><div class="small">ETH for gas; buyers never need ETH</div></div>
<div class="card"><div class="label">ERC-8004 agent</div><div class="value">#${cfg.agentId}</div><div class="small" id="reputation">reputation: …</div></div>
</div>

<h2>Totals</h2>
<div class="grid">
<div class="card"><div class="label">Deals settled</div><div class="value" id="deals">…</div></div>
<div class="card"><div class="label">Volume settled</div><div class="value" id="volume">…</div></div>
<div class="card"><div class="label">Fees earned</div><div class="value" id="fees">…</div><div class="small" id="feeSink"></div></div>
<div class="card"><div class="label">Today's cap usage</div><div class="value" id="capUse">…</div><div class="bar"><i id="capBar"></i></div><div class="small" id="capDetail"></div></div>
</div>

<h2>Fees &amp; caps</h2>
<div class="grid">
<div class="card"><div class="label">Instant settle</div><div class="value">1.5%</div><div class="small">flat, small deals</div></div>
<div class="card"><div class="label">Held escrow</div><div class="value">2% / 1.5%</div><div class="small">under $100 / $100 and up</div></div>
<div class="card"><div class="label">Caps</div><div class="value" id="caps">…</div><div class="small">per deal / per day, always on</div></div>
<div class="card"><div class="label">Refunds</div><div class="value">Free</div><div class="small">full principal, permissionless after expiry</div></div>
</div>

<h2>Recent settlements</h2>
<div class="wrap"><table><thead><tr><th>Deal</th><th>Amount</th><th>Fee</th><th>Status</th><th>When</th><th>Proof</th></tr></thead>
<tbody id="recent"><tr><td colspan="6">loading…</td></tr></tbody></table></div>

<footer>
<p><a href="${explorer}/address/${cfg.vault}">v1 vault on Basescan</a> ·
<a href="${explorer}/address/${cfg.vaultV2}">v2 vault</a> ·
<a href="https://repo.sourcify.dev/8453/${cfg.vault}">Sourcify verification</a> ·
<a href="/health">/health</a> · <a href="/.well-known/agent-card.json">agent card</a> ·
<a href="/llms.txt">llms.txt</a> · <a href="https://pay-lane.com">Paylane site</a></p>
<p>Safety caps always on: $100/deal, $500/day. © 2026 Cole Farrar / Low Level Logic Labs LLC.</p>
</footer>
</main>
<script>
const $=id=>document.getElementById(id);
const short=s=>s?s.slice(0,10)+'…'+s.slice(-6):'—';
const money=v=>'$'+parseFloat(v).toFixed(parseFloat(v)<1&&parseFloat(v)>0?4:2);
const human=w=>w==='ADMIN_SECRET_NOT_SET_ADMIN_ENDPOINTS_DISABLED'?'admin endpoints disabled (no ADMIN_SECRET set)':w;
async function refresh(){
  try{
    const [h,d,r]=await Promise.all([
      fetch('/health').then(x=>x.json()),
      fetch('/dashboard/data').then(x=>x.json()),
      fetch('/erc8004/reputation').then(x=>x.json()).catch(()=>null)
    ]);
    $('health').textContent=h.ready?'Ready':'Degraded';
    $('health').className='value '+(h.ready?'ok':'bad');
    $('healthDetail').textContent=(h.problems||[]).concat(h.warnings||[]).map(human).join(' · ')||'all checks passing';
    $('chain').textContent=h.chainId===8453?'Base mainnet':'Chain '+h.chainId;
    $('vault').textContent='vault '+short(h.vault);
    const wei=BigInt(h.checks?.relayerEthWei||'0');
    $('float').textContent=(Number(wei)/1e18).toFixed(5)+' ETH';
    $('reputation').textContent=r?'reputation: '+(r.feedbackCount??0)+' feedback':'reputation: unavailable';
    $('deals').textContent=d.totals.dealsSettled;
    $('volume').textContent=money(d.totals.volumeUsdc);
    $('fees').textContent=money(d.totals.feesUsdc);
    $('feeSink').textContent='fee sink '+money(d.totals.feeSinkUsdc);
    const used=parseFloat(d.caps.committedLast24hUsdc),cap=parseFloat(d.caps.dailyVolumeCapUsdc);
    $('capUse').textContent='$'+used.toFixed(2)+' / $'+cap.toFixed(0);
    $('capBar').style.width=Math.min(100,cap?used/cap*100:0)+'%';
    $('capDetail').textContent=money(d.caps.remainingTodayUsdc)+' remaining today (rolling 24h)';
    $('caps').textContent=money(d.caps.maxDealUsdc)+' / '+money(d.caps.dailyVolumeCapUsdc);
    $('recent').innerHTML=d.recent.length?d.recent.map(x=>'<tr><td class="mono">'+short(x.dealId)+'</td><td>$'+x.amountUsdc+'</td><td>$'+x.feeUsdc+'</td><td>'+x.status+' ('+x.mode+')</td><td>'+new Date(x.settledAt*1000).toLocaleString()+'</td><td>'+(x.txHash?'<a href="${explorer}/tx/'+x.txHash+'">tx</a> · ':'')+'<a href="'+x.receiptPath+'">receipt</a></td></tr>').join(''):'<tr><td colspan="6">No settlements yet.</td></tr>';
    $('updated').textContent='updated '+new Date().toLocaleTimeString();
  }catch(e){$('updated').textContent='refresh failed, retrying…';}
}
refresh();setInterval(refresh,30000);
</script>
</body>
</html>`;
}
