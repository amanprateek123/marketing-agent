import { validateImagePlacementOverrides } from '../meta-ads/image-placement-overrides';
import { completeCampaignLaunch, expectedLaunchAdCount } from './complete-campaign-launch';
import { validateLaunchAssets } from '../meta-ads/validate-launch-assets';
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AgentType } from '../../claude/claude.types';
import { CompanyDocument } from '../../companies/schemas/company.schema';
import { ActionLoggerService } from '../../common/action-logger/action-logger.service';
import { CampaignsService } from '../campaigns.service';
import { Campaign, CampaignDocument } from '../schemas/campaign.schema';
import { CreativeBrief, CreativeBriefDocument } from '../../pipeline/schemas/creative-brief.schema';
import { CreativePackage, CreativePackageDocument } from '../../creative/schemas/creative-package.schema';
import { ImageResizerService, ExtendRatio, RatioMap, classifyRatio } from '../../common/media/image-resizer.service';
import { SafetyChecks } from './safety-checks';
import { CampaignReviewTeamService, CampaignReviewOutput } from '../../teams/campaign-review-team.service';
import { MetaAdsService, MetaLaunchRollbackError } from '../meta-ads/meta-ads.service';
import {
  VALID_OPTIMIZATION_GOALS,
  resolveOptimizationGoalForLaunch,
} from '../meta-ads/optimization-goals';
import { AlertsService } from '../../delivery/alerts.service';
import { CompaniesService } from '../../companies/companies.service';
import { applyAudienceTargeting } from './audience-targeting-resolver';
import {
  assertProductLaunchable,
  findProductByName,
  resolveCampaignProduct,
} from './resolve-campaign-product';
import { buildMetaCampaignName } from './meta-campaign-name.util';
import { clampAgeRanges, enforceGeoLanguageCoherence, checkAdSetOverlap } from './targeting-validator';
import { getEffectiveConversionValue, getGrossConversionValue } from '../../common/conversion-value.util';
import axios from 'axios';
import {
  checkLaunchAudiences,
  dropUnavailablePurchaserExclusions,
  markOptionalPurchaserExclusions,
  purchaserAudienceIds,
} from './launch-audience-check';
import { probeVideoRatio } from '../../common/media/video-probe';
import {
  CampaignBudgetGuardService,
  CampaignBudgetReservation,
} from './campaign-budget-guard.service';

@Injectable()
export class CampaignCreatorService {
  private readonly logger = new Logger(CampaignCreatorService.name);

  constructor(
    private readonly campaignsService: CampaignsService,
    private readonly campaignBudgetGuard: CampaignBudgetGuardService,
    private readonly companiesService: CompaniesService,
    private readonly actionLogger: ActionLoggerService,
    private readonly campaignReviewTeam: CampaignReviewTeamService,
    private readonly metaAdsService: MetaAdsService,
    private readonly alerts: AlertsService,
    @InjectModel(Campaign.name)
    private readonly campaignModel: Model<CampaignDocument>,
    @InjectModel(CreativeBrief.name)
    private readonly creativeBriefModel: Model<CreativeBriefDocument>,
    @InjectModel(CreativePackage.name)
    private readonly creativePackageModel: Model<CreativePackageDocument>,
    private readonly imageResizer: ImageResizerService,
  ) {}

  /** Feed and Stories/Reels sizes prepared before uploading to Meta. */
  private static readonly LAUNCH_RATIOS: readonly ExtendRatio[] = ['4:5', '9:16'];

