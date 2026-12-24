import { CampaignInsightsService } from './campaign-insights.service';

const ID_A = 'a'.repeat(24);
const ID_B = 'b'.repeat(24);

function campaign(id: string, overrides: Record<string, unknown> = {}) {
  return {
    _id: id,
    tenantId: 'tenant-1',
    name: `Campaign ${id[0]}`,
    status: 'active',
    objective: 'OUTCOME_SALES',
    metricsCurrency: 'INR',
    metaAccountId: 'act_1',
    revenueBasis: 'meta_action_value',
    spend: 1000,
    impressions: 50_000,
    clicks: 400,
    conversions: 20,
    cpc: 2.5,
    launchedAt: new Date('2026-01-01T00:00:00Z'),
    dataAsOf: '2026-01-31T00:00:00.000Z',
    metaAdSets: [],
    ...overrides,
  };
}

function setup(rows: Array<Record<string, any>>) {
  const query = {
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    lean: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue(rows),
  };
  const campaignModel = { find: jest.fn().mockReturnValue(query) };
  const openai = {
    runChat: jest.fn().mockResolvedValue({ content: 'Fine.' }),
    runStructured: jest.fn().mockResolvedValue({
      data: {
        verdict: 'Campaign a did better.',
        winner: 'a',
        campaign: { takeaway: 'c', points: ['one', 'two'] },
        adSets: { takeaway: 's', points: [] },
        creatives: { takeaway: 'r', points: [] },
        nextSteps: ['1', '2', '3', '4', '5'],
      },
    }),
  };
  const service = new CampaignInsightsService(
    campaignModel as any,
    undefined as any,
    {
      forTenant: jest.fn().mockResolvedValue({}),
      forProduct: jest.fn().mockReturnValue(null),
    } as any,
    openai as any,
  );
  const sentData = () =>
    JSON.parse(
      openai.runStructured.mock.calls[0][0].userMessage.split('\n')[1],
    );
  return { service, campaignModel, openai, sentData };
}

