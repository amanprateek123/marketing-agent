import { ManualCampaignService } from './manual-campaign.service';

describe('manual placement configuration', () => {
  const service = Object.create(ManualCampaignService.prototype);
  it.each(['custom', 'advantage_plus'])(
    'preserves overrides for %s campaigns',
    (campaignType) => {
      const imagePlacementOverrides = { feed: '1:1', vertical: '9:16' };
      const result = service.buildAdSetConfigs(
        {
          name: 'Test',
          campaignType,
          adSets: [
            {
              name: 'Ad set',
              audienceType: 'advantage_plus',
              budgetPercent: 100,
              placementPreset: 'everywhere',
              imagePlacementOverrides,
            },
          ],
        },
        { copyVariants: [{ headline: 'Test' }] },
        { products: [] },
      );
      expect(result[0]).toMatchObject({
        placementPreset: 'everywhere',
        imagePlacementOverrides,
      });
    },
  );
  it.each(['custom', 'advantage_plus'])(
    'keeps age and gender on Advantage+ ad sets in %s campaigns',
    (campaignType) => {
      const build = (adSet: object) =>
        service.buildAdSetConfigs(
          {
            name: 'Test',
            campaignType,
            adSets: [
              { name: 'A', audienceType: 'advantage_plus', budgetPercent: 100, ...adSet },
            ],
          },
          { copyVariants: [{ headline: 'Test' }] },
          { products: [] },
        )[0];
      expect(build({ ageMin: 30, ageMax: 50, gender: 'male' })).toMatchObject({
        ageMin: 30,
        ageMax: 50,
        gender: 'male',
        suggestDemographics: true,
      });
      expect(() => build({ ageMin: 50, ageMax: 30 })).toThrow('minimum age');
    },
  );
  it('rejects unsupported ratios before saving ad sets', () => {
    expect(() =>
      service.buildAdSetConfigs(
        { adSets: [{ imagePlacementOverrides: { feed: '3:2' } }] },
        { copyVariants: [] },
        {},
      ),
    ).toThrow('Invalid image placement override');
  });
});
