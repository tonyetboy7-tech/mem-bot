import { CFG, SOL_MINT } from './config';
import { Candidate } from './types';
import { getJSON, log, sleep } from './util';

const STABLES = new Set([SOL_MINT, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
const QUOTES = new Set(['SOL', 'WSOL', 'USDC']);

export type Hint = { geckoRank?: number; boosted?: boolean; jupHits?: number; jupRank?: number; jup?: any };

/** Jupiter's live top lists: the same "top / hot / trending" boards trading terminals like Axiom show.
 *  Uses the Jupiter key when it has the Tokens permission, otherwise Jupiter's free endpoint. */
const JUP_LISTS = ['toptrending/1h', 'toptraded/1h', 'toporganicscore/1h', 'toptrending/6h', 'toptraded/24h', 'toporganicscore/24h'];
async function jupList(path: string): Promise<any[]> {
  const tries: [string, RequestInit][] = [];
  if (CFG.jupKey) tries.push([`https://api.jup.ag/tokens/v2/${path}?limit=100`, { headers: { 'x-api-key': CFG.jupKey } }]);
  tries.push([`https://lite-api.jup.ag/tokens/v2/${path}?limit=100`, {}]);
  let last: unknown;
  for (const [url, init] of tries) {
    try { const r = await getJSON<any>(url, init, 2); if (Array.isArray(r)) return r; last = new Error('not a list'); }
    catch (e) { last = e; }
  }
  throw last;
}

/** Step 1: find the Solana coins that are hot right now: top trending, top traded and top organic on Jupiter,
 *  trending pools on GeckoTerminal, the busiest pump.fun pools, and DexScreener's boosted coins */
export async function discover(): Promise<Map<string, Hint>> {
  const found = new Map<string, Hint>();
  const add = (mint: string, v: Hint) => {
    if (!mint || STABLES.has(mint) || mint === CFG.memMint) return;
    const was = found.get(mint) || {};
    found.set(mint, { ...was, ...v, jupHits: (was.jupHits || 0) + (v.jupHits || 0), jupRank: Math.min(was.jupRank ?? 999, v.jupRank ?? 999) });
  };
  let jupOk = 0;
  for (const path of JUP_LISTS) {
    try {
      const list = await jupList(path);
      list.forEach((t: any, i: number) => {
        const tags: string[] = t?.tags || [];
        if (!t?.id || tags.includes('lst') || tags.includes('stocks')) return; // memes only, no staked SOL or tokenized stocks
        add(t.id, { jupHits: 1, jupRank: i + 1, jup: t });
      });
      jupOk++;
    } catch (e) { log(`jupiter ${path} failed`, (e as Error).message); }
    await sleep(1100); // Jupiter's free plan: 1 request a second
  }
  if (!jupOk) log('jupiter top lists unavailable this run (if your Jupiter key only has "Swap", tick "Tokens" too). using the other sources');
  try {
    for (const page of [1, 2]) {
      const base = `https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=base_token&page=${page}`;
      const g = await getJSON<any>(`${base}&duration=1h`, {}, 2).catch(() => getJSON<any>(base, {}, 2));
      (g.data || []).forEach((p: any, i: number) => {
        const id: string = p?.relationships?.base_token?.data?.id || '';
        add(id.replace(/^solana_/, ''), { geckoRank: (page - 1) * 20 + i + 1 });
      });
      await sleep(6500);
    }
  } catch (e) { log('geckoterminal trending failed', (e as Error).message); }
  /* coins trending over the last 6 hours too, so mem's radar isn't just this minute's top 20 */
  try {
    const g6 = await getJSON<any>('https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=base_token&duration=6h&page=1', {}, 2);
    (g6.data || []).forEach((p: any) => add(String(p?.relationships?.base_token?.data?.id || '').replace(/^solana_/, ''), {}));
  } catch (e) { log('geckoterminal 6h trending failed', (e as Error).message); }
  await sleep(6500);
  /* busiest pump.fun pools right now (bonding curve + PumpSwap) */
  for (const dex of ['pumpswap', 'pump-fun']) {
    try {
      const g = await getJSON<any>(`https://api.geckoterminal.com/api/v2/networks/solana/dexes/${dex}/pools?include=base_token&page=1`, {}, 2);
      (g.data || []).forEach((p: any) => add(String(p?.relationships?.base_token?.data?.id || '').replace(/^solana_/, ''), {}));
    } catch (e) { log(`geckoterminal ${dex} pools failed`, (e as Error).message); }
    await sleep(6500);
  }
  try {
    const top = await getJSON<any[]>('https://api.dexscreener.com/token-boosts/top/v1');
    top.filter(t => t.chainId === 'solana').forEach(t => add(t.tokenAddress, { boosted: true }));
    const prof = await getJSON<any[]>('https://api.dexscreener.com/token-profiles/latest/v1');
    prof.filter(t => t.chainId === 'solana').forEach(t => add(t.tokenAddress, {}));
  } catch (e) { log('dexscreener discovery failed', (e as Error).message); }
  for (const h of found.values()) if (h.jupRank === 999) delete h.jupRank;
  log(`discovered ${found.size} coins (${jupOk}/${JUP_LISTS.length} Jupiter top lists)`);
  return found;
}

const n = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const vol = (st: any) => n(st?.buyVolume) + n(st?.sellVolume);

/** a coin described only by Jupiter (DexScreener had no SOL/USDC pool for it) */
function fromJupiter(mint: string, t: any, h: Hint): Candidate {
  const born = Date.parse(t.firstPool?.createdAt || t.createdAt || '');
  return {
    mint, symbol: String(t.symbol || '?'), name: String(t.name || t.symbol || '?'), image: t.icon || undefined,
    pairAddress: t.firstPool?.id || '', dexId: String(t.launchpad || 'jupiter'), url: `https://dexscreener.com/solana/${mint}`,
    priceUsd: n(t.usdPrice), priceNative: 0, mcap: n(t.mcap || t.fdv), liqUsd: n(t.liquidity),
    v1h: vol(t.stats1h), v6h: vol(t.stats6h), buys1h: n(t.stats1h?.numBuys), sells1h: n(t.stats1h?.numSells),
    chg5m: n(t.stats5m?.priceChange), chg1h: n(t.stats1h?.priceChange), chg6h: n(t.stats6h?.priceChange),
    ageH: Number.isFinite(born) ? (Date.now() - born) / 3.6e6 : 0,
    x: t.twitter || undefined, site: t.website || undefined,
    geckoRank: h.geckoRank, boosted: h.boosted,
  };
}

/** what Jupiter adds on top of DexScreener: holders, organic score, traders, 24h volume */
function enrich(c: Candidate, h: Hint) {
  const t = h.jup;
  c.jupHits = h.jupHits || undefined; c.jupRank = h.jupRank;
  if (!t) return;
  if (t.holderCount != null) c.holders = n(t.holderCount);
  if (t.organicScore != null) c.organic = n(t.organicScore);
  if (t.stats1h?.holderChange != null) c.holderChg1h = n(t.stats1h.holderChange);
  if (t.stats1h?.numTraders != null) c.traders1h = n(t.stats1h.numTraders);
  if (t.stats24h) c.v24h = vol(t.stats24h);
  c.tags = t.tags || undefined;
  if (!c.x && t.twitter) c.x = t.twitter;
  if (!c.site && t.website) c.site = t.website;
  if (!c.image && t.icon) c.image = t.icon;
}

/** Step 2: pull live market data for each coin (its deepest SOL/USDC pool) */
export async function marketData(found: Map<string, Hint>): Promise<Candidate[]> {
  const mints = [...found.keys()];
  const out: Candidate[] = [];
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    let pairs: any[] = [];
    try { pairs = await getJSON<any[]>(`https://api.dexscreener.com/tokens/v1/solana/${chunk.join(',')}`); }
    catch (e) { log('dexscreener tokens failed', (e as Error).message); }
    for (const mint of chunk) {
      const h = found.get(mint)!;
      const best = (Array.isArray(pairs) ? pairs : [])
        .filter(p => p.baseToken?.address === mint && QUOTES.has(String(p.quoteToken?.symbol).toUpperCase()))
        .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
      let c: Candidate;
      if (best) {
        const socials: any[] = best.info?.socials || [];
        const xs = socials.find(s => s.type === 'twitter' || /x\.com|twitter\.com/.test(s.url || ''));
        c = {
          mint, symbol: best.baseToken.symbol, name: best.baseToken.name, image: best.info?.imageUrl,
          pairAddress: best.pairAddress, dexId: best.dexId, url: best.url,
          priceUsd: Number(best.priceUsd || 0), priceNative: Number(best.priceNative || 0),
          mcap: Number(best.marketCap || best.fdv || 0), liqUsd: Number(best.liquidity?.usd || 0),
          v1h: Number(best.volume?.h1 || 0), v6h: Number(best.volume?.h6 || 0),
          buys1h: Number(best.txns?.h1?.buys || 0), sells1h: Number(best.txns?.h1?.sells || 0),
          chg5m: Number(best.priceChange?.m5 || 0), chg1h: Number(best.priceChange?.h1 || 0), chg6h: Number(best.priceChange?.h6 || 0),
          ageH: best.pairCreatedAt ? (Date.now() - best.pairCreatedAt) / 3.6e6 : 0,
          x: xs?.url, site: best.info?.websites?.[0]?.url,
          geckoRank: h.geckoRank, boosted: h.boosted,
        };
        if (best.volume?.h24 != null) c.v24h = Number(best.volume.h24);
      } else if (h.jup) {
        c = fromJupiter(mint, h.jup, h);
      } else continue;
      enrich(c, h);
      out.push(c);
    }
  }
  return out;
}

/** majors, stablecoins, wrapped/bridged coins, staked SOL and tokenized stocks: real coins, but not memes */
const MAJORS = new Set(['BTC', 'WBTC', 'CBBTC', 'ZBTC', 'TBTC', 'XBTC', 'ETH', 'WETH', 'SOL', 'WSOL', 'AVAX', 'BNB', 'XRP', 'SUI', 'TRX', 'LINK', 'ADA', 'DOT', 'LTC', 'TON',
  'HYPE', 'JUP', 'JTO', 'PYTH', 'RAY', 'ORCA', 'JLP', 'MSOL', 'JITOSOL', 'BSOL', 'INF', 'DRIFT', 'KMNO', 'MET', 'W', 'ZEC', 'XAUT', 'PAXG']);
export function notMeme(c: { symbol: string; name: string; tags?: string[] }): boolean {
  const sym = String(c.symbol || '').toUpperCase().replace(/^\$/, ''), name = String(c.name || '');
  if (MAJORS.has(sym)) return true;
  if (/USD|EUR|GBP/.test(sym) && sym.length <= 8) return true;                  // stablecoins (USDC, USDT, JupUSD, PYUSD, USD1, EURC…)
  if (/\b(wrapped|bridged|wormhole|portal|staked)\b/i.test(name)) return true;
  if ((c.tags || []).some(t => t === 'lst' || t === 'stocks')) return true;
  return false;
}

/** Step 3: quick rules. Returns why mem says no, or null. */
export function quickReject(c: Candidate, recent: Record<string, number>, f: typeof CFG.filters = CFG.filters): string | null {
  if (CFG.denylist.includes(c.mint)) return 'on the no list';
  if (notMeme(c)) return 'not a meme';
  if (CFG.pumpOnly && !(c.mint.endsWith('pump') || c.dexId === 'pumpswap' || c.dexId === 'pumpfun')) return 'not a pump.fun coin';
  if (recent[c.mint] && Date.now() - recent[c.mint] < f.cooldownH * 3.6e6) return 'already bought today';
  if (c.ageH < f.minAgeH) return 'too new';
  if (c.ageH > f.maxAgeDays * 24) return 'too old';
  if (c.mcap < f.minMcap) return 'too small';
  if (c.mcap > f.maxMcap) return 'already huge';
  if (c.liqUsd < f.minLiq) return 'thin liquidity';
  if (c.v1h < f.minVol1h) return 'quiet hour';
  if (c.buys1h + c.sells1h < f.minTx1h) return 'not enough traders';
  if (c.chg1h > f.maxChg1h) return 'too hot right now';
  if (c.chg1h < f.minChg1h || c.chg5m < f.minChg5m) return 'dumping';
  if (f.requireX && !c.x) return 'no X account';
  if (f.minHolders && c.holders !== undefined && c.holders < f.minHolders) return 'too few holders';
  if (f.minOrganic && c.organic !== undefined && c.organic < f.minOrganic) return 'mostly bots';
  return null;
}

/** Optional: X mentions of $TICKER in the last hour (needs a paid X API plan) */
export async function xMentions(symbol: string): Promise<number | undefined> {
  if (!CFG.xBearer) return undefined;
  try {
    const q = encodeURIComponent(`$${symbol} -is:retweet`);
    const r = await getJSON<any>(`https://api.x.com/2/tweets/counts/recent?query=${q}&granularity=hour`, { headers: { Authorization: `Bearer ${CFG.xBearer}` } }, 1);
    const d = r.data || [];
    return d.length ? Number(d[d.length - 1].tweet_count || 0) : 0;
  } catch { return undefined; }
}
