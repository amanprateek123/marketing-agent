import { belowGoal, cpaJump, overMax, scale, spendPace } from './watcher.logic';

const c = { id: 'c1', name: 'Career Report' };

describe('watcher rules', () => {
  it('cpaJump: alerts on a real rise, not on noise or few purchases', () => {
    // ₹400 → ₹800 on 15 vs 70 purchases: real.
    expect(
      cpaJump(
        c,
        { spend: 12000, purchases: 15, revenue: 0 },
        { spend: 28000, purchases: 70, revenue: 0 },
      )?.kind,
    ).toBe('cpa_jump');
    // Same rise on 4 purchases: too few.
    expect(
      cpaJump(
        c,
        { spend: 3200, purchases: 4, revenue: 0 },
        { spend: 28000, purchases: 70, revenue: 0 },
      ),
    ).toBeNull();
    // +10%: under the bar.
    expect(
      cpaJump(
        c,
        { spend: 13200, purchases: 30, revenue: 0 },
        { spend: 28000, purchases: 70, revenue: 0 },
      ),
    ).toBeNull();
  });

  it('spendPace: fast before 6 PM, slow after 2 PM, quiet otherwise', () => {
    expect(spendPace(c, 1900, 2000, 13)?.kind).toBe('spend_fast');
    expect(spendPace(c, 1900, 2000, 19)).toBeNull();
    expect(spendPace(c, 300, 2000, 16)?.kind).toBe('spend_slow'); // expected ~1,333
    expect(spendPace(c, 300, 2000, 10)).toBeNull(); // too early to call slow
    expect(spendPace(c, 900, 2000, 16)).toBeNull();
    expect(spendPace(c, 900, null, 16)).toBeNull();
  });

  it('scale: needs goal ROAS, enough purchases, full budget use, room under max', () => {
    const owner = { id: 'as1', name: 'A-Statics', level: 'adset' as const };
    const good = { spend: 4400, purchases: 9, revenue: 7000 }; // ROAS 1.59, ₹1,467/day
    expect(scale(c, owner, good, 1500, 1.2, 3000)?.kind).toBe('scale');
    expect(scale(c, owner, good, 1500, null, 3000)).toBeNull(); // no goal
    expect(scale(c, owner, good, 1500, 1.8, 3000)).toBeNull(); // under goal
    expect(scale(c, owner, good, 3000, 1.2, 3000)).toBeNull(); // at max already
    expect(scale(c, owner, good, 2500, 1.2, null)).toBeNull(); // budget not the limit
    expect(
      scale(c, owner, { ...good, purchases: 3 }, 1500, 1.2, null),
    ).toBeNull();
  });

  it('belowGoal: real spend well under goal; quiet without a goal or spend', () => {
    const w = { spend: 13534, purchases: 2, revenue: 3113 }; // ROAS 0.23
    const meta = { purchases: 6, revenue: 9000 };
    expect(belowGoal(c, w, meta, 1, 'first-party')?.text).toContain(
      'Meta reports ROAS 0.66',
    );
    expect(belowGoal(c, w, meta, null, 'first-party')).toBeNull();
    expect(
      belowGoal(c, { ...w, spend: 2000 }, meta, 1, 'first-party'),
    ).toBeNull();
    expect(
      belowGoal(c, { ...w, revenue: 12000 }, meta, 1, 'first-party'),
    ).toBeNull(); // 0.89
  });

  it('overMax: budget above the owner max only', () => {
    expect(overMax(c, 4500, 3000)?.kind).toBe('over_max');
    expect(overMax(c, 3000, 3000)).toBeNull();
    expect(overMax(c, 4500, null)).toBeNull();
  });
});