  /**
   * Phase G Step 1: Safety checks → Campaign Review Team → save as pending_approval → Slack notification.
   * Does NOT launch on Meta. Waits for human approval via /approve endpoint.
   */
  async create(
    brief: CreativeBriefDocument,
    creativePackage: CreativePackageDocument,
    company: CompanyDocument,
    runId: string,
  ): Promise<CampaignDocument> {
    // ── ALL SAFETY CHECKS — TypeScript level, Claude cannot override ──────────
    SafetyChecks.checkForbiddenTopics(brief, company);
    SafetyChecks.checkCampaignBudget(brief.suggestedBudget, company);
    await SafetyChecks.checkWeeklyBudget(company.tenantId, brief.suggestedBudget, company, this.campaignsService);
    await SafetyChecks.checkCampaignsPerRun(company.tenantId, runId, company, this.campaignsService);

    this.logger.log(
      `Safety checks passed — running campaign review: tenantId=${company.tenantId} briefId=${brief.briefId}`,
    );

    // ── Auto-create pixel-based audiences if missing ─────────────────────────
    try {
      await this.ensurePixelAudiences(company);
    } catch (err: any) {
      this.logger.warn(`Audience auto-creation failed (proceeding without): ${err.message}`);
    }

    // ── Campaign Review Team — debate before launch (retry + fallback) ─────
    let finalBudget = brief.suggestedBudget;
    let review: CampaignReviewOutput | null = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        this.logger.log(`Campaign Review Team attempt ${attempt}/2 | tenant: ${company.tenantId}`);
        review = await this.campaignReviewTeam.review(
          {
            topic: brief.topic,
            angle: brief.angle,
            platform: brief.platform,
            format: brief.format,
            audience: brief.audience,
            hook: brief.hook,
            keyMessage: brief.keyMessage,
            conversionBridge: brief.conversionBridge,
            suggestedBudget: brief.suggestedBudget,
            // Without `product`, the review team's `(brief as any).product` resolved
            // to undefined — productBlock, audience segments, conversionEvent, and
            // landing-URL lookup all fell through to defaults on every campaign.
            product: brief.product ?? '',
            audienceStage: (brief as any).audienceStage ?? 'cold',
            // Exploit-winner marker — when set, Campaign Review skips the
            // cold-start 50-60% cut and defaults to the source winner's
            // budgetTier. Additionally TS-enforces a floor below (cannot be
            // overridden by LLM).
            winnerCloneOf: (brief as any).winnerCloneOf,
          },
          creativePackage,
          company,
          runId,
        );

        // Validate: did a real review happen?
        if (review && review.debateRounds > 0) {
          break; // valid review
        }

        this.logger.warn(`Campaign Review returned invalid result on attempt ${attempt}`);
        review = null;
      } catch (err: any) {
        this.logger.warn(`Campaign Review attempt ${attempt} failed: ${err.message}`);
        review = null;
      }
    }

    if (review) {
      if (!review.approved) {
        this.logger.warn(`Campaign Review Team rejected campaign: ${review.debateRationale}`);

        await this.alerts.raise({
          kind: 'campaign_rejected_by_review',
          severity: 'warn',
          title: `The review team turned down "${brief.topic}"`,
          body: `Budget asked: ₹${Number(brief.suggestedBudget).toLocaleString('en-IN')}. Why: ${review.debateRationale}`,
        });

        throw new Error(`Campaign rejected by review team: ${review.debateRationale}`);
      }

      if (review?.adjustments?.budgetAdjusted) {
        finalBudget = review.adjustments.recommendedBudget;
        this.logger.log(`Budget adjusted: ₹${brief.suggestedBudget} → ₹${finalBudget}`);
      }

      // Use campaign config budget if available
      if (review?.campaign?.budget) {
        finalBudget = review.campaign.budget;
      }

      // ── Winner-clone floor (TS-enforced — LLM cannot override) ──────────────
      // When this brief was tagged as a clone of a proven winner, the Review
      // Team prompt is told to default to the source winner's budgetTier.
      // If the LLM still cuts the budget below that floor (e.g. via the
      // generic "be conservative" prior), restore it here. The whole point
      // of the exploit-winner arm is that the budget tier was already proven —
      // cutting it back to cold-start sizes defeats the propagation loop.
      const winnerCloneOf = (brief as any).winnerCloneOf;
      if (winnerCloneOf?.budgetTier && finalBudget < winnerCloneOf.budgetTier) {
        this.logger.warn(
          `Winner-clone budget floor: review cut ₹${finalBudget} below source winner tier ₹${winnerCloneOf.budgetTier} — restoring to source tier`,
        );
        finalBudget = winnerCloneOf.budgetTier;
      }

      // Re-validate adjusted budget against safety caps — review team cannot override TypeScript limits
      if (finalBudget > company.maxBudgetPerCampaign) {
        this.logger.warn(`Review team budget ₹${finalBudget} exceeds cap ₹${company.maxBudgetPerCampaign} — clamping`);
        finalBudget = company.maxBudgetPerCampaign;
      }
      await SafetyChecks.checkWeeklyBudget(company.tenantId, finalBudget, company, this.campaignsService);

      // ── audienceStage guard: warm/hot MUST use custom-audience retargeting ──
      // Funnel-stage taxonomy (industry-standard):
      //   cold = lookalikes / interests / advantage_plus / broad (no brand engagement)
      //   warm = custom retargeting (site visitors / engagers / video viewers)
      //   hot  = cart abandoners / initiate_checkout / 30d engaged
      // Lookalikes are NEVER warm — being a lookalike of a buyer is still
      // prospecting because that person has not engaged with our brand.
      // For warm/hot briefs, ONLY custom/retarget audience types are valid;
      // lookalike/advantage_plus/interest are category errors → reject.
      const briefStage = (brief as any).audienceStage as 'cold' | 'warm' | 'hot' | undefined;
      if (briefStage === 'warm' || briefStage === 'hot') {
        const PROSPECTING_TYPES = new Set(['advantage_plus', 'broad', 'lookalike', 'interest']);
        const offenders = ((review.campaign?.adSets ?? []) as any[])
          .filter(as => PROSPECTING_TYPES.has(as.audienceType))
          .map(as => `${as.name} (${as.audienceType})`);
        if (offenders.length > 0) {
          throw new Error(
            `Campaign rejected: ${briefStage} brief requires retargeting custom audiences (audienceType "custom" or "retarget"), but ${offenders.length} ad set(s) used cold-prospecting types: ${offenders.join(', ')}. Lookalike/advantage_plus/interest are NEVER warm — they reach people who have not engaged with our brand. Review the brief: either retag as cold, or supply a real custom-audience metaAudienceId.`,
          );
        }

        // ── Second guard: warm/hot + retarget/custom MUST have a metaAudienceId ──
        // The May 14 KAAL_SARPA campaign exposed this gap: Review Team picked
        // audienceType="retarget" (correct) but omitted metaAudienceId. At Meta
        // launch, meta-ads.service.ts:531 requires both to attach custom_audiences;
        // missing metaAudienceId silently fell through to Advantage+ broad
        // delivery — warm copy ("Aapki kundli wait kar rahi hai") got served
        // to cold audience. Throw early so the operator picks an audience.
        const RETARGET_TYPES = new Set(['retarget', 'custom']);
        const adSetsWithoutAudience = ((review.campaign?.adSets ?? []) as any[])
          .filter(as => RETARGET_TYPES.has(as.audienceType) && !as.metaAudienceId)
          .map(as => as.name);
        if (adSetsWithoutAudience.length > 0) {
          throw new Error(
            `Campaign rejected: ${briefStage} brief has ${adSetsWithoutAudience.length} ad set(s) with audienceType=retarget/custom but no metaAudienceId set: ${adSetsWithoutAudience.join(', ')}. Without metaAudienceId, Meta launches with no custom_audiences attached → defaults to Advantage+ broad delivery (cold prospecting traffic gets warm copy). Set metaAudienceId to a real custom audience ID from product.metaAudiences.`,
          );
        }
      }

      this.logger.log(`Campaign Review Team approved | rounds: ${review.debateRounds} | adSets: ${review.campaign?.adSets?.length ?? 0}`);
    } else {
      // ── Deterministic fallback ─────────────────────────────────────────────
      // Was: throw + save FAILED_* row → the brief's angle was lost entirely
      // (see FAILED_ASTROTALK_TRUST_FLIGHT, 91astrology 2026-05-23 — strong
      // competitor-displacement angle killed because Campaign Review's two
      // attempts both returned unparseable JSON).
      //
      // Now: when the Review Team fails, build a conservative TypeScript-only
      // config from the brief + product defaults, mark it pending_approval
      // with a clear `used_deterministic_fallback` note in reviewNotes so the
      // operator can sanity-check before approving. Strong-angle briefs no
      // longer die from formatting bugs.
      this.logger.warn(
        `Campaign Review Team failed after 2 attempts — falling back to deterministic config for brief ${brief.briefId}`,
      );
      review = this.buildFallbackReview(brief, company);
      finalBudget = review.campaign.budget;
    }

    // ── Idempotency: don't create duplicate campaigns for same brief ──────────
    // Superseded campaigns are explicitly retired (regenerate flow) — ignore them
    // so the regenerate endpoint can produce a fresh pending_approval campaign.
    const existingCampaign = await this.campaignModel.findOne({
      tenantId: company.tenantId,
      runId,
      briefId: brief.briefId,
      status: { $ne: 'superseded' },
    }).exec();
    if (existingCampaign) {
      this.logger.warn(`Campaign already exists for briefId=${brief.briefId} runId=${runId} — returning existing`);
      return existingCampaign;
    }

    // ── Save as pending_approval — do NOT launch yet ─────────────────────────
    // AGENT_ prefix lets the marketing team distinguish autonomous-agent campaigns
    // from human-created ones in the Meta Ads Manager list view.
    const topicSlug = brief.topic.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 30);
    const campaignName = `AGENT_${topicSlug}_${new Date().toISOString().split('T')[0]}`;

    // Canonicalize the brief's product name so launch() resolves it by exact
    // match. A brief naming a product that doesn't exist is NOT fatal here —
    // the campaign is only pending_approval and nothing has spent money — but
    // it must be loud: /approve then refuses to launch rather than guessing,
    // and the approval preview shows it as a blocker the operator can fix with
    // PATCH /config { productName }.
    let campaignProductName = (brief.product ?? '').trim();
    if (campaignProductName) {
      try {
        campaignProductName = findProductByName(
          (company as any).products ?? [],
          campaignProductName,
        ).product.name;
      } catch (err: any) {
        this.logger.error(
          `Brief ${brief.briefId} names product "${brief.product}", which does not resolve for tenant ${company.tenantId}: ${err.message} — campaign saved, but it will refuse to launch until productName is corrected.`,
        );
      }
    } else {
      this.logger.warn(
        `Brief ${brief.briefId} has no product — campaign ${campaignName} will resolve its product at launch only if the tenant has exactly one active product.`,
      );
    }

    const campaign = await this.campaignModel.create({
      tenantId: company.tenantId,
      runId,
      briefId: brief.briefId,
      name: campaignName,
      // Record the brief's product now, while we still have it. launch() reads
      // this for the landing URL / pixel / custom conversion instead of
      // re-deriving the product from conversionEvent hours later.
      productName: campaignProductName,
      topic: brief.topic ?? '',
      angle: brief.angle ?? '',
      creativePackageId: creativePackage?._id?.toString() ?? '',
      metaCampaignId: '',
      status: 'pending_approval',
      budget: finalBudget,
      objective: company.primaryObjective,
      reviewNotes: review?.debateRationale ?? '',
      reviewAdjustments: review?.adjustments ?? undefined,
      reviewDebateLog: review?.debateLog ?? [],
      campaignConfig: review?.campaign ?? undefined,
      // Stamp prompt version so we can later answer "did campaigns generated
      // under v(N) outperform v(N+1)?" before deciding to roll back prompts.
      promptsVersion: (company as any).promptsVersion ?? 1,
    });

    await this.actionLogger.log({
      tenantId: company.tenantId,
      runId,
      agent: AgentType.CAMPAIGN_CREATOR,
      action: 'campaign_pending_approval',
      reason: `Campaign reviewed and awaiting human approval | budget: ₹${finalBudget}${review ? ` (${review.debateRationale})` : ''}`,
      outcome: `Campaign saved as pending_approval`,
      metadata: { briefId: brief.briefId, campaignName },
    });

    // ── Tell the dashboard a campaign is waiting for approval ───────────────
    await this.alerts.raise({
      kind: 'campaign_awaiting_approval',
      severity: 'warn',
      title: `"${brief.topic}" is waiting for your approval`,
      body: `Daily budget ₹${Number(finalBudget).toLocaleString('en-IN')}. Approve or reject it on the Campaigns page.${review?.debateRationale ? ` Review team: ${review.debateRationale}` : ''}`,
      dedupeKey: `approve:${company.tenantId}:${(campaign as any)._id.toString()}`,
    });

    this.logger.log(
      `Campaign pending approval: tenantId=${company.tenantId} budget=₹${finalBudget} | dashboard alert raised`,
    );

    return campaign;
  }

  /**
   * Landing-page A/B test launcher (operator-triggered, via CreativeController).
   * Builds ONE campaign with TWO ad sets that are identical in audience and
   * creatives and differ ONLY by destination URL (landingUrlOverride). Meta's
   * per-ad-set reporting then isolates which landing page converts better.
   *
   * Deterministic — bypasses the Campaign Review Team (the structure is fixed:
   * two 50/50 URL-split ad sets). Creative is produced upstream by the caller
   * and passed in held-constant. Saves as pending_approval; the operator
   * launches via the normal /approve endpoint. Report-only: the winner is
   * surfaced by the audit loop, never auto-promoted to product.landingUrl.
   */
  async createLandingPageTest(opts: {
    tenantId: string;
    briefId: string;
    runId: string;
    briefData: {
      topic: string; angle: string; platform: string; format: string; audience: string;
      hook: string; keyMessage: string; conversionBridge: string;
      targetSegment?: string; targetLanguage?: string; audienceStage?: 'cold' | 'warm' | 'hot';
    };
    creativePackage: CreativePackageDocument;
    company: CompanyDocument;
    productName: string;
    controlUrl: string;
    variantUrl: string;
    budget: number;
    audienceType?: string;
    metaAudienceId?: string;
  }): Promise<CampaignDocument> {
    const { tenantId, briefId, runId, briefData, creativePackage, company, productName, controlUrl, variantUrl, budget } = opts;

    const product = (company.products ?? []).find(p => p.name === productName);
    if (!product) throw new Error(`Product "${productName}" not found for tenant ${tenantId}`);
    if (!controlUrl) throw new Error(`Product "${productName}" has no landingUrl (the control page). Set it before running a landing-page test.`);
    if (!variantUrl) throw new Error(`variantUrl (the challenger landing page) is required.`);
    if (controlUrl === variantUrl) throw new Error(`variantUrl must differ from the product's current landingUrl (control).`);

    // Guard: don't stack a second test on the same product while one runs.
    if (product.landingPageTest?.status === 'running') {
      throw new Error(`A landing-page test is already running for "${productName}" (campaign ${product.landingPageTest.campaignId}). Conclude it before starting another.`);
    }

    // Budget safety — same TypeScript caps every campaign honours.
    SafetyChecks.checkCampaignBudget(budget, company);
    await SafetyChecks.checkWeeklyBudget(tenantId, budget, company, this.campaignsService);

    // Resolve the held-constant audience: explicit > tightest buyer-lookalike >
    // advantage_plus broad (the merge that would collapse the two ad sets is
    // skipped in launch() because campaignConfig.isLandingPageTest is set).
    let audienceType = opts.audienceType;
    let metaAudienceId = opts.metaAudienceId;
    if (!metaAudienceId) {
      const lookalike = (product.metaAudiences ?? [])
        .filter(a => a.type === 'lookalike')
        .sort((a, b) => (a.lookalikePercent ?? 99) - (b.lookalikePercent ?? 99))[0];
      if (lookalike) {
        audienceType = 'lookalike';
        metaAudienceId = lookalike.id;
      }
    }
    if (!audienceType) audienceType = 'advantage_plus';

    // Variant indices that actually rendered an image — these creatives ship
    // IDENTICALLY in both ad sets so the URL is the only difference.
    const availableVariants = ((creativePackage as any).images ?? [])
      .filter((im: any) => im.imageUrl)
      .map((im: any) => im.variantIndex)
      .sort((a: number, b: number) => a - b);
    if (availableVariants.length === 0) {
      throw new Error(`Creative package ${(creativePackage as any)._id} has no rendered images — cannot launch a landing-page test.`);
    }

    const optimizationGoal = product.metaOptimizationGoal || 'OFFSITE_CONVERSIONS';
    const conversionEvent = product.customEventName || product.conversionEvent || 'Purchase';
    const conversionValue = getGrossConversionValue(product);
    // Meta rejects the legacy lowercase company.primaryObjective ('conversions');
    // use the modern sales objective the proven fallback path (buildFallbackReview)
    // ships — every other agent campaign launches with OUTCOME_SALES.
    const objective = 'OUTCOME_SALES';
    const dateTag = new Date().toISOString().split('T')[0];

    const baseAdSet = {
      budgetPercent: 50,
      audienceType,
      metaAudienceId,
      optimizationGoal,
      ads: availableVariants,
      creativeFormat: 'image' as const,
    };
    const campaignConfig = {
      // Marks this as an LP test so launch() skips the advantage_plus merge that
      // would otherwise collapse the two URL-split ad sets into one.
      isLandingPageTest: true,
      budget,
      objective,
      conversionEvent,
      conversionValue,
      adSets: [
        { ...baseAdSet, name: `LP_A_CONTROL_${dateTag}`, landingUrlOverride: controlUrl },
        { ...baseAdSet, name: `LP_B_VARIANT_${dateTag}`, landingUrlOverride: variantUrl },
      ],
      scaleRules: '',
      pauseRules: '',
    };

    // Persist a CreativeBrief so launch() resolves product context and the audit
    // loop can attribute the test by briefId.
    await this.creativeBriefModel.updateOne(
      { tenantId, briefId },
      {
        $set: {
          tenantId, briefId, runId, product: productName,
          topic: briefData.topic, angle: briefData.angle, platform: briefData.platform,
          format: briefData.format, audience: briefData.audience, hook: briefData.hook,
          keyMessage: briefData.keyMessage, conversionBridge: briefData.conversionBridge,
          audienceStage: briefData.audienceStage ?? 'cold',
          targetSegment: briefData.targetSegment ?? '', targetLanguage: briefData.targetLanguage ?? '',
          suggestedBudget: budget,
        },
      },
      { upsert: true },
    );

    const campaign = await this.campaignModel.create({
      tenantId,
      runId,
      briefId,
      name: `LP_TEST_${productName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24)}_${dateTag}`,
      productName: product.name,
      topic: briefData.topic,
      angle: briefData.angle,
      creativePackageId: (creativePackage as any)._id?.toString() ?? '',
      metaCampaignId: '',
      status: 'pending_approval',
      budget,
      objective,
      source: 'agent',
      reviewNotes: `Landing-page A/B test (deterministic — no Review Team). Ad set A → control ${controlUrl}; ad set B → variant ${variantUrl}. Same audience (${audienceType}) + same creatives in both; URL is the only variable.`,
      campaignConfig,
      promptsVersion: (company as any).promptsVersion ?? 1,
    });

    // Mark the test running on the product (direct write — NOT via the DTO path,
    // whose whitelist would strip landingPageTest).
    await this.companiesService.setProductLandingPageTest(tenantId, productName, {
      controlUrl,
      variantUrl,
      audienceType,
      metaAudienceId,
      status: 'running',
      campaignId: (campaign as any)._id.toString(),
      startedAt: new Date(),
    });

    await this.actionLogger.log({
      tenantId,
      runId,
      agent: AgentType.CAMPAIGN_CREATOR,
      action: 'landing_page_test_created',
      reason: `Landing-page A/B test for ${productName}: control vs ${variantUrl}`,
      outcome: `Campaign saved as pending_approval — approve to launch`,
      metadata: { briefId, campaignId: (campaign as any)._id.toString(), controlUrl, variantUrl },
    });

    this.logger.log(`Landing-page test created: tenant=${tenantId} product=${productName} campaign=${(campaign as any)._id} budget=₹${budget} audience=${audienceType}`);
    return campaign;
  }

  /**
   * Phase G Step 2: Human approved → launch on Meta Ads.
   * Called via POST /campaigns/:tenantId/:campaignId/approve
   */
  async launch(
    campaignId: string,
    company: CompanyDocument,
    accountId: string,
    options: { launchPaused?: boolean; strictPlan?: boolean } = {},
  ): Promise<CampaignDocument> {
    // ── Pre-flight: WHICH PRODUCT is this campaign selling? ──────────────────
    // Runs BEFORE the atomic claim below, deliberately. Everything here is a
    // pure read, and a failure must leave the campaign at 'pending_approval' —
    // throwing after the claim would strand it in 'launching' forever (only
    // the Meta-API block further down has a rollback handler).
    //
    // This used to be resolved 600 lines later, at ad-build time, by matching
    // campaignConfig.conversionEvent against the product list with a
    // `?? products[0]` fallback. On 2026-07-27 that silently pointed a
    // "wish letter" campaign at a different product's landing page, pixel and
    // custom conversion. Resolve it once, up front, and refuse to launch if it
    // cannot be established with certainty — see resolve-campaign-product.ts.
    const preflight = await this.campaignModel
      .findOne({ _id: campaignId, tenantId: company.tenantId })
      .lean()
      .exec();
    if (!preflight) {
      throw new Error(`Campaign ${campaignId} not found for tenant ${company.tenantId}`);
    }
    // Report "already launched" / "wrong status" ahead of any product
    // complaint — otherwise re-approving a live campaign reports a confusing
    // product error instead of the real reason. The atomic claim below is
    // still the authority; this only fixes which message wins.
    if (preflight.metaCampaignId) {
      throw new Error(`Campaign ${campaignId} already launched (metaCampaignId: ${preflight.metaCampaignId})`);
    }
    if (preflight.status !== 'pending_approval') {
      throw new Error(`Campaign ${campaignId} cannot be launched (status: ${preflight.status} — must be pending_approval)`);
    }
    // A Launch Planner draft (doc 11) only ever goes out paused, through its
    // readiness check and checklist. Never live from the generic /approve.
    if (String(preflight.runId ?? '').startsWith('launch-plan-') && !options.launchPaused) {
      throw new Error(`Campaign ${campaignId} comes from a Launch Plan and can only be created paused, from that plan`);
    }
    const preflightBrief = preflight.briefId
      ? await this.campaignsService.findCreativeBrief(company.tenantId, preflight.briefId)
      : null;
    // Throws (leaving status untouched) when the product is missing, unknown,
    // ambiguous, or has no usable landing URL.
    const productResolution = resolveCampaignProduct(
      company,
      preflight as any,
      preflightBrief as any,
    );
    const product = productResolution.product;
    // Landing-page tests carry their two URLs on the ad sets themselves
    // (landingUrlOverride), so the product's own landingUrl isn't the
    // destination and needn't be set.
    if (!(preflight as any).campaignConfig?.isLandingPageTest) {
      assertProductLaunchable(product, 'launch');
    }
    if (productResolution.source !== 'campaign') {
      this.logger.warn(
        `Campaign ${campaignId} has no productName recorded — resolved "${product.name}" via ${productResolution.source}. Backfill campaign.productName so this never depends on inference.`,
      );
    }
    if (productResolution.matchedLoosely) {
      this.logger.warn(
        `Campaign ${campaignId}: product "${productResolution.matchedLoosely.requested}" matched "${productResolution.matchedLoosely.matched}" only after normalizing case/spacing.`,
      );
    }
    this.logger.log(
      `Launch pre-flight OK: campaign=${campaignId} product="${product.name}" (via ${productResolution.source}) → ${product.landingUrl}`,
    );

    // Complete deterministic launch validation before reserving money or
    // claiming the campaign. These failures leave it pending and consume no
    // tenant budget capacity.
    SafetyChecks.checkCampaignBudget(preflight.budget, company);
    if (!company.meta?.accessToken) {
      throw new Error(`Meta Ads access token not configured for tenant ${company.tenantId}.`);
    }
    if (!product.pageId && !company.meta?.pageId) {
      throw new Error(`Meta Page ID not configured for tenant ${company.tenantId} or product "${product.name}". Set product.pageId or company.meta.pageId — required for ad creative creation.`);
    }
    const preflightConfig = (preflight as any).campaignConfig;
    if (!preflightConfig || !preflightConfig.adSets || preflightConfig.adSets.length === 0) {
      throw new Error(`No structured campaign config found for campaign ${campaignId}. Campaign Review Team output may be incomplete.`);
    }
    SafetyChecks.checkCapCoherence({
      dailyBudget: preflight.budget ?? preflightConfig.budget,
      cap: (preflight as any).spendCap,
      startTime: (preflight as any).launchedAt ?? new Date(),
      stopTime: (preflight as any).stopTime,
    });

    // Reserve on the tenant Company before the per-campaign claim. The
    // versioned CAS closes the distinct-campaign race across app instances;
    // after the claim, status=launching becomes the durable commitment.
    const budgetReservation = await this.campaignBudgetGuard.reserve(
      company.tenantId,
      campaignId,
      preflight.budget,
    );

    // ── Atomic per-campaign claim — prevents double approval of one draft ────
    let campaign: CampaignDocument | null;
    try {
      campaign = await this.campaignModel.findOneAndUpdate(
        {
          _id: campaignId,
          tenantId: company.tenantId,
          status: 'pending_approval',
          budget: preflight.budget,
          ...((preflight as any).updatedAt
            ? { updatedAt: (preflight as any).updatedAt }
            : {}),
          $or: [{ metaCampaignId: '' }, { metaCampaignId: { $exists: false } }],
        },
        { $set: { status: 'launching' } },
        { new: true },
      ).exec();
    } catch (err) {
      await this.releaseBudgetReservationSafely(budgetReservation);
      throw err;
    }
    // Release only after the durable launching write. Cleanup failure leaves
    // the reservation in place, so it fails closed instead of permitting spend.
    await this.releaseBudgetReservationSafely(budgetReservation);
    if (!campaign) {
      // Distinguish "not found" from "already launching/launched" for clearer error
      const existing = await this.campaignModel.findOne({ _id: campaignId, tenantId: company.tenantId }).select('status metaCampaignId').lean().exec();
      if (!existing) throw new Error(`Campaign ${campaignId} not found for tenant ${company.tenantId}`);
      if (existing.metaCampaignId) {
        throw new Error(`Campaign ${campaignId} already launched (metaCampaignId: ${existing.metaCampaignId})`);
      }
      throw new Error(`Campaign ${campaignId} cannot be launched (status: ${existing.status} — must be pending_approval)`);
    }

    // Before Meta campaign creation starts, a failure can safely restore the
    // draft to pending. After it starts, retain a reconcilable state because a
    // real Meta object may exist even if an API response or rollback is lost.
    let metaCampaignCreationStarted = false;
    let knownMetaCampaignId = '';
    let launchFinalized = false;
    try {

    // Creative brief — needed by the audience-expiry fallback path (line ~330)
    // so warm/hot stages can be detected before the audience validator decides
    // whether to fall back to advantage_plus or another LAL. Already loaded by
    // the pre-flight above (same briefId, the claim only changed `status`), so
    // reuse it rather than re-reading.
    const creativeBrief = preflightBrief;

    // Stamp the resolved product onto pre-productName campaigns so every later
    // consumer (audit loop, creative replacement, ad backfill) reads a recorded
    // fact instead of re-deriving one. Non-fatal: launch proceeds either way.
    if (!(campaign as any).productName) {
      try {
        await this.campaignModel.updateOne(
          { _id: campaignId, tenantId: company.tenantId },
          { $set: { productName: product.name } },
        );
        (campaign as any).productName = product.name;
      } catch (err: any) {
        this.logger.warn(`Could not backfill productName on ${campaignId}: ${err.message}`);
      }
    }

    const config = (campaign as any).campaignConfig;

    // Landing-page A/B test campaigns are built with TWO deliberately-separate
    // ad sets that differ ONLY by destination URL (landingUrlOverride). The
    // advantage_plus consolidation below would merge them into one — collapsing
    // the test and keeping only the first ad set's URL. Skip that merge for LP
    // tests so the two URL-split ad sets ship intact.
    const isLandingPageTest = !!config.isLandingPageTest;

    // Load creative package for copy variants + image
    const creativePackage = campaign.creativePackageId
      ? await this.campaignsService.findCreativePackage(campaign.creativePackageId)
      : null;

    const copyVariants = creativePackage?.copyVariants ?? [];
    const images = (creativePackage as any)?.images ?? [];
    const video = (creativePackage as any)?.video ?? null;
    // `videos[]` (additive) groups by variantIndex exactly like `images[]`
    // does — two entries can share a variantIndex (multiple SIZES of the
    // same video) or carry different variantIndex values (genuinely
    // DIFFERENT videos, each paired with its own copy variant / ad set).
    // Takes priority over the legacy singular `video` field, which the
    // Heygen/AI generation path still populates and which only ever
    // produces one video at one size for variant 0.
    const videoSourcesByVariant: Record<number, Array<{ videoUrl: string; aspectRatio?: string }>> = {};
    const rawVideos = (creativePackage as any)?.videos as any[] | undefined;
    if (rawVideos?.length) {
      for (const v of rawVideos) {
        if (!v.videoUrl) continue;
        (videoSourcesByVariant[v.variantIndex] ??= []).push({ videoUrl: v.videoUrl, aspectRatio: v.aspectRatio });
      }
    } else if (video?.videoUrl) {
      videoSourcesByVariant[video.variantIndex ?? 0] = [{ videoUrl: video.videoUrl, aspectRatio: video.aspectRatio }];
    }
    const videoUrl = Object.values(videoSourcesByVariant)[0]?.[0]?.videoUrl ?? '';

    // Resolve the Page's Instagram identity before uploads and any campaign creation on Meta.
    await this.metaAdsService.resolveInstagramIdentity(
      product?.pageId ?? company.meta.pageId ?? '', company.meta.accessToken,
    );

    // Pre-launch: validate the audience IDs we actually use, one by one.
    // Previous approach (GET /customaudiences?limit=200) silently truncated
    // when accounts had >200 audiences — valid IDs beyond the cutoff got
    // flagged as "unavailable" and stripped, sabotaging good launches. Now we
    // ask Meta directly per ID: GET /{audienceId} returns 200 if usable, 404
    // (or 100/2604) if deleted/missing, and the response's delivery_status
    // surfaces "below-min-size" / "policy-suspended" / etc. Bounded to the few
    // IDs we actually care about (typically 2-6 per launch).
    const purchasersAudId = (product?.metaAudiences ?? [])
      .find((a: any) => /Purchasers?_/i.test(a?.name ?? ''))?.id;
    const audienceIdsToCheck = new Set<string>();
    for (const adSet of (config.adSets ?? []) as any[]) {
      if (adSet.metaAudienceId) audienceIdsToCheck.add(adSet.metaAudienceId);
      for (const id of (adSet.excludeAudienceIds ?? [])) audienceIdsToCheck.add(id);
    }
    if (purchasersAudId) audienceIdsToCheck.add(purchasersAudId);
    const audienceCheck = await checkLaunchAudiences(audienceIdsToCheck, company.meta.accessToken);
    const validAudienceIds = audienceCheck.valid;
    for (const [id, reason] of audienceCheck.invalid) {
      this.logger.warn(`Audience ${id} unusable: ${reason}`);
    }
    if (audienceIdsToCheck.size > 0) {
      this.logger.log(`Pre-launch audience check (per-ID): ${validAudienceIds.size}/${audienceIdsToCheck.size} usable, ${audienceCheck.unchecked.size} unchecked (transient lookup error)`);
    }

    // For warm/hot briefs, expired-audience fallback must NOT degrade to
    // advantage_plus (that's cold prospecting). Try another live lookalike
    // from the product's metaAudiences first; if none exist, throw.
    // Uses the pre-flight-resolved product — previously this was a second,
    // independent brief-only lookup that resolved to null on every manual
    // campaign, silently skipping the product's metaOptimizationGoal and its
    // lookalike fallback pool.
    const launchProduct = product;

    // ── optimization_goal normalization ──────────────────────────────────────
    // The Campaign Review LLM occasionally outputs invalid Meta enum values
    // (e.g. "CONVERSIONS" instead of "OFFSITE_CONVERSIONS") or overrides the
    // operator's explicit per-product choice. Two-layer normalization:
    //   1. If product.metaOptimizationGoal is set, operator wins — force-use it.
    //      Rationale: operator opted into VBB after pre-launch verification gate;
    //      LLM's "wait for 50 conversions before VBB" judgment is general-case
    //      advice that doesn't override a specific operator decision.
    //   2. Else: validate against Meta's valid-goal whitelist for OUTCOME_SALES
    //      campaigns. Invalid → default to OFFSITE_CONVERSIONS with warn.
    // Normalized value is persisted back to campaignConfig so audit/UI see truth.
    const productOptGoal = launchProduct?.metaOptimizationGoal;
    let optGoalNormalized = false;
    for (const adSet of config.adSets as any[]) {
      const llmValue = adSet.optimizationGoal;
      const launchObjective = config.objective ?? campaign.objective;
      const resolved = resolveOptimizationGoalForLaunch({
        objective: launchObjective,
        requested: llmValue,
        productGoal: productOptGoal,
      });
      if (
        launchObjective === 'OUTCOME_SALES' &&
        productOptGoal &&
        VALID_OPTIMIZATION_GOALS.has(productOptGoal)
      ) {
        if (llmValue !== productOptGoal) {
          this.logger.warn(`Ad set "${adSet.name}": LLM output optimizationGoal="${llmValue}" overridden by product.metaOptimizationGoal="${productOptGoal}" (operator choice wins).`);
          optGoalNormalized = true;
        }
      } else if (!llmValue || !VALID_OPTIMIZATION_GOALS.has(llmValue)) {
        this.logger.warn(`Ad set "${adSet.name}": invalid optimizationGoal="${llmValue}" — defaulting to ${resolved} for objective ${launchObjective}.`);
        optGoalNormalized = true;
      }
      adSet.optimizationGoal = resolved;
    }
    if (optGoalNormalized) {
      // Persist normalized config so the audit / dashboard / re-launch path
      // all see the value Meta actually receives — not the LLM's broken output.
      await this.campaignModel.updateOne(
        { _id: campaignId, tenantId: company.tenantId },
        { $set: { 'campaignConfig.adSets': config.adSets } },
      );
    }
    // Purchasers exclusions are optional whoever added them (see
    // launch-audience-check.ts): drop unavailable ones instead of failing.
    const purchasers = purchaserAudienceIds(company.products);
    for (const { adSet, ids } of dropUnavailablePurchaserExclusions(config.adSets as any[], purchasers, audienceCheck.invalid)) {
      this.logger.warn(`Ad set "${adSet}": dropping unavailable purchasers exclusion ${ids.join(', ')} (${ids.map((id) => audienceCheck.invalid.get(id)).join('; ')})`);
    }
    for (const adSet of config.adSets as any[]) {
      const selectedAudienceIds = [adSet.metaAudienceId, ...(adSet.excludeAudienceIds ?? [])].filter(Boolean);
      const unavailable = selectedAudienceIds.filter(id => audienceCheck.invalid.has(id));
      if (unavailable.length) {
        throw new Error(`Ad set "${adSet.name}": audience(s) unavailable — ${unavailable.map(id => `${id} (${audienceCheck.invalid.get(id)})`).join('; ')}. Replace or explicitly remove them before launching. Targeting was not changed.`);
      }
      const unchecked = selectedAudienceIds.filter(id => audienceCheck.unchecked.has(id));
      if (unchecked.length) {
        this.logger.warn(`Ad set "${adSet.name}": could not check audience(s) ${unchecked.join(', ')} (transient lookup error) — proceeding; Meta will reject at ad set creation if they are actually unavailable.`);
      }
    }

    // Consolidate advantage_plus ad sets that are TRUE duplicates.
    //
    // This used to merge every advantage_plus ad set unconditionally, and that
    // was correct while advantage_plus carried no targeting at all — any two
    // were identical by construction, so running them separately just split
    // budget between clones bidding against each other.
    //
    // Advantage+ ad sets now carry audience suggestions (interests, geo,
    // locales, custom audience, exclusions), so two of them can be genuinely
    // different hypotheses. Merging those silently destroys the experiment —
    // exactly the A/B the Campaign Review Team prompt asks for. Group by a
    // targeting signature and only collapse within a group.
    const apSignature = (as: any) =>
      JSON.stringify({
        i: [...(as.interests ?? [])].map(String).sort(),
        c: [...(as.geoLocations ?? [])].sort(),
        r: [...(as.geoStates ?? [])].sort(),
        y: [...(as.geoCities ?? [])].sort(),
        l: [...(as.locales ?? [])].sort(),
        d: as.suggestDemographics ? [as.ageMin, as.ageMax, as.gender] : null,
        a: as.metaAudienceId ?? null,
        x: [...(as.excludeAudienceIds ?? [])].sort(),
        creativeFormat: as.creativeFormat ?? 'image',
        optimizationGoal: as.optimizationGoal,
        placementPreset: as.placementPreset ?? 'vertical',
        imagePlacementOverrides: Object.entries(as.imagePlacementOverrides ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      });

    const otherAdSets = (config.adSets as any[]).filter((as: any) => as.audienceType !== 'advantage_plus');
    const apBySignature = new Map<string, any[]>();
    for (const as of (config.adSets as any[]).filter((a: any) => a.audienceType === 'advantage_plus')) {
      const sig = apSignature(as);
      apBySignature.set(sig, [...(apBySignature.get(sig) ?? []), as]);
    }

    if (!isLandingPageTest && [...apBySignature.values()].some((g) => g.length > 1)) {
      const mergedGroups: any[] = [];
      for (const group of apBySignature.values()) {
        if (group.length === 1) {
          mergedGroups.push(group[0]);
          continue;
        }
        const allVariants = [...new Set(group.flatMap((as: any) => as.ads))].sort();
        const totalBudgetPercent = group.reduce((s: number, as: any) => s + (as.budgetPercent ?? 0), 0);
        // Format precedence: mixed > both > video > image. 'mixed' (1 video + N image)
        // is preferred when any source ad set wanted that — keeps creative diversity in
        // the consolidated bucket without duplicating the single video across N variants.
        const mergedCreativeFormat = group.some((as: any) => as.creativeFormat === 'mixed') ? 'mixed'
          : group.some((as: any) => as.creativeFormat === 'both') ? 'both'
          : group.some((as: any) => as.creativeFormat === 'video') ? 'video' : 'image';

        // Spread the first member so the group's shared targeting is preserved —
        // it is identical across the group by definition of the signature, so
        // nothing an operator chose is lost here.
        mergedGroups.push({
          ...group[0],
          name: `ADVANTAGE_PLUS_${new Date().toISOString().split('T')[0]}`,
          ads: allVariants,
          budgetPercent: totalBudgetPercent,
          creativeFormat: mergedCreativeFormat,
          audienceType: 'advantage_plus',
        });
        this.logger.log(`Consolidated ${group.length} identically-targeted advantage_plus ad sets into 1 (budget: ${totalBudgetPercent}%, variants: ${allVariants.join(',')})`);
      }
      config.adSets = [...otherAdSets, ...mergedGroups];
    }

    // If only one ad set remains, give it 100% budget
    if (config.adSets.length === 1) {
      (config.adSets as any[])[0].budgetPercent = 100;
    }

    // ── 'mixed' → split into 2 sibling ad sets ─────────────────────────────────
    // Meta's intra-ad-set auction skews to lowest-CPM creative (~always video),
    // so 1 video + N image in one bucket → video wins 90%+ of impressions and
    // the image variants get no statistical signal. Split-format-by-ad-set is
    // Meta's recommended pattern for clean per-format attribution: one ad set
    // ships the video (selected variant only), a sibling ships all OTHER copy
    // variants as image ads. Each ad set has its own learning phase + bid logic.
    // Skip splitting when total daily budget is too low to fund 2 ad sets'
    // learning phases — degrade to image-only to keep all signal in one bucket.
    const SPLIT_MIN_DAILY = 6000;        // ₹6k/day total → ~₹2k video + ₹4k image, both above the per-ad-set learning floor
    const VIDEO_BUDGET_FRACTION = 0.30;  // video ad set takes 30% of original budgetPercent (1 ad vs 3 ads)
    const splitAdSets: any[] = [];
    const selectedCopyIndexForSplit = (creativePackage as any)?.selectedCopyIndex ?? 0;
    for (const adSet of config.adSets as any[]) {
      if (adSet.creativeFormat !== 'mixed') {
        splitAdSets.push(adSet);
        continue;
      }
      const dailyForAdSet = (campaign.budget * (adSet.budgetPercent ?? 0)) / 100;
      const otherVariants = (adSet.ads ?? []).filter((idx: number) => idx !== selectedCopyIndexForSplit);
      if (!videoUrl || dailyForAdSet < SPLIT_MIN_DAILY || otherVariants.length === 0) {
        // ALWAYS downgrade to image-only at this point. Was: kept creativeFormat='mixed'
        // when videoUrl existed even though we couldn't afford to split → the in-ad-set
        // mixed logic in meta-ads.service runs → packs 1 video + N image into ONE ad
        // set → Meta intra-bucket auction skews to the video → image variants get no
        // signal. The exact problem split was meant to fix. At sub-₹6k budgets we
        // keep the campaign single-ad-set AND ship image-only to avoid the skew.
        const reason = !videoUrl ? 'no video'
                     : dailyForAdSet < SPLIT_MIN_DAILY ? `daily ₹${Math.round(dailyForAdSet)} below ₹${SPLIT_MIN_DAILY} split floor (per-sibling would be <₹3k learning floor)`
                     : 'no other variants';
        this.logger.log(
          `Ad set "${adSet.name}": mixed → image-only (${reason})`,
        );
        splitAdSets.push({ ...adSet, creativeFormat: 'image' });
        continue;
      }
      const videoPct = Math.round((adSet.budgetPercent ?? 0) * VIDEO_BUDGET_FRACTION);
      const imagePct = (adSet.budgetPercent ?? 0) - videoPct;
      splitAdSets.push({
        ...adSet,
        name: `${adSet.name}_VIDEO`,
        creativeFormat: 'video',
        ads: [selectedCopyIndexForSplit],
        budgetPercent: videoPct,
      });
      splitAdSets.push({
        ...adSet,
        name: `${adSet.name}_IMAGE`,
        creativeFormat: 'image',
        ads: otherVariants,
        budgetPercent: imagePct,
      });
      this.logger.log(
        `Ad set "${adSet.name}": split mixed → ${adSet.name}_VIDEO (${videoPct}%, [${selectedCopyIndexForSplit}]) + ${adSet.name}_IMAGE (${imagePct}%, [${otherVariants.join(',')}])`,
      );
    }
    config.adSets = splitAdSets;

    // ── Auto-exclude past purchasers from prospecting ad sets ──────────────────
    // Without this, prospecting (advantage_plus / lookalike / broad / interest)
    // budget burns retargeting people who already bought the product. Industry
    // baseline: 5-15% of prospecting spend leaks into past buyers without an
    // explicit exclusion. The Campaign Review Team prompt asks the LLM to set
    // this, but relying on the LLM is unreliable — enforce in TS so it can't be
    // forgotten. Skip for retargeting/custom ad sets which DO want to reach
    // existing audiences.
    if (purchasersAudId && validAudienceIds.has(purchasersAudId)) {
      const PROSPECTING_TYPES = new Set(['advantage_plus', 'lookalike', 'broad', 'interest']);
      let injected = 0;
      for (const adSet of config.adSets as any[]) {
        if (!PROSPECTING_TYPES.has(adSet.audienceType)) continue;
        const existing = new Set(adSet.excludeAudienceIds ?? []);
        if (!existing.has(purchasersAudId)) {
          existing.add(purchasersAudId);
          adSet.excludeAudienceIds = Array.from(existing);
          injected++;
        }
      }
      if (injected > 0) {
        this.logger.log(`Auto-excluded purchasers audience ${purchasersAudId} from ${injected} prospecting ad set(s)`);
      }
    } else {
      this.logger.warn(`No verified purchasers audience for the selected product; no automatic exclusion added`);
    }
    // Mark every purchasers exclusion — injected above, or saved on the
    // campaign by manual-campaign.service / the dashboard — so MetaAdsService
    // drops it (and only it) if Meta still rejects it at ad set creation.
    markOptionalPurchaserExclusions(config.adSets as any[], purchasers);

    // Enforce per-format variant rules:
    //   video  → MUST be only the selected variant (video was generated for that one only)
    //   image  → by default MUST include every available image variant, UNLESS the LLM
    //            has deliberately split them across multiple image ad sets in this same
    //            campaign — in which case each variant just needs to appear in at least
    //            ONE image ad set (the UNION across all image ad sets must stay complete;
    //            individual ad sets can each carry a subset).
    //   mixed  → handled upstream by the split logic; pass through here
    //
    // The union check still catches the original failure mode this guarded against
    // (May 2026 KAAL_SARPA campaign launched with a single ad set at ads=[1] only →
    // 1 ad on Meta instead of 4, wasted 75% of generated creative — with one ad set,
    // its own list IS the union, so a narrowed single ad set is still caught and
    // expanded below) while now allowing a genuine deliberate split across ad sets —
    // e.g. a retargeting ad set running the social-proof variant and a cold-prospecting
    // ad set running the price-anchor variant — as long as nothing is dropped
    // campaign-wide.
    const selectedCopyIndex = (creativePackage as any)?.selectedCopyIndex ?? 0;
    const availableImageVariants: number[] = ((creativePackage as any)?.images ?? [])
      .map((img: any) => img?.variantIndex)
      .filter((idx: any) => typeof idx === 'number' && idx >= 0)
      .sort((a: number, b: number) => a - b);
    const allImageVariants = availableImageVariants.length > 0
      ? availableImageVariants
      : (copyVariants ?? []).map((_: any, i: number) => i);

    for (const adSet of config.adSets as any[]) {
      if (adSet.creativeFormat === 'video' && videoUrl) {
        if (adSet.ads.length > 1 || !adSet.ads.includes(selectedCopyIndex)) {
          this.logger.warn(`Ad set "${adSet.name}": video format restricted to variant ${selectedCopyIndex} (was: [${adSet.ads}])`);
          adSet.ads = [selectedCopyIndex];
        }
      }
    }

    if (allImageVariants.length > 0) {
      const imageAdSets = (config.adSets as any[]).filter((as) => as.creativeFormat === 'image');
      const union = new Set<number>();
      for (const as of imageAdSets) {
        for (const v of as.ads ?? []) if (allImageVariants.includes(v)) union.add(v);
      }
      const missing = allImageVariants.filter((v) => !union.has(v));

      if (imageAdSets.length > 0 && missing.length === 0) {
        // Every variant is covered by at least one image ad set — trust the
        // LLM's split, just drop any stray/invalid indices and guard against
        // an ad set ending up with zero ads.
        for (const as of imageAdSets) {
          as.ads = (as.ads ?? []).filter((v: number) => allImageVariants.includes(v));
          if (as.ads.length === 0) as.ads = [...allImageVariants];
        }
        if (imageAdSets.length > 1) {
          this.logger.log(
            `Image variants split across ${imageAdSets.length} ad sets: ${imageAdSets.map((as) => `${as.name}=[${as.ads}]`).join(', ')}`,
          );
        }
      } else if (imageAdSets.length > 0) {
        // Not a valid split — some variant(s) are missing campaign-wide.
        // Fall back to the safe behavior: every image ad set gets every variant.
        for (const as of imageAdSets) {
          if ((as.ads ?? []).length !== allImageVariants.length) {
            this.logger.warn(
              `Ad set "${as.name}": image ads=[${as.ads}] would leave variant(s) [${missing.join(',')}] uncovered campaign-wide — expanding to all available image variants [${allImageVariants.join(',')}]`,
            );
          }
          as.ads = [...allImageVariants];
        }
      }
    }

    // ── Field-name normalization (LLM-vs-schema drift) ────────────────────────
    // The Campaign Review Team has historically emitted `excludedAudiences`
    // instead of the schema's `excludeAudienceIds`, causing silent drop of
    // past-purchaser exclusions at launch. Normalize both → schema name.
    for (const adSet of config.adSets as any[]) {
      if (adSet.excludedAudiences && !adSet.excludeAudienceIds) {
        adSet.excludeAudienceIds = adSet.excludedAudiences;
      }
    }

    // ── Bid-cap injection for cold prospecting ────────────────────────────────
    // Broad cold audiences (advantage_plus, lookalike, interest) on
    // LOWEST_COST_WITHOUT_CAP get delivered to the cheapest placements →
    // ₹6 CPC junk traffic with sub-0.1% CVR (May 2026 agent campaign).
    // Anchor to the product's historical CPA so Meta uses bid_strategy=COST_CAP
    // and stops chasing junk clicks. Custom/retarget audiences keep
    // LOWEST_COST_WITHOUT_CAP (the audience itself is the quality gate).
    //
    // Only valid for conversion-optimized ad sets: histCPA is the historical
    // cost per PURCHASE. Applying it as a COST_CAP bid to a LANDING_PAGE_VIEWS
    // (or LINK_CLICKS/REACH/IMPRESSIONS) ad set caps a ~₹1-50 event at a
    // ~₹1000+ bid — Meta essentially never spends, near-total underdelivery.
    // Hit in production 2026-07-16 on a manual Traffic-objective campaign.
    // Non-conversion goals stay LOWEST_COST_WITHOUT_CAP, which is the
    // correct default for them anyway — they were never the junk-traffic
    // failure mode this cap was built to prevent.
    // Uses the product resolved in the pre-flight — NOT a second lookup.
    // This was `find(p => p.name === brief.product) ?? find(p => p.active)`,
    // which on a manual campaign (no brief) took the tenant's FIRST ACTIVE
    // product's avgCPA. Hit in production 2026-07-27: a "wish letter" ad set
    // (breakeven ₹1,100) shipped with COST_CAP ₹1,400 — Nadi Report's CPA —
    // authorising Meta to pay ₹300 more per sale than the product earns.
    const histCPA = product?.performance?.avgCPA;
    // A cost cap above breakeven is a guaranteed-loss configuration: it tells
    // Meta the maximum acceptable price for a conversion is more than the
    // conversion is worth. Warn rather than clamp — a product whose historical
    // CPA genuinely exceeds breakeven is a real (bad) signal the operator
    // needs to see, not something to paper over by silently bidding lower.
    const breakevenCPA = getEffectiveConversionValue(product as any) * (product?.contributionMargin ?? 1);
    if (typeof histCPA === 'number' && histCPA > 0 && breakevenCPA > 0 && histCPA > breakevenCPA) {
      this.logger.warn(
        `Product "${product?.name}" has avgCPA ₹${histCPA} but breakeven CPA is only ₹${Math.round(breakevenCPA)} — the COST_CAP below authorises Meta to buy conversions at a loss of ₹${Math.round(histCPA - breakevenCPA)} each. Lower the bid or fix the product's price/margin before scaling.`,
      );
    }
    // strictPlan: the admin approved lowest-cost bidding with no past results behind it.
    if (!options.strictPlan && typeof histCPA === 'number' && histCPA > 0) {
      const COLD_PROSPECTING_TYPES = new Set(['advantage_plus', 'lookalike', 'broad', 'interest']);
      const CONVERSION_GOALS = new Set(['OFFSITE_CONVERSIONS', 'VALUE']);
      let bidCapped = 0;
      for (const adSet of config.adSets as any[]) {
        if (!COLD_PROSPECTING_TYPES.has(adSet.audienceType)) continue;
        if (!CONVERSION_GOALS.has(adSet.optimizationGoal)) continue;
        if (typeof adSet.bidAmountInr === 'number' && adSet.bidAmountInr > 0) continue;
        adSet.bidAmountInr = Math.round(histCPA);
        bidCapped++;
      }
      if (bidCapped > 0) {
        this.logger.log(`Applied COST_CAP bid_amount=₹${Math.round(histCPA)} (= product avgCPA) to ${bidCapped} cold prospecting ad set(s)`);
      }
    }

    // ── Deterministic targeting resolver ──────────────────────────────────────
    // Fills age/gender/interests/geoStates on ad sets that the Campaign Review
    // Team didn't populate. Reads brief.targetSegment + product.audienceSegments
    // and India-default top states. This is the fix for "agent ships
    // country=IN, no age, no gender, no interests, no states" → high CPA waste.
    // Doesn't override ad sets that already have explicit targeting.
    //
    // Null-brief guard: if creativeBrief is null (manual campaigns, missing
    // briefId, or upstream brief deletion), skip the resolver entirely. Was:
    // ran with undefined targetSegment + undefined product → still patched
    // geoStates from India defaults but no segment match → silent partial
    // mis-targeting. Now: explicit warning + skip → operator must manually
    // set targeting OR the LLM-emitted ad-set fields stand as-is.
    if (!creativeBrief) {
      this.logger.warn(
        `Targeting resolver SKIPPED for campaign ${campaignId}: no creativeBrief found (briefId=${campaign.briefId || 'empty'}). Ad sets ship with whatever targeting the Campaign Review Team produced. No automatic age/gender/interests/states injection.`,
      );
    } else {
      const briefForTargeting = creativeBrief as any;
      let productForTargeting = (company.products ?? []).find(
        (p) => p.name === briefForTargeting?.product,
      );
      // Product-name guard: a brief naming a product that doesn't exist used
      // to silently degrade to all-defaults targeting (whole-country geo,
      // 18-65, all genders, no interests) — exactly the "random targeting"
      // failure mode. Retry case-insensitively (idea-pool normalizes casing,
      // but manual /produce paths and product renames don't), then fail loud.
      if (!productForTargeting && briefForTargeting?.product) {
        productForTargeting = (company.products ?? []).find(
          (p) => p.name?.toLowerCase() === String(briefForTargeting.product).toLowerCase(),
        );
        if (productForTargeting) {
          this.logger.warn(`Targeting product casing mismatch: brief says "${briefForTargeting.product}", resolved to "${productForTargeting.name}"`);
        } else {
          throw new Error(
            `Brief product "${briefForTargeting.product}" not found in company.products ` +
            `(have: ${(company.products ?? []).map(p => p.name).join(', ')}). ` +
            `Refusing to launch with default broad targeting — fix the brief's product name or add the product first.`,
          );
        }
      }
      const targetingResult = applyAudienceTargeting({
        adSets: config.adSets as any[],
        productSegments: productForTargeting?.audienceSegments as any,
        briefTargetSegment: briefForTargeting?.targetSegment,
        briefAudienceStage: briefForTargeting?.audienceStage,
        geography: company.geography,
        productLanguages: productForTargeting?.languages,
      });
      this.logger.log(
        `Targeting resolver: segment=${targetingResult.segmentUsed ?? 'none'}, patches=${targetingResult.patches}, matched=${targetingResult.segmentMatched}, locales=[${targetingResult.localesApplied.join(',')}]`,
      );

      // Live-resolve languages without a verified Meta locale ID. Only Marathi
      // was ever manually verified — Hindi/Tamil/etc. silently shipped with NO
      // locale targeting. Now /search?type=adlocale resolves them at launch
      // time and the resolver-eligible ad sets get the verified IDs.
      if (targetingResult.unresolvedLanguages.length > 0) {
        const liveIds: number[] = [];
        for (const lang of targetingResult.unresolvedLanguages) {
          const id = await this.metaAdsService.lookupLocaleId(lang, company.meta.accessToken);
          if (id !== null) liveIds.push(id);
        }
        if (liveIds.length > 0) {
          for (const idx of targetingResult.localeTargetIndices) {
            const adSet = (config.adSets as any[])[idx];
            adSet.locales = [...new Set([...(adSet.locales ?? []), ...liveIds])];
          }
          this.logger.log(`Live locale resolution: [${targetingResult.unresolvedLanguages.join(', ')}] → [${liveIds.join(', ')}] applied to ${targetingResult.localeTargetIndices.length} ad set(s)`);
        }
      }
    }

    // ── Targeting sanity layer ────────────────────────────────────────────────
    // Validates the COMBINED result (LLM output + resolver patches) before any
    // Meta write. Age clamping and geo-language coherence are deterministic;
    // interest IDs are checked against Meta's live catalog.
    const ageCorrections = clampAgeRanges(config.adSets as any[]);
    for (const c of ageCorrections) this.logger.warn(`Age range corrected: ${c}`);

    const geoCorrections = enforceGeoLanguageCoherence(
      config.adSets as any[],
      (creativeBrief as any)?.targetLanguage,
    );
    for (const c of geoCorrections) this.logger.warn(`Geo-language coherence: ${c}`);

    const overlapWarnings = checkAdSetOverlap(config.adSets as any[]);
    for (const w of overlapWarnings) this.logger.warn(`Ad set overlap: ${w}`);

    // Interest IDs: validate the union across ad sets in ONE Meta call, then
    // strip invalid ones per ad set. Partial success beats mid-launch failure —
    // an ad set keeps its valid interests instead of dying on one bad ID.
    const allInterestIds = [...new Set((config.adSets as any[]).flatMap(as => as.interests ?? []).map(String))];
    if (allInterestIds.length > 0) {
      const { invalid } = await this.metaAdsService.validateInterestIds(allInterestIds, company.meta.accessToken);
      if (invalid.length > 0) {
        const invalidSet = new Set(invalid);
        for (const adSet of config.adSets as any[]) {
          if (!Array.isArray(adSet.interests) || adSet.interests.length === 0) continue;
          const before = adSet.interests.length;
          // Log the IDs removed from THIS ad set, not the campaign-wide invalid
          // list — printing the latter alongside a per-ad-set count produced
          // lines like "dropped 2 invalid Meta interest ID(s) [4 ids]", which
          // reads as though all four came out of this one ad set.
          const removed = adSet.interests.filter((id: any) => invalidSet.has(String(id)));
          adSet.interests = adSet.interests.filter((id: any) => !invalidSet.has(String(id)));
          if (adSet.interests.length < before) {
            this.logger.warn(
              `Ad set "${adSet.name}": dropped ${removed.length} invalid Meta interest ID(s) [${removed.join(', ')}] — remaining ${adSet.interests.length}. Interest-type ad sets with ZERO remaining interests become broad targeting.`,
            );
          }
          if (options.strictPlan && !adSet.interests.length) {
            throw new Error(`Ad set "${adSet.name}": every interest in the approved plan is no longer valid on Meta. Make a new plan.`);
          }
        }
      }
    }

    // Validate ad sets before touching Meta API
    for (const [i, adSet] of (config.adSets as any[]).entries()) {
      if (!adSet.ads || adSet.ads.length === 0) {
        throw new Error(`Ad set ${i} (${adSet.name}) has no ads configured`);
      }
      for (const variantIdx of adSet.ads) {
        if (!copyVariants[variantIdx]) {
          throw new Error(`Ad set ${i} references copy variant ${variantIdx} which does not exist (only ${copyVariants.length} variants available)`);
        }
      }
      if ((adSet.creativeFormat === 'video' || adSet.creativeFormat === 'both') && !videoUrl) {
        const hasAnyImage = images.some((img: any) => img.imageUrl);
        this.logger.warn(`Ad set ${i} (${adSet.name}) requires video but videoUrl is empty — falling back to image`);
        adSet.creativeFormat = hasAnyImage ? 'image' : undefined;
      }
      // 'mixed' degrades gracefully: no video → all variants ship as image (still 4-way A/B)
      if (adSet.creativeFormat === 'mixed' && !videoUrl) {
        this.logger.warn(`Ad set ${i} (${adSet.name}) is 'mixed' but videoUrl is empty — degrading to 'image' (all variants ship as image ads)`);
        adSet.creativeFormat = 'image';
      }
      if ((adSet.creativeFormat === 'image' || adSet.creativeFormat === 'mixed' || !adSet.creativeFormat)) {
        const variantImages = adSet.ads.map((idx: number) => images.find((img: any) => img.variantIndex === idx));
        const missingImages = variantImages.filter((img: any) => !img?.imageUrl);
        if (missingImages.length === adSet.ads.length) {
          throw new Error(`Ad set ${i} (${adSet.name}) requires images but none are available for variants ${adSet.ads.join(', ')}`);
        }
      }
    }

    // Landing URL comes from the product resolved (and validated) in the
    // pre-flight at the top of launch(). No re-derivation here: the old
    // `find(p => p.conversionEvent === config.conversionEvent) ?? products[0]`
    // is what shipped a campaign pointing at the wrong product's funnel.
    const landingUrl = product.landingUrl ?? '';

    // Shared with the approval preview so the operator approves the same name
    // Meta receives — see meta-campaign-name.util.ts for the naming rules.
    const campaignName = buildMetaCampaignName(campaign as any);

    // Upload every image to Meta — usually one per variant, but a variant can
    // carry several (a human creative team's pre-made sizes, or a library
    // package edited to add one): meta-ads.service.ts switches to placement
    // asset customization (asset_feed_spec) whenever a variant resolves to
    // more than one distinct hash, and falls back to the plain single-image
    // path otherwise — so this loop doesn't need to know which case it's in.
    // Guarantee the size Meta will actually serve exists as a real asset first.
    // Without this, launch ships whatever single size the package happens to
    // hold and Meta centre-crops it to fit each placement — which on a
    // headline-top/CTA-bottom creative removes the hook AND the call to
    // action, so the ad serves stripped of both and reads as weak creative.
    // Canvas-extend is local CPU with no model call, so this costs a few
    // hundred ms and zero model API spend. Missing required sizes and failed
    // uploads stop launch before any Meta campaign objects are created.
    const selectedVariants = new Set<number>(config.adSets
      .filter((adSet: any) => adSet.creativeFormat !== 'carousel')
      .flatMap((adSet: any) => adSet.ads ?? []));
    const selectedImages = images.filter((image: any) => selectedVariants.has(image.variantIndex));
    for (const adSet of config.adSets) validateImagePlacementOverrides(adSet.imagePlacementOverrides);
    const automaticRatios: readonly ExtendRatio[] = config.adSets.some(
      (adSet: any) => adSet.placementPreset === 'everywhere' &&
        ['image', 'both', 'mixed'].includes(adSet.creativeFormat ?? 'image'),
    ) ? ['4:5', '9:16', '1:1'] : CampaignCreatorService.LAUNCH_RATIOS; // no 16:9 — Ads Manager grouping has no 16:9 group
    const launchRatios: readonly ExtendRatio[] = [...new Set<ExtendRatio>([
      ...automaticRatios,
      ...config.adSets.flatMap((adSet: any) => Object.values(adSet.imagePlacementOverrides ?? {})) as ExtendRatio[],
    ])];
    let launchImages = selectedImages;
    // Which asset satisfies which ratio, per variant, decided by measurement.
    // Empty when resizing was skipped or failed — every read below tolerates that.
    let sizesByVariant: RatioMap = {};
    if (creativePackage && selectedImages.some((img: any) => img.imageUrl)) {
      try {
        const ensured = await this.imageResizer.ensureSizes(
          selectedImages,
          launchRatios,
          company.tenantId,
          (creativePackage as any).runId ?? 'launch',
          // Launch ignores `rejected` on purpose (see the schema comment on
          // ImageCreative.rejected), so the sizes guaranteed here must cover
          // the same set. Without this a rejected image would still ship to
          // Meta while being the one asset skipped for resizing — landing it
          // in exactly the centre-crop this whole path exists to prevent.
          { includeRejected: true },
        );
        launchImages = ensured.images;
        sizesByVariant = ensured.byRatio;
        if (ensured.added > 0) {
          // Persist so re-launching this package doesn't rebuild them.
          await this.creativePackageModel.updateOne(
            { _id: (creativePackage as any)._id, tenantId: company.tenantId },
            { $set: { images: [
              ...images.filter((image: any) => !selectedVariants.has(image.variantIndex)),
              ...ensured.images,
            ] } },
          );
          this.logger.log(`Added ${ensured.added} placement size(s) before launch`);
        }
      } catch (err: any) {
        throw new Error(`Placement size preparation failed: ${err.message}`);
      }
    }

    // Order and label the per-variant upload list BEFORE touching Meta.
    //
    // Both matter downstream and neither used to be decided anywhere:
    // MetaAdsService.pickPrimaryImageSize selects with `images.find(i =>
    // i.aspectRatio === '4:5')`, and buildImageAssetFeedSpec uses ratio tags
    // to choose the image assigned to each placement. So position and tag together decide what actually
    // serves — while `aspectRatio` on an images[] entry is only what was
    // REQUESTED at generation time, and two entries on one variant can carry
    // the same tag (a 1200x628 original tagged '16:9' plus a derived true
    // 16:9). Left alone, Meta's asset was chosen by append order.
    //
    // So: the assets ensureSizes measured and guaranteed go first, in
    // LAUNCH_RATIOS order, each labelled with the ratio it MEASURES rather
    // than the one it claims. Everything else follows, relabelled from its
    // own measurement where we have one. Same set uploaded as before — only
    // the order and the labels are now decided rather than incidental.
    const orderedForUpload: Record<number, Array<{ imageUrl: string; aspectRatio?: string }>> = {};
    for (const img of launchImages) {
      if (!img.imageUrl) continue;
      const list = (orderedForUpload[img.variantIndex] ??= []);
      if (list.some((e) => e.imageUrl === img.imageUrl)) continue; // same asset twice — upload once
      list.push({ imageUrl: img.imageUrl, aspectRatio: classifyRatio(img.width, img.height) ?? img.aspectRatio });
    }
    for (const [variantKey, list] of Object.entries(orderedForUpload)) {
      const guaranteed = sizesByVariant[Number(variantKey)] ?? {};
      const preferred: Array<{ imageUrl: string; aspectRatio?: string }> = [];
      for (const ratio of launchRatios) {
        const url = guaranteed[ratio];
        if (!url || preferred.some((e) => e.imageUrl === url)) continue;
        preferred.push({ imageUrl: url, aspectRatio: ratio });
      }
      orderedForUpload[Number(variantKey)] = [
        ...preferred,
        ...list.filter((e) => !preferred.some((p) => p.imageUrl === e.imageUrl)),
      ];
    }

    const imageHashes: Record<number, { hash: string; aspectRatio?: string }[]> = {};
    for (const [variantKey, list] of Object.entries(orderedForUpload)) {
      const variant = Number(variantKey);
      for (const img of list) {
        try {
          const hash = await this.metaAdsService.uploadImage(img.imageUrl, accountId, company.meta.accessToken);
          (imageHashes[variant] ??= []).push({ hash, aspectRatio: img.aspectRatio });
          this.logger.log(`Image uploaded for variant ${variant} (${img.aspectRatio ?? 'default'}): hash=${hash}`);
        } catch (err: any) {
          throw new Error(`Image upload failed for variant ${variant + 1} (${img.aspectRatio ?? 'unknown size'}): ${err.message}`);
        }
      }
    }
    this.logger.log(`imageHashes: ${JSON.stringify(Object.fromEntries(Object.entries(imageHashes).map(([k, v]) => [k, v.map(a => `${a.aspectRatio ?? 'default'}:${a.hash.slice(0, 8)}...`)])))}`);

    // Carousel path — if any ad set is creativeFormat=carousel, upload each
    // card image and build the carouselCards payload Meta needs at ad-creation
    // time. Cards live on the creativePackage.carouselCards array (populated
    // by the Creative Team when brief.format === 'carousel').
    const carouselCardsFromPackage = ((creativePackage as any)?.carouselCards ?? []) as Array<any>;
    const needsCarousel = (config.adSets as any[]).some((as: any) => as.creativeFormat === 'carousel');
    let resolvedCarouselCards: any[] = [];
    if (needsCarousel) {
      if (carouselCardsFromPackage.length < 2) {
        throw new Error('Carousel launch requires at least two cards; supply the missing cards before launching.');
      } else {
        resolvedCarouselCards = [];
        for (const card of carouselCardsFromPackage) {
          if (!card.imageUrl) throw new Error(`Carousel card ${card.slotIndex} has no image URL.`);
          try {
            const hash = await this.metaAdsService.uploadImage(card.imageUrl, accountId, company.meta.accessToken);
            resolvedCarouselCards.push({
              imageHash: hash,
              headline: card.headline,
              description: card.description,
              cardLink: card.cardLink,
            });
            this.logger.log(`Carousel card ${card.slotIndex} image uploaded: hash=${hash}`);
          } catch (err: any) {
            throw new Error(`Carousel card ${card.slotIndex} image upload failed: ${err.message}`);
          }
        }
      }
    }

    // Upload the selected videos, retaining their variant grouping.
    // An upload failure must not silently remove an ad or change its format.
    const needsVideo = (config.adSets ?? []).some(
      (as: any) => as.creativeFormat === 'video' || as.creativeFormat === 'both' || as.creativeFormat === 'mixed',
    );
    const videoAssets: Record<number, Array<{ videoId: string; thumbnailHash?: string; aspectRatio?: string }>> = {};
    if (needsVideo) {
      for (const [variantIndexStr, sources] of Object.entries(videoSourcesByVariant)) {
        const variantIndex = Number(variantIndexStr);
        const selectedForVideo = config.adSets.some((adSet: any) =>
          ['video', 'both', 'mixed'].includes(adSet.creativeFormat) && adSet.ads.includes(variantIndex));
        if (!selectedForVideo) continue;
        for (const src of sources) {
          // Placement mapping keys off the real frame shape, not the tag —
          // uploads may be untagged or tagged with what was requested rather
          // than what was delivered. Probe failure falls back to the tag.
          const measured = await probeVideoRatio(src.videoUrl).catch((err: any) => {
            this.logger.warn(`Could not measure video for variant ${variantIndex} (${src.videoUrl}): ${err.message} — using tag ${src.aspectRatio ?? 'none'}`);
            return undefined;
          });
          if (measured && measured !== src.aspectRatio) {
            this.logger.warn(`Video for variant ${variantIndex} is tagged ${src.aspectRatio ?? 'none'} but measures ${measured} — mapping it as ${measured}`);
          }
          const aspectRatio = measured ?? src.aspectRatio;
          try {
            const videoId = await this.metaAdsService.uploadVideo(
              src.videoUrl, accountId, company.meta.accessToken,
            );
            this.logger.log(`Video uploaded for variant ${variantIndex} (${aspectRatio ?? 'size unknown'}): videoId=${videoId}`);
            // Get thumbnail from video — required for video ad creatives
            const thumbnailHash = await this.metaAdsService.getVideoThumbnailHash(
              videoId, accountId, company.meta.accessToken,
            );
            this.logger.log(`Video thumbnail hash for variant ${variantIndex} (${aspectRatio ?? 'size unknown'}): ${thumbnailHash ?? 'NONE — will use imageHash'}`);
            (videoAssets[variantIndex] ??= []).push({ videoId, thumbnailHash, aspectRatio });
          } catch (err: any) {
            throw new Error(`Video upload failed for variant ${variantIndex + 1} (${aspectRatio ?? 'unknown size'}): ${err.message}`);
          }
        }
      }
    }

    this.logger.log(`Validating launch assets: campaign=${campaignId} adSets=${JSON.stringify(config.adSets.map((adSet: any) => ({ name: adSet.name, creativeFormat: adSet.creativeFormat ?? 'image', ads: adSet.ads, placementPreset: adSet.placementPreset ?? 'vertical' })))}`);
    validateLaunchAssets({
      adSets: config.adSets,
      copyVariants,
      imageHashes,
      videoAssets,
      carouselCards: resolvedCarouselCards,
    });

    this.logger.log(`Launch asset validation passed: campaign=${campaignId}; checking conversion configuration`);

    // Pre-launch: validate product.customConversionId against the ACCOUNT
    // actually being launched to — it's saved once on the product (tenant-
    // global), but custom conversions are account-scoped in Meta, same
    // failure shape as product.metaAudiences (see the purchaser-exclusion
    // account-scoping note above). Shared with the add-ad-set path via
    // MetaAdsService.validateCustomConversionId — see that method's comment
    // for the 2026-07-16 (silent non-delivery) and 2026-08-07 (add-ad-set
    // skipped this check entirely) incidents that shaped it.
    const validatedCustomConversionId =
      await this.metaAdsService.validateCustomConversionId(
        accountId,
        company.meta.accessToken,
        product?.customConversionId,
      );
    if (options.strictPlan && product?.customConversionId && !validatedCustomConversionId) {
      throw new Error(`Could not confirm conversion ${product.customConversionId} on ${accountId}, so the campaign would not optimise on the approved event. Nothing was created.`);
    }

    // Launch: campaign → ad sets → ads via Meta Graph API. From this point
    // onward, a timeout can hide a real Meta object, so never restore pending.
    let launchResult;
    try {
      metaCampaignCreationStarted = true;
      launchResult = await this.metaAdsService.launchCampaign({
        accountId: accountId,
        accessToken: company.meta.accessToken,
        pageId: product?.pageId ?? company.meta.pageId,
        pixelId: product?.pixelId ?? company.meta.pixelId,
        // Gated on objective, not just product.metaAppId being set — a
        // product can be configured for app tracking AND still run under a
        // website-style objective (Traffic/Sales) intentionally, e.g. to get
        // real fbclid-based user-level attribution via a landing page instead
        // of Meta's native App Promotion ad format, which requires the ad's
        // link to exactly match object_store_url (subcode 1885031, hit in
        // production 2026-08-11) and gives no user-level data back to us.
        // Without this gate, any app-tracked product would always take the
        // application_id branch regardless of the objective actually chosen.
        applicationId:
          (config.objective ?? 'OUTCOME_SALES') === 'OUTCOME_APP_PROMOTION'
            ? product?.metaAppId
            : undefined,
        objectStoreUrl:
          (config.objective ?? 'OUTCOME_SALES') === 'OUTCOME_APP_PROMOTION'
            ? product?.metaAppStoreUrl
            : undefined,
        objectStoreUrlIos:
          (config.objective ?? 'OUTCOME_SALES') === 'OUTCOME_APP_PROMOTION'
            ? product?.metaAppStoreUrlIos
            : undefined,
        objectStoreUrlAndroid:
          (config.objective ?? 'OUTCOME_SALES') === 'OUTCOME_APP_PROMOTION'
            ? product?.metaAppStoreUrlAndroid
            : undefined,
        campaignName,
        budget: campaign.budget,
        objective: config.objective ?? 'OUTCOME_SALES',
        conversionEvent: config.conversionEvent ?? 'Purchase',
        customEventName: product?.customEventName,
        customConversionId: validatedCustomConversionId,
        adSets: config.adSets,
        copyVariants: copyVariants.length > 0 ? copyVariants : [
          { primaryText: 'Check out our latest offer', headline: 'Learn More', cta: 'Learn More' },
        ],
        imageHashes,
        videoAssets,
        selectedCopyIndex,
        landingUrl,
        declaredSpecialAdCategories: company.meta?.specialAdCategories ?? [],
        carouselCards: resolvedCarouselCards.length >= 2 ? resolvedCarouselCards : undefined,
      });
      knownMetaCampaignId = launchResult.campaignId;
    } catch (err: any) {
      if (err instanceof MetaLaunchRollbackError && err.campaignDeleted) {
        metaCampaignCreationStarted = false;
        this.logger.warn(`Meta campaign deletion confirmed for ${campaignId}; returning to pending approval.`);
        throw err;
      }
      this.logger.error(`Meta launch failed for campaign ${campaignId}; status remains launching because a Meta campaign may exist and must be reconciled before retry: ${err.message}`);
      throw err;
    }

    // Persist the returned Meta identity while the real campaign is still
    // PAUSED. If activation fails, the object remains linked and reconcilable.
    const totalAdsCreated = launchResult.adSets.reduce((s, a) => s + a.ads.length, 0);
    const expectedAds = expectedLaunchAdCount(config.adSets, { imageHashes, videoAssets });
    const launchedAt = new Date();
    const buildPersistedAdSets = (status: 'active' | 'paused') => launchResult.adSets.map(as => ({
      metaAdSetId: as.adSetId,
      name: as.name,
      budgetPercent: config.adSets.find((c: any) => c.name === as.name)?.budgetPercent ?? 0,
      audienceType: config.adSets.find((c: any) => c.name === as.name)?.audienceType ?? '',
      landingUrl: config.adSets.find((c: any) => c.name === as.name)?.landingUrlOverride ?? '',
      status,
      ads: as.ads.map(ad => ({
        metaAdId: ad.adId,
        copyVariantIndex: ad.copyVariantIndex,
        hookStyle: copyVariants[ad.copyVariantIndex]?.hookStyle ?? '',
        format: ad.format,
        status,
      })),
    }));

    const identityWrite = await this.campaignModel.updateOne(
      { _id: campaignId, tenantId: company.tenantId, status: 'launching' },
      {
        $set: {
          metaCampaignId: launchResult.campaignId,
          metaAccountId: accountId,
          launchedAt,
          approvedAt: launchedAt,
          adSets: buildPersistedAdSets('paused'),
        },
      },
    );
    if (identityWrite.matchedCount !== 1) {
      throw new Error(`Could not persist Meta campaign ${launchResult.campaignId} on claimed campaign ${campaignId}`);
    }

    const launchAccessToken = company.meta.accessToken;
    const finalStatus = await completeCampaignLaunch(
      launchResult,
      config.adSets,
      options.launchPaused === true,
      () => this.metaAdsService.activateCampaign(
        launchResult.campaignId, launchAccessToken, launchResult,
      ),
      { imageHashes, videoAssets },
    );
    this.logger.log(`Campaign ${finalStatus}: ${totalAdsCreated}/${expectedAds} ads created`);

    const finalWrite = await this.campaignModel.updateOne(
      {
        _id: campaignId,
        tenantId: company.tenantId,
        status: 'launching',
        metaCampaignId: launchResult.campaignId,
      },
      {
        $set: {
          status: finalStatus,
          adSets: buildPersistedAdSets(finalStatus),
          ...(options.launchPaused === true ? {
            pauseReason: 'Manual placement preview — awaiting human review and activation',
            pausedAt: new Date(),
          } : {}),
        },
      },
    );
    if (finalWrite.matchedCount !== 1) {
      throw new Error(`Could not finalize Meta campaign ${launchResult.campaignId} on claimed campaign ${campaignId}`);
    }
    launchFinalized = true;

    await this.actionLogger.log({
      tenantId: company.tenantId,
      runId: campaign.runId,
      agent: AgentType.CAMPAIGN_CREATOR,
      action: 'campaign_launched',
      reason: `Human approved → created ${finalStatus} on Meta with budget ₹${campaign.budget}`,
      outcome: `Meta campaign ID: ${launchResult.campaignId} | adSets: ${launchResult.adSets.length} | ads: ${launchResult.adSets.reduce((s, a) => s + a.ads.length, 0)}`,
      metadata: { campaignId, briefId: campaign.briefId },
    });

    this.logger.log(
      `Campaign LAUNCHED: tenantId=${company.tenantId} metaCampaignId=${launchResult.campaignId} budget=₹${campaign.budget} adSets=${launchResult.adSets.length}`,
    );

    return (await this.campaignModel.findOne({ _id: campaignId, tenantId: company.tenantId }).lean().exec()) as any;
    } catch (err: any) {
      this.logger.error(`Campaign launch failed: campaign=${campaignId} phase=${metaCampaignCreationStarted ? 'meta_creation_or_activation' : 'pre_meta'}: ${err.message}`);
      if (!metaCampaignCreationStarted) {
        try {
          await this.campaignModel.updateOne(
            {
              _id: campaignId,
              tenantId: company.tenantId,
              status: 'launching',
              $or: [{ metaCampaignId: '' }, { metaCampaignId: { $exists: false } }],
            },
            { $set: { status: 'pending_approval' } },
          );
        } catch (rollbackErr: any) {
          this.logger.error(`Pre-Meta launch rollback failed for campaign ${campaignId}; leaving it launching: ${rollbackErr.message}`);
        }
      } else if (knownMetaCampaignId && !launchFinalized) {
        try {
          await this.metaAdsService.pauseCampaign(knownMetaCampaignId, company.meta.accessToken);
          await this.campaignModel.updateOne(
            { _id: campaignId, tenantId: company.tenantId, status: 'launching' },
            {
              $set: {
                status: 'paused',
                metaCampaignId: knownMetaCampaignId,
                metaAccountId: accountId,
                pauseReason: `Launch reconciliation after failure: ${err.message}`,
                pausedAt: new Date(),
              },
            },
          );
          this.logger.error(`Launch failed after Meta campaign ${knownMetaCampaignId} was created; paused and retained for reconciliation: ${err.message}`);
        } catch (pauseErr: any) {
          this.logger.error(`CRITICAL: launch failed after Meta campaign ${knownMetaCampaignId} was created and automatic pause failed; campaign remains launching and counts against the cap: ${pauseErr.message}`);
        }
      }
      throw err;
    }
  }

  private async releaseBudgetReservationSafely(
    reservation: CampaignBudgetReservation,
  ): Promise<void> {
    try {
      await this.campaignBudgetGuard.release(reservation);
    } catch (err: any) {
      // A leaked reservation is deliberately fail-closed: capacity is blocked,
      // but no additional campaign is allowed to spend above the tenant cap.
      this.logger.error(`CRITICAL: weekly budget reservation cleanup failed; capacity remains blocked safely. tenant=${reservation.tenantId} campaign=${reservation.campaignId} token=${reservation.token}: ${err.message}`);
    }
  }

  /**
   * Auto-create pixel-based audiences if they don't exist on Meta.
   * Creates: purchasers (180d), website visitors (30d), lookalike 1%.
   * Stores IDs in product.metaAudiences.
   */
  private async ensurePixelAudiences(company: CompanyDocument): Promise<void> {
    const accessToken = company.meta?.accessToken;
    const pixelId = company.meta?.pixelId;
    if (!accessToken || !pixelId) return;

    const product = (company.products ?? []).find((p: any) => p.active);
    if (!product) return;

    const normalizeId = (id: string) => id.startsWith('act_') ? id : `act_${id}`;
    const accountId = normalizeId(
      (company.meta!.accountIds?.length ?? 0) > 0
        ? company.meta!.accountIds![0]
        : company.meta!.accountId!,
    );

    // Fetch existing audiences from Meta
    let existingAudiences: { id: string; name: string; subtype: string }[] = [];
    try {
      const res = await axios.get(`https://graph.facebook.com/v21.0/${accountId}/customaudiences`, {
        params: { fields: 'id,name,subtype', limit: '200', access_token: accessToken },
        timeout: 15000,
      });
      existingAudiences = res.data?.data ?? [];
    } catch {
      return; // Can't check — skip
    }

    const existsByName = (name: string) => existingAudiences.some(a => a.name === name);
    const conversionEvent = product.conversionEvent ?? 'Purchase';
    const brandPrefix = company.name?.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 20) ?? 'brand';
    const newAudiences: { id: string; name: string; type: 'custom' | 'lookalike'; lookalikePercent?: number }[] = [];

    // 1. Purchasers (180 days)
    const purchasersName = `${brandPrefix}_Purchasers_180d`;
    let purchasersId = existingAudiences.find(a => a.name === purchasersName)?.id;
    if (!purchasersId && !existsByName(purchasersName)) {
      try {
        purchasersId = await this.metaAdsService.createPixelAudience(
          accountId, accessToken, purchasersName, pixelId,
          { event: conversionEvent, retentionDays: 180 },
        );
        newAudiences.push({ id: purchasersId, name: purchasersName, type: 'custom' });
      } catch (err: any) {
        this.logger.warn(`Failed to create purchasers audience: ${err.message}`);
      }
    }

    // 2. Website visitors (30 days)
    const visitorsName = `${brandPrefix}_Visitors_30d`;
    if (!existsByName(visitorsName)) {
      try {
        const visitorsId = await this.metaAdsService.createPixelAudience(
          accountId, accessToken, visitorsName, pixelId,
          { event: 'PageView', retentionDays: 30 },
        );
        newAudiences.push({ id: visitorsId, name: visitorsName, type: 'custom' });
      } catch (err: any) {
        this.logger.warn(`Failed to create visitors audience: ${err.message}`);
      }
    }

    // 3. Lookalike 1% from purchasers — ONLY once the seed is actually populated.
    //
    // This block used to create the lookalike immediately after creating the
    // purchasers audience above. A pixel audience holds ZERO people at creation
    // (Meta backfills it from pixel history over the following hours), and a
    // lookalike seeded from an empty audience fails PERMANENTLY with
    // operation_status 433 — Meta never retries, and its own error text says to
    // delete and recreate.
    //
    // That is exactly what happened on 91astrology: purchasers created at epoch
    // 1777838430, lookalike at 1777838432 — two seconds later. The result sat
    // dead for months while STANDARD_COHORTS still described it as the "primary
    // cold prospecting audience", so cold ad sets silently fell back to broad.
    //
    // Skipping here is not a loss: POST audiences/rebuild-lookalikes creates it
    // on a later pass once the seed is ready (and repairs already-dead ones).
    const lookalikeSource = purchasersId ?? existingAudiences.find(a => a.name === purchasersName)?.id;
    const lookalikeName = `${brandPrefix}_Lookalike_1pct`;
    if (lookalikeSource && !existsByName(lookalikeName)) {
      try {
        const seed = await this.metaAdsService.getAudienceHealth(lookalikeSource, accessToken);
        if (!seed.seedReady) {
          this.logger.warn(
            `Skipping lookalike "${lookalikeName}": seed "${purchasersName}" ${seed.reason}. ` +
            `Creating it now would fail permanently (Meta operation_status 433). ` +
            `Run POST /campaigns/${company.tenantId}/audiences/rebuild-lookalikes once the seed fills.`,
          );
        } else {
          const lookalikeId = await this.metaAdsService.createLookalikeAudience(
            accountId, accessToken, lookalikeName, lookalikeSource, 'IN', 0.01,
          );
          newAudiences.push({ id: lookalikeId, name: lookalikeName, type: 'lookalike', lookalikePercent: 1 });
        }
      } catch (err: any) {
        this.logger.warn(`Failed to create lookalike audience: ${err.message}`);
      }
    }

    // Update product.metaAudiences with new audiences (merge, don't replace)
    if (newAudiences.length > 0) {
      const existing = product.metaAudiences ?? [];
      const merged = [...existing];
      for (const newAud of newAudiences) {
        if (!merged.some(a => a.id === newAud.id)) {
          merged.push(newAud);
        }
      }
      await this.companiesService.updateProductAudiences(company.tenantId, product.name, merged);
      this.logger.log(`Auto-created ${newAudiences.length} audience(s): ${newAudiences.map(a => a.name).join(', ')}`);
    } else {
      this.logger.log('All pixel audiences already exist on Meta');
    }
  }

  /**
   * Build a deterministic, conservative campaign config when the Review Team
   * fails to produce parseable output (after retry-with-feedback already
   * burned). Goal: preserve the brief's angle and let the operator approve
   * a safe-default config rather than discarding the work entirely.
   *
   * Conservatism choices:
   *  - One advantage_plus ad set (no audience splitting — Meta optimizes)
   *  - Daily budget = min(brief.suggestedBudget, weeklyCap/7, maxBudget × 0.4)
   *  - All available variants assigned (Meta picks the winner)
   *  - Pause rules anchored to product price (CPA > price → pause)
   *  - Scale rules anchored to scaleIfROASAbove
   *
   * The campaign is marked pending_approval with reviewNotes:'used_deterministic_fallback'
   * so the operator sees clearly that no LLM review happened on this one.
   */
  private buildFallbackReview(
    brief: CreativeBriefDocument,
    company: CompanyDocument,
  ): CampaignReviewOutput {
    const product = (company.products ?? []).find(p => p.name === brief.product)
      ?? (company.products ?? []).find(p => p.active);
    const weeklyCap = company.weeklyBudgetCap ?? 50000;
    const maxBudget = company.maxBudgetPerCampaign ?? 20000;
    const proposed = brief.suggestedBudget > 0 ? brief.suggestedBudget : Math.round(weeklyCap * 0.2);
    const fallbackBudget = Math.max(
      500,
      Math.min(proposed, Math.floor(weeklyCap / 7), Math.floor(maxBudget * 0.4)),
    );
    const breakevenCPA = product?.price ?? 1799;
    const pauseROAS = company.pauseIfROASBelow ?? 0.8;
    const pauseCTR = company.pauseIfCTRBelow ?? 0.5;
    const scaleROAS = company.scaleIfROASAbove ?? 1.5;
    const conversionEvent = product?.conversionEvent ?? 'Purchase';
    // Falsy-zero-safe: a conversionValue of 0 falls back to price, otherwise the
    // launched campaign bakes conversionValue=0 into its config and the auditor
    // goes blind (data_gap) on it forever — the Nadi Leaf failure mode.
    const conversionValue = getGrossConversionValue(product);
    const optimizationGoal = product?.metaOptimizationGoal ?? 'OFFSITE_CONVERSIONS';
    // Honor brief.format=carousel in the deterministic fallback too — if Strategy
    // Team picked carousel and creative production succeeded, downgrading to
    // image in fallback would waste the multi-card creative work.
    const briefRequestedCarousel = (brief as any).format === 'carousel';
    const fallbackCreativeFormat = briefRequestedCarousel ? 'carousel' as const : 'mixed' as const;

    // Funnel-stage-aware fallback: warm/hot briefs need a custom/retarget
    // audience — advantage_plus would be rejected by the downstream
    // audienceStage guard. If a custom audience is available on the product,
    // use it; otherwise the audienceStage guard correctly throws later.
    const briefStage = (brief as any).audienceStage as 'cold' | 'warm' | 'hot' | undefined;
    const isWarmOrHot = briefStage === 'warm' || briefStage === 'hot';

    // Derived per-ad-set floor — matches the math in Review Team prompts so
    // both LLM-success and fallback paths converge on the same structure.
    const productCpaForFloor = product?.performance?.avgCPA
      ?? (product?.price ? Math.round(product.price * 0.3) : 2000);
    const derivedFloor = Math.max(1000, Math.round((50 / 7) * productCpaForFloor * 1.5 / 100) * 100);

    // Confidence detection: hypothesis-stage products (zero own data) should
    // ship measurement campaigns, not single-set safety bets. This is the
    // structural decision the LLM keeps getting wrong on first-time products —
    // making the fallback do the right thing means even an LLM crash produces
    // a useful campaign.
    const productConfidence = product?.performance?.confidenceLevel ?? 'none';
    const isHypothesisStage = !product?.performance?.totalConversions
      || productConfidence === 'hypothesis'
      || productConfidence === 'none'
      || productConfidence === 'low';

    // Pool eligible audience-A/B partners. We want a 1% lookalike of an
    // existing buyer audience from same tenant (cross-product lookalike is
    // explicitly the hypothesis we want to test — does buyer profile transfer).
    // Match by name pattern (Lookalike 1% on a buyer/customer source).
    const buyerLookalike1Pct = (product?.metaAudiences ?? []).find(
      (a: any) => a.type === 'lookalike'
        && (a.lookalikePercent === 1 || /lookalike\s*1\s*%|lal[_\s-]*1\s*%|1\s*%[^0-9]/i.test(a.name))
        && /buyer|customer|purchase/i.test(a.name),
    );
    const pastPurchaserExcludes = (product?.metaAudiences ?? [])
      .filter((a: any) => a.type === 'custom' && /buyer|customer|purchase/i.test(a.name))
      .map((a: any) => a.id);

    // Can we afford a measurement A/B? Need budget ≥ 2× derived floor for both
    // ad sets to clear the learning threshold.
    const canAffordMeasurementAB = fallbackBudget >= derivedFloor * 2;
    const shouldSplitMeasurement = !isWarmOrHot
      && isHypothesisStage
      && canAffordMeasurementAB
      && !!buyerLookalike1Pct;

    const customAudience = isWarmOrHot
      ? (product?.metaAudiences ?? []).find(a => a.type === 'custom')
      : undefined;
    const geoLocations = [company.geography === 'India' ? 'IN' : (company.geography ?? 'IN').slice(0, 2).toUpperCase()];

    let fallbackAdSets: any[];
    let fallbackDebateSummary: string;
    let fallbackRationale: string;

    if (isWarmOrHot && customAudience) {
      // Warm/hot: single custom-audience retargeting set (unchanged from before).
      fallbackAdSets = [{
        name: `META_CONVERSIONS_${customAudience.name.toUpperCase().slice(0, 20)}_FALLBACK_${new Date().toISOString().split('T')[0]}`,
        budgetPercent: 100,
        audienceType: 'custom' as const,
        metaAudienceId: customAudience.id,
        geoLocations,
        optimizationGoal,
        ads: [0, 1, 2, 3],
        creativeFormat: fallbackCreativeFormat,
        excludedAudienceIds: [],
      }];
      fallbackDebateSummary = 'Review Team unparseable — fallback: 1 custom-audience retargeting set (warm/hot stage).';
      fallbackRationale = `DETERMINISTIC FALLBACK (warm/hot): ₹${fallbackBudget}/day, 1 custom-audience ad set (${customAudience.name}), all variants, optimizationGoal=${optimizationGoal}.`;
    } else if (shouldSplitMeasurement) {
      // Hypothesis-stage cold campaign with available buyer lookalike: ship the
      // 2-ad-set measurement A/B. This is the structural decision the LLM keeps
      // getting wrong — make the fallback do it right.
      const dateTag = new Date().toISOString().split('T')[0];
      fallbackAdSets = [
        {
          name: `META_CONVERSIONS_ADV-PLUS_BROAD_FALLBACK_${dateTag}`,
          budgetPercent: 50,
          audienceType: 'advantage_plus' as const,
          geoLocations,
          optimizationGoal,
          ads: [0, 1, 2, 3],
          creativeFormat: fallbackCreativeFormat,
          excludedAudienceIds: pastPurchaserExcludes,
        },
        {
          name: `META_CONVERSIONS_LAL-1PCT-BUYERS_FALLBACK_${dateTag}`,
          budgetPercent: 50,
          audienceType: 'lookalike' as const,
          metaAudienceId: buyerLookalike1Pct.id,
          geoLocations,
          optimizationGoal,
          ads: [0, 1, 2, 3],
          creativeFormat: fallbackCreativeFormat,
          excludedAudienceIds: pastPurchaserExcludes,
        },
      ];
      fallbackDebateSummary = `Review Team unparseable — fallback: 2-ad-set measurement A/B (advantage_plus + 1% lookalike of buyers, 50/50 at ₹${fallbackBudget}/day, exclude past purchasers). Hypothesis-stage product; audience-fit is the primary unknown.`;
      fallbackRationale = `DETERMINISTIC FALLBACK (measurement-run): hypothesis-stage product (confidence=${productConfidence}). Built 2-ad-set audience-A/B at ₹${fallbackBudget}/day: advantage_plus broad (50%, ₹${Math.round(fallbackBudget * 0.5)}/day) + 1% lookalike of ${buyerLookalike1Pct.name} (50%, ₹${Math.round(fallbackBudget * 0.5)}/day). Both clear derived floor ₹${derivedFloor}/day. Same creative variants in both — isolates audience as the variable. Excludes past purchasers from both. Tests whether the existing buyer profile transfers to this product. Operator should review before approving.`;
    } else {
      // Single advantage_plus (budget too tight for A/B, OR proven-confidence
      // product, OR no buyer lookalike available to seed the second set).
      const reasonSingle = !canAffordMeasurementAB
        ? `budget ₹${fallbackBudget}/day below 2× derived floor (₹${derivedFloor * 2}/day)`
        : !isHypothesisStage
          ? `proven-confidence product (confidence=${productConfidence}) — consolidation fine`
          : 'no buyer-seeded lookalike audience available to test against';
      fallbackAdSets = [{
        name: `META_CONVERSIONS_ADV-PLUS_FALLBACK_${new Date().toISOString().split('T')[0]}`,
        budgetPercent: 100,
        audienceType: 'advantage_plus' as const,
        geoLocations,
        optimizationGoal,
        ads: [0, 1, 2, 3],
        creativeFormat: fallbackCreativeFormat,
        excludedAudienceIds: pastPurchaserExcludes,
      }];
      fallbackDebateSummary = `Review Team unparseable — fallback: 1 advantage_plus ad set. Reason single-set vs measurement A/B: ${reasonSingle}.`;
      fallbackRationale = `DETERMINISTIC FALLBACK (single-set): ₹${fallbackBudget}/day on advantage_plus broad, all variants, pause at CPA > ₹${breakevenCPA}, scale at ROAS > ${scaleROAS}x with ≥10 conv. Reason single-set: ${reasonSingle}. Operator should review before approving.`;
    }

    return {
      approved: true,
      campaign: {
        budget: fallbackBudget,
        objective: 'OUTCOME_SALES',
        conversionEvent,
        conversionValue,
        adSets: fallbackAdSets,
        scaleRules: `After 7 days per ad set: if ROAS > ${scaleROAS}x AND conversions >= 10 → scale 20% (single step, max 40% cumulative). Manual approval required for scale.${fallbackAdSets.length > 1 ? ' Scale the better-performing audience first; if both <breakeven after week 1, pause both and re-strategize.' : ''}`,
        pauseRules: `Per ad: CTR < ${pauseCTR}% after ₹${Math.round(breakevenCPA * 2)} spent → pause ad. Per ad set: ROAS < ${pauseROAS} after 7 days → pause. CPA > ₹${breakevenCPA} (product price) after ₹${Math.round(breakevenCPA * 3)} spend → pause and flag.${fallbackAdSets.length > 1 ? ' Day-7 checkpoint: pause whichever audience has worse blended CPA if no improvement after another 7 days.' : ''}`,
      },
      adjustments: {
        budgetAdjusted: fallbackBudget !== brief.suggestedBudget,
        originalBudget: brief.suggestedBudget,
        recommendedBudget: fallbackBudget,
      },
      debateRounds: 0,
      debateLog: [
        { round: 0, from: 'system', summary: fallbackDebateSummary },
      ],
      debateRationale: fallbackRationale,
    };
  }

}