describe('CampaignInsightsService.compare', () => {
  it.each([
    ['missing', undefined],
    ['not an array', ID_A],
    ['one id', [ID_A]],
    ['three ids', [ID_A, ID_B, 'c'.repeat(24)]],
    ['two valid ids plus junk', [ID_A, ID_B, null]],
    ['the same id twice', [ID_A, ID_A.toUpperCase()]],
    ['an invalid id', [ID_A, 'nope']],
    ['a query object', [ID_A, { $ne: null }]],
  ])('rejects %s with 400 before querying', async (_label, ids) => {
    const { service, campaignModel } = setup([]);
    await expect(service.compare('tenant-1', ids)).rejects.toMatchObject({
      status: 400,
    });
    expect(campaignModel.find).not.toHaveBeenCalled();
  });

  it('queries inside the tenant and returns 404 when one is missing', async () => {
    const { service, campaignModel, openai } = setup([campaign(ID_A)]);
    await expect(
      service.compare('tenant-1', [ID_A, ID_B]),
    ).rejects.toMatchObject({ status: 404 });
    expect(campaignModel.find).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      _id: { $in: [ID_A, ID_B] },
    });
    expect(openai.runStructured).not.toHaveBeenCalled();
  });

  it('keeps the requested order and the model winner for a fair pair', async () => {
    const { service, sentData } = setup([campaign(ID_B), campaign(ID_A)]);
    const result = await service.compare('tenant-1', [ID_A, ID_B]);
    expect(result.comparison.winner).toBe('a');
    expect(result.comparison.nextSteps).toHaveLength(4);
    expect(result.comparison.campaign).toBe('c\n- one\n- two');
    const { a, b } = sentData();
    expect([a.campaignId, b.campaignId]).toEqual([ID_A, ID_B]);
    expect(a).toMatchObject({
      cvr: 5,
      cpa: 50,
      cpc: 2.5,
      cpm: null,
      reach: null,
      daysSinceLaunch: 30,
    });
  });

  it('fills campaign funnel figures from the raw Meta action counts', async () => {
    const { service, sentData } = setup([
      campaign(ID_A, {
        revenue: 5000,
        goalResultInputs: {
          actionCounts: { link_click: 200, omni_add_to_cart: 40 },
        },
      }),
      campaign(ID_B),
    ]);
    await service.compare('tenant-1', [ID_A, ID_B]);
    const { a, b } = sentData();
    expect(a).toMatchObject({
      linkClicks: 200,
      costPerLinkClick: 5,
      addToCart: 40,
      costPerAddToCart: 25,
      initiateCheckout: 0,
      costPerCheckout: null,
      aov: 250,
    });
    // Nothing recorded stays unknown, never zero.
    expect(b).toMatchObject({ linkClicks: null, addToCart: null });
  });

  it('reads the top-spending ad sets and ads and reports coverage', async () => {
    const byIndex = (n: number, extra = {}) =>
      Array.from({ length: n }, (_, i) => ({
        id: String(i),
        name: `n${i}`,
        spend: i,
        ...extra,
      }));
    const metaAdSets = byIndex(14, {
      ads: byIndex(10, { creativeBody: 'x'.repeat(500) }),
    });
    const { service, sentData } = setup([
      campaign(ID_A, { metaAdSets }),
      campaign(ID_B),
    ]);
    const result = await service.compare('tenant-1', [ID_A, ID_B]);
    const { adSets } = sentData().a;
    expect(adSets[0].name).toBe('n13');
    expect(adSets.at(-1).name).toBe('n2');
    expect(adSets[0].ads[0].name).toBe('n9');
    expect(adSets[0].ads[0].creativeBody).toHaveLength(300);
    expect(metaAdSets[0].name).toBe('n0');
    expect(result.coverage).toEqual({
      // One ad set, and one ad in each, spent nothing.
      a: { adSetsRead: 12, adSetsTotal: 13, adsRead: 96, adsTotal: 117 },
      b: { adSetsRead: 0, adSetsTotal: 0, adsRead: 0, adsTotal: 0 },
    });
  });

  it.each([
    ['currencies differ', { metricsCurrency: 'USD' }],
    ['one campaign has no spend', { spend: 0 }],
    ['one campaign was barely shown', { impressions: 999 }],
  ])('forces no winner when %s', async (_label, overrides) => {
    const { service, openai } = setup([
      campaign(ID_A),
      campaign(ID_B, overrides),
    ]);
    const result = await service.compare('tenant-1', [ID_A, ID_B]);
    expect(result.comparison.winner).toBe('none');
    expect(openai.runStructured.mock.calls[0][0].userMessage).toContain(
      'NO WINNER',
    );
  });

  it.each([
    [9, 'none'],
    [10, 'a'],
  ])('with %i results in total the winner is %s', async (total, winner) => {
    const { service } = setup([
      campaign(ID_A, { conversions: total }),
      campaign(ID_B, { conversions: 0 }),
    ]);
    const result = await service.compare('tenant-1', [ID_A, ID_B]);
    expect(result.comparison.winner).toBe(winner);
  });

  it('names a winner on few results when neither campaign is judged on them', async () => {
    const traffic = { objective: 'OUTCOME_TRAFFIC', conversions: 0 };
    const { service } = setup([
      campaign(ID_A, traffic),
      campaign(ID_B, traffic),
    ]);
    const result = await service.compare('tenant-1', [ID_A, ID_B]);
    expect(result.comparison.winner).toBe('a');
  });

  it('sends differences, targeting and the last week, without unspent ads', async () => {
    const { service, openai, sentData } = setup([
      campaign(ID_A, {
        metaAdSets: [
          {
            id: '1',
            spend: 5,
            age: '25-60',
            targetingDetail: {
              geo: { countries: ['IN'], regions: [] },
              flexibleSpec: [{ interests: [{ id: '9', name: 'Astrology' }] }],
              customAudiences: [{ id: '7', name: 'Past buyers' }],
            },
            ads: [
              { id: '1', spend: 5, last7d: { spend: 2, conversions: 1 } },
              { id: '2', spend: 0 },
            ],
          },
          { id: '2', spend: 0 },
        ],
      }),
      campaign(ID_B, { spend: 1500, cpc: null }),
    ]);
    await service.compare('tenant-1', [ID_A, ID_B]);
    const { a, differences, topAds } = sentData();
    expect(topAds.a).toEqual([
      {
        name: 'Untitled ad',
        spend: 5,
        percentOfCampaignSpend: 1,
        adSet: 'Untitled ad group',
      },
    ]);
    expect(differences.spend).toEqual({ change: 500, percent: 50 });
    expect(differences.cpc).toBeUndefined();
    expect(a.adSets).toHaveLength(1);
    expect(a.adSets[0].ads).toHaveLength(1);
    expect(a.adSets[0].ads[0].last7d).toMatchObject({
      spend: 2,
      conversions: 1,
    });
    expect(a.adSets[0].targeting).toEqual({
      age: '25-60',
      countries: ['IN'],
      detailedTargeting: ['Astrology'],
      customAudiences: ['Past buyers'],
      metaMayWidenAudience: false,
    });
    expect(openai.runStructured.mock.calls[0][0].model).toBe('gpt-6-luna');
  });

  it('adds pair caveats and prefixes each campaign caveat with its name', async () => {
    const { service } = setup([
      campaign(ID_A),
      campaign(ID_B, {
        objective: 'OUTCOME_TRAFFIC',
        metricsCurrency: 'USD',
        launchedAt: new Date('2026-01-29T00:00:00Z'),
        revenueBasis: 'configured_conversion_value',
        conversions: 1,
      }),
    ]);
    const { caveats } = await service.compare('tenant-1', [ID_A, ID_B]);
    for (const expected of [
      /different objectives/,
      /different currencies \(INR and USD\)/,
      /30 and 2 day\(s\)/,
      /^Campaign b: Revenue is estimated/,
      /^Campaign b: Very little data/,
      /^Campaign a: No ad groups/,
    ]) {
      expect(caveats).toContainEqual(expect.stringMatching(expected));
    }
  });

  it('returns 503 when the model call fails', async () => {
    const { service, openai } = setup([campaign(ID_A), campaign(ID_B)]);
    openai.runStructured.mockRejectedValue(new Error('secret upstream detail'));
    await expect(
      service.compare('tenant-1', [ID_A, ID_B]),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.not.stringContaining('secret'),
    });
  });
});

