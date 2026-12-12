// TD Casino: parlor games on the same season bankroll as the sportsbook. Every result is decided here on the server
// (the page only animates what the server already decided), and every play is logged to the bettor's Discord account.
//
//   Dynasty Slots   3 reels, 1 payline. Crown = The Dynasty logo, trophy, football, six league team logos.  RTP ~96.5%
//   TD 21           blackjack: infinite deck, 3:2 blackjack, dealer stands on all 17s, double on any 2 cards,
//                   split any pair (10-values count) up to 4 hands, double after split, split aces get one card. RTP ~99.5%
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
const MAX_HANDS = 4;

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
    if (h && !h.hands && h.p) h = { d: h.d, cur: 0, hands: [{ c: h.p, bet: h.bet }] }; // hand saved before splits existed
    const val = (c) => (c.r === 1 ? 11 : Math.min(10, c.r));
    const stake = (h) => h.hands.reduce((a, x) => a + x.bet, 0);
    const paid = (h) => h.hands.reduce((a, x) => a + (x.payout || 0), 0);
    const cur = (h) => h.hands[h.cur];
    const canSplit = (h) => { const x = cur(h); return !h.done && h.hands.length < MAX_HANDS && x.c.length === 2 && val(x.c[0]) === val(x.c[1]) && !(x.aces && x.c[0].r === 1); };
    const out = (h, extra = {}) => {
      const x = cur(h);
      return { game, hand: { p: x.c, pt: total(x.c), d: h.done ? h.d : [h.d[0]], dt: h.done ? total(h.d) : null, bet: stake(h), done: !!h.done,
        result: h.done ? (h.hands.length === 1 ? h.hands[0].result : "split") : null, payout: paid(h), cur: h.cur,
        hands: h.hands.map((y) => ({ p: y.c, pt: total(y.c), bet: y.bet, result: y.result || null, payout: y.payout || 0, dbl: !!y.dbl })),
        canDouble: !h.done && x.c.length === 2 && !x.aces, canSplit: canSplit(h) }, cash: store.cash(uid, season), ...extra };
    };
    const finish = (h) => {
      const dt = total(h.d), one = h.hands.length === 1;
      for (const x of h.hands) {
        const pt = total(x.c), nat = one && isBJ(x.c); // 21 on a split hand is just 21, not blackjack
        let pay = 0, result;
        if (pt > 21) result = "bust";
        else if (nat && !isBJ(h.d)) { result = "blackjack"; pay = Math.round(x.bet * 2.5); }
        else if (isBJ(h.d) && !nat) result = "dealer blackjack";
        else if (dt > 21) { result = "dealer busts"; pay = x.bet * 2; }
        else if (pt > dt) { result = "win"; pay = x.bet * 2; }
        else if (pt === dt) { result = "push"; pay = x.bet; }
        else result = "lose";
        Object.assign(x, { result, payout: pay });
      }
      const pay = paid(h);
      if (pay) store.addCash(uid, season, pay);
      h.done = true;
      log(stake(h), pay, { d: h.d, hands: h.hands.map((x) => ({ c: x.c, bet: x.bet, result: x.result, payout: x.payout })) });
      store.put(key, null);
      return h;
    };
    // move to the next unfinished hand; when none are left the dealer plays (unless every hand busted) and the round settles
    const next = (h) => {
      while (h.cur < h.hands.length && (h.hands[h.cur].done || total(h.hands[h.cur].c) >= 21)) { h.hands[h.cur].done = true; h.cur++; }
      if (h.cur < h.hands.length) { store.put(key, h); return out(h); }
      h.cur = h.hands.length - 1;
      if (h.hands.some((x) => total(x.c) <= 21)) while (total(h.d) < 17) h.d.push(card());
      return out(finish(h));
    };
    if (act === "state") return h ? out(h) : { game, hand: null, cash: store.cash(uid, season) };
    if (act === "deal") {
      if (h && !h.done) return out(h, { note: "Finish this hand first." });
      const e = take(bet); if (e) return { error: e };
      h = { cur: 0, hands: [{ c: [card(), card()], bet }], d: [card(), card()] };
      if (isBJ(h.hands[0].c) || isBJ(h.d)) return out(finish(h)); // dealer peeks; naturals settle right away
      store.put(key, h); return out(h);
    }
    if (!h || h.done) return { error: "Deal a hand first." };
    const x = cur(h);
    if (act === "hit") { if (x.aces) return { error: "Split aces get one card each." }; x.c.push(card()); return next(h); }
    if (act === "stand") { x.done = true; return next(h); }
    if (act === "double") {
      if (x.c.length !== 2 || x.aces) return { error: "You can only double on your first two cards." };
      const e = take(x.bet); if (e) return { error: e };
      x.bet *= 2; x.dbl = true; x.c.push(card()); x.done = true; return next(h);
    }
    if (act === "split") {
      if (!canSplit(h)) return { error: h.hands.length >= MAX_HANDS ? `Max ${MAX_HANDS} hands.` : "You can only split a pair." };
      const e = take(x.bet); if (e) return { error: e };
      const aces = x.c[0].r === 1, b = { c: [x.c.pop(), card()], bet: x.bet, aces };
      x.c.push(card()); x.aces = aces;
      h.hands.splice(h.cur + 1, 0, b);
      if (aces) { x.done = true; b.done = true; } // split aces: one card each, then stand
      return next(h);
    }
    return { error: "bad action" };
  }
  return { error: "Unknown game." };
}
