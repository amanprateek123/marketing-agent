import {
  answerHtml,
  costUsd,
  creativeFooter,
  matchCampaign,
  parseUpdate,
} from './bot.logic';

const ctx = {
  chatId: '-500',
  botUsername: 'astro91_ads_bot',
  startedAt: 1_000_000_000_000,
};
const now = ctx.startedAt / 1000 + 5;
const msg = (text: string, extra: Record<string, unknown> = {}) => ({
  message: {
    message_id: 7,
    date: now,
    text,
    chat: { id: -500 },
    from: { username: 'tanay' },
    ...extra,
  },
});

describe('parseUpdate', () => {
  it('reads the why button, commands, mentions and replies to the bot', () => {
    expect(
      parseUpdate(
        {
          callback_query: {
            id: 'q1',
            data: 'why:123',
            from: {},
            message: { message_id: 3, chat: { id: -500 } },
          },
        },
        ctx,
      ),
    ).toMatchObject({ type: 'why', campaignId: '123', callbackId: 'q1' });
    expect(
      parseUpdate(msg('/ask how is career report 23 nov?'), ctx),
    ).toMatchObject({ type: 'ask', text: 'how is career report 23 nov?' });
    expect(
      parseUpdate(msg('/deep@astro91_ads_bot Rahu Ketu'), ctx),
    ).toMatchObject({ type: 'deep', text: 'Rahu Ketu' });
    expect(parseUpdate(msg('@astro91_ads_bot why so low?'), ctx)).toMatchObject(
      { type: 'ask', text: 'why so low?' },
    );
    expect(
      parseUpdate(
        msg('and the budget?', {
          reply_to_message: {
            message_id: 4,
            from: { username: 'astro91_ads_bot' },
          },
        }),
        ctx,
      ),
    ).toMatchObject({ type: 'ask', replyTo: 4 });
    expect(parseUpdate(msg('/ask'), ctx)).toMatchObject({ type: 'help' });
  });

  it('ignores other chats, other bots, plain chatter and old messages', () => {
    expect(
      parseUpdate(
        { message: { ...msg('/ask x').message, chat: { id: -1 } } },
        ctx,
      ),
    ).toBeNull();
    expect(parseUpdate(msg('/ask@other_bot x'), ctx)).toBeNull();
    expect(parseUpdate(msg('lunch?'), ctx)).toBeNull();
    expect(
      parseUpdate(
        { message: { ...msg('/ask x').message, date: now - 3600 } },
        ctx,
      ),
    ).toBeNull();
  });
});

describe('matchCampaign', () => {
  const camps = [
    { id: '1', name: 'Career Report 23-Nov' },
    { id: '2', name: 'Career Report 3-11-2026_2026-11-03' },
    { id: '3', name: 'Rahu_Ketu_Campaign_2026-11-04' },
  ];
  it('finds by name words or id, and refuses ties', () => {
    expect(
      matchCampaign('why is career report 23 nov losing money', camps).id,
    ).toBe('1');
    expect(matchCampaign('how is rahu ketu doing', camps).id).toBe('3');
    expect(matchCampaign('check 2 please', camps).id).toBe('2');
    const tie = matchCampaign('how is career report', camps);
    expect(tie.id).toBeNull();
    expect(tie.candidates.map((c) => c.id)).toEqual(['1', '2']);
  });
});

it('answerHtml escapes and bolds labels', () => {
  expect(answerHtml('Why: ROAS <1\nFix: 1. cut')).toBe(
    '<b>Why:</b> ROAS &lt;1\n<b>Fix:</b> 1. cut',
  );
});

it('costUsd prices cached input apart; reasoning is inside output', () => {
  const usage = {
    input_tokens: 4461,
    input_tokens_details: { cached_tokens: 4458 },
    output_tokens: 1267,
    output_tokens_details: { reasoning_tokens: 1034 },
  };
  const p = { input: 0.1, cachedInput: 0.01, output: 0.5 };
  // 3 x 0.10 + 4458 x 0.01 + 1267 x 0.50 = 678.38 per 1M
  expect(costUsd(usage, p)).toBeCloseTo(0.00067838, 8);
  expect(costUsd(null, p)).toBe(0);
});

it('reads the creative ideas button and command', () => {
  expect(
    parseUpdate(
      {
        callback_query: {
          id: 'q2',
          data: 'ideas:123',
          from: {},
          message: { message_id: 3, chat: { id: -500 } },
        },
      },
      ctx,
    ),
  ).toMatchObject({ type: 'ideas', campaignId: '123', callbackId: 'q2' });
  expect(parseUpdate(msg('/ideas career report'), ctx)).toMatchObject({
    type: 'ideas_for',
    text: 'career report',
  });
});

describe('creativeFooter', () => {
  const ad = (adArchiveId: string, competitor: string, lastSeen: string) => ({
    adArchiveId,
    competitor,
    lastSeen,
  });
  it('links only shortlisted ads and flags the rest', () => {
    const f = creativeFooter(
      'Based on: our ad 120248512026050403 and AstroSage ad 111111111111111. Also Competitor ad #2222222222222222, competitor ad 111111111111111',
      '2026-11-30',
      [ad('111111111111111', 'AstroTalk', '2026-11-29')],
    );
    expect(f).toBe(
      [
        'Competitor shortlist: 1 ad from 1 advertiser that had run 30–90 days. Collected 2026-11-29 (1 day ago).',
        'AstroTalk: https://www.facebook.com/ads/library/?id=111111111111111',
        '⚠️ Not on the competitor shortlist: 2222222222222222',
      ].join('\n'),
    );
  });
  it('warns on the oldest collection, and when the shortlist is empty', () => {
    expect(
      creativeFooter('', '2026-11-30', [
        ad('1', 'A', '2026-11-29'),
        ad('2', 'B', '2026-11-01'),
      ]),
    ).toBe(
      '⚠️ Competitor shortlist: 2 ads from 2 advertisers that had run 30–90 days. Collected 2026-11-01 to 2026-11-29 (oldest 29 days ago). Some may no longer be running.',
    );
    expect(creativeFooter('', '2026-11-30', [])).toMatch(
      /No stored competitor ad/,
    );
  });
});