describe('CampaignInsightsService existing flows', () => {
  it('ask() still answers, now reading the biggest spenders first', async () => {
    const metaAdSets = [
      { id: '1', name: 'small', spend: 1 },
      { id: '2', name: 'big', spend: 9 },
    ];
    const { service } = setup([campaign(ID_A, { metaAdSets })]);
    const result = await service.ask('tenant-1', 'how is it?', {
      campaignId: ID_A,
    });
    expect(result.answered).toBe(true);
    expect(result.context.campaign?.adSets.map((s) => s.name)).toEqual([
      'big',
      'small',
    ]);
  });

  it('lists account, currency and launch date with empty fallbacks', async () => {
    const { service } = setup([campaign(ID_A), { _id: ID_B }]);
    const rows = await service.listCampaigns('tenant-1');
    expect(rows[0]).toMatchObject({
      metaAccountId: 'act_1',
      currency: 'INR',
      launchedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(rows[1]).toMatchObject({
      metaAccountId: '',
      currency: '',
      launchedAt: null,
    });
  });
});

describe('CampaignInsightsService.askPair', () => {
  const pair = [campaign(ID_A), campaign(ID_B)];

  it.each([undefined, '   ', { $ne: 1 }, 'x'.repeat(1001)])(
    'rejects the question %p before querying',
    async (question) => {
      const { service, campaignModel } = setup(pair);
      await expect(
        service.askPair('tenant-1', [ID_A, ID_B], question, []),
      ).rejects.toMatchObject({ status: 400 });
      expect(campaignModel.find).not.toHaveBeenCalled();
    },
  );

  it('answers from both campaigns and the recent conversation', async () => {
    const { service, campaignModel, openai } = setup(pair);
    const history = [
      ...Array.from({ length: 10 }, (_, i) => ({
        role: 'user',
        content: `old-${i}.`,
      })),
      null,
      { role: 'assistant', content: 'latest reply' },
    ];
    const result = await service.askPair(
      'tenant-1',
      [ID_A, ID_B],
      ' Which is cheaper? ',
      history,
    );
    expect(result).toEqual({ answer: 'Fine.' });
    expect(campaignModel.find.mock.calls[0][0].tenantId).toBe('tenant-1');
    const { userMessage, model } = openai.runChat.mock.calls[0][0];
    expect(model).toBe('gpt-6-luna');
    const sent = JSON.parse(userMessage.split('\n')[1]);
    expect([sent.a.campaignId, sent.b.campaignId]).toEqual([ID_A, ID_B]);
    expect(userMessage).not.toContain('old-0.');
    expect(userMessage).toContain('User: old-1.');
    expect(userMessage).toContain('You: latest reply');
    expect(userMessage).toMatch(/QUESTION: Which is cheaper\?$/);
  });

  it('returns 503 when the model fails or says nothing', async () => {
    const { service, openai } = setup(pair);
    openai.runChat.mockRejectedValueOnce(new Error('down'));
    openai.runChat.mockResolvedValueOnce({ content: ' ' });
    for (let i = 0; i < 2; i++) {
      await expect(
        service.askPair('tenant-1', [ID_A, ID_B], 'Why?', undefined),
      ).rejects.toMatchObject({ status: 503 });
    }
  });
});
