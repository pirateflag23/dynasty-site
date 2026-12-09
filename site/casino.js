// TD Casino: parlor games on the same season bankroll as the sportsbook. Every result is decided here on the server
// (the page only animates what the server already decided), and every play is logged to the bettor's Discord account.
//
//   Dynasty Slots   3 reels, 1 payline. Crown = The Dynasty logo, trophy, football, six league team logos.  RTP ~96.5%
//   TD 21           blackjack: infinite deck, 3:2 blackjack, dealer stands on all 17s, double on any 2 cards. RTP ~99%
//   Pigskin Plinko  12 rows, 13 buckets.                                                                   RTP ~95.6%
//   Rivalry Wheel   24 segments up to 10x.                                                                 RTP ~96.7%

const rnd = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;

// ---- slots ----
// reel symbols: 0 crown, 1 trophy, 2 football, 3-8 team logos
export const SLOT_WEIGHTS = [3, 3, 4, 4, 4, 4, 4, 4, 4];
export const SLOT_PAYS = { crown3: 200, trophy3: 60, football3: 30, team3: 13, crown2: 8, crown1: 2 };
function reel() { let r = rnd(SLOT_WEIGHTS.reduce((a, b) => a + b, 0)); for (let i = 0; i < SLOT_WEIGHTS.length; i++) { if (r < SLOT_WEIGHTS[i]) return i; r -= SLOT_WEIGHTS[i]; } return 8; }
function slotPay([a, b, c]) {
  if (a === b && b === c) return a === 0 ? SLOT_PAYS.crown3 : a === 1 ? SLOT_PAYS.trophy3 : a === 2 ? SLOT_PAYS.football3 : SLOT_PAYS.team3;
  const cr = [a, b, c].filter((x) => x === 0).length;
  return cr === 2 ? SLOT_PAYS.crown2 : cr === 1 ? SLOT_PAYS.crown1 : 0;
}

// ---- plinko / wheel ----
export const PLINKO = [26, 7, 3.2, 1.6, 1.1, 0.7, 0.4, 0.7, 1.1, 1.6, 3.2, 7, 26];
export const WHEEL = [0, 1.4, 0, 0.5, 0, 2, 0, 0.5, 0, 1.4, 0, 3, 0, 0.5, 0, 1.4, 0, 10, 0, 0.5, 0, 2, 0, 0];

// ---- blackjack ----
const card = () => ({ r: 1 + rnd(13), s: rnd(4) });
function total(cs) {
  let t = 0, aces = 0;
  for (const c of cs) { const v = c.r === 1 ? 11 : Math.min(10, c.r); t += v; if (c.r === 1) aces++; }
  while (t > 21 && aces) { t -= 10; aces--; }
  return t;
}
const isBJ = (cs) => cs.length === 2 && total(cs) === 21;

// store: the BookStore (sql, cash(), addCash(), get/put, season()); returns the play's result for the page
export function playCasino(store, uid, body, maxBet) {
  const season = store.season(), game = String(body.game || "");
  const bet = Math.round(Number(body.bet) * 100);
  const log = (stake, payout, detail) => {
    store.sql.exec("INSERT INTO casino (id, uid, season, at, game, bet, payout, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      `${Date.now().toString(36)}${rnd(1e9).toString(36)}`, uid, season, Date.now(), game, stake, payout, JSON.stringify(detail));
  };
  const take = (amt) => {
    if (!Number.isFinite(amt) || amt < 100) return "Minimum bet is $1.";
    if (amt > maxBet * 100) return `Casino max is $${maxBet} a play.`;
    if (amt > store.cash(uid, season)) return "Not enough in your bankroll.";
    store.addCash(uid, season, -amt);
    return null;
  };

  if (game === "slots") {
    const e = take(bet); if (e) return { error: e };
    const reels = [reel(), reel(), reel()], mult = slotPay(reels), payout = Math.round(bet * mult);
    if (payout) store.addCash(uid, season, payout);
    log(bet, payout, { reels, mult });
    return { game, reels, mult, bet, payout, cash: store.cash(uid, season) };
  }
  if (game === "plinko") {
    const e = take(bet); if (e) return { error: e };
    const path = Array.from({ length: 12 }, () => rnd(2)), slot = path.reduce((a, b) => a + b, 0), mult = PLINKO[slot], payout = Math.round(bet * mult);
    if (payout) store.addCash(uid, season, payout);
    log(bet, payout, { path, slot, mult });
    return { game, path, slot, mult, bet, payout, cash: store.cash(uid, season) };
  }
  if (game === "wheel") {
    const e = take(bet); if (e) return { error: e };
    const seg = rnd(WHEEL.length), mult = WHEEL[seg], payout = Math.round(bet * mult);
    if (payout) store.addCash(uid, season, payout);
    log(bet, payout, { seg, mult });
    return { game, seg, mult, bet, payout, cash: store.cash(uid, season) };
  }
  if (game === "bj") {
    const key = `bj:${uid}`, act = String(body.act || "");
    let h = store.get(key, null);
    const out = (h, extra = {}) => ({ game, hand: { p: h.p, d: h.done ? h.d : [h.d[0]], pt: total(h.p), dt: h.done ? total(h.d) : null, bet: h.bet, done: !!h.done,
      result: h.result || null, payout: h.payout || 0, canDouble: !h.done && h.p.length === 2 }, cash: store.cash(uid, season), ...extra });
    const finish = (h) => {
      const pt = total(h.p), dt = total(h.d);
      let pay = 0, result;
      if (pt > 21) result = "bust";
      else if (isBJ(h.p) && !isBJ(h.d)) { result = "blackjack"; pay = Math.round(h.bet * 2.5); }
      else if (isBJ(h.d) && !isBJ(h.p)) result = "dealer blackjack";
      else if (dt > 21) { result = "dealer busts"; pay = h.bet * 2; }
      else if (pt > dt) { result = "win"; pay = h.bet * 2; }
      else if (pt === dt) { result = "push"; pay = h.bet; }
      else result = "lose";
      if (pay) store.addCash(uid, season, pay);
      Object.assign(h, { done: true, result, payout: pay });
      log(h.bet, pay, { p: h.p, d: h.d, result });
      store.put(key, null);
      return h;
    };
    const dealer = (h) => { while (total(h.d) < 17) h.d.push(card()); };
    if (act === "state") return h ? out(h) : { game, hand: null, cash: store.cash(uid, season) };
    if (act === "deal") {
      if (h && !h.done) return out(h, { note: "Finish this hand first." });
      const e = take(bet); if (e) return { error: e };
      h = { bet, p: [card(), card()], d: [card(), card()] };
      if (isBJ(h.p) || isBJ(h.d)) return out(finish(h)); // dealer peeks; naturals settle right away
      store.put(key, h); return out(h);
    }
    if (!h || h.done) return { error: "Deal a hand first." };
    if (act === "hit") { h.p.push(card()); if (total(h.p) >= 21) { if (total(h.p) === 21) dealer(h); return out(finish(h)); } store.put(key, h); return out(h); }
    if (act === "double") {
      if (h.p.length !== 2) return { error: "You can only double on your first two cards." };
      const e = take(h.bet); if (e) return { error: e };
      h.bet *= 2; h.p.push(card()); if (total(h.p) <= 21) dealer(h); return out(finish(h));
    }
    if (act === "stand") { dealer(h); return out(finish(h)); }
    return { error: "bad action" };
  }
  return { error: "Unknown game." };
}
