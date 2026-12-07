/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { elasticsearchServiceMock, loggingSystemMock } from '@kbn/core/server/mocks';
import type { AnalyticsServiceSetup } from '@kbn/core/server';
import type { ExperimentalFeatures } from '../../../../../common/experimental_features';
import { EntityType } from '../../../../../common/entity_analytics/types';
import { createRiskScoreMaintainer, type RiskScoreMaintainerDeps } from './risk_score_maintainer';
import { RiskScoreDataClient } from '../risk_score_data_client';
import { getConfiguration } from '../configuration/saved_object_configuration';
import { allAlertsStamped, scoreBaseEntities } from './steps/score_base_entities';
import { runResolutionScoringStep } from './steps/run_resolution_scoring_step';
import { resetToZero } from './steps/reset_to_zero';
import { buildLookupIndex } from './steps/build_lookup_index';
import { fetchWatchlistConfigs } from './utils/fetch_watchlist_configs';
import { ensureLookupIndex } from './lookup/lookup_index';
import { pruneLookupIndex } from './lookup/prune_lookup_index';
import { RISK_SCORE_MAINTAINER_STAGE_SUMMARY_EVENT } from '../../../telemetry/event_based/events';

jest.mock('../risk_score_data_client');
jest.mock('../configuration/saved_object_configuration');
jest.mock('../../utils/internal_saved_objects_client');
jest.mock('./steps/score_base_entities');
jest.mock('./steps/run_resolution_scoring_step');
jest.mock('./steps/reset_to_zero');
jest.mock('./steps/build_lookup_index');
jest.mock('./steps/build_alert_filters', () => ({ buildAlertFilters: jest.fn(() => []) }));
jest.mock('./utils/fetch_watchlist_configs');
jest.mock('./lookup/lookup_index');
jest.mock('./lookup/prune_lookup_index');
jest.mock('./risk_score_distribution', () => ({
  getRiskScoreBaseDistribution: jest.fn().mockResolvedValue(undefined),
  getRiskScoreResolutionDistribution: jest.fn().mockResolvedValue(undefined),
}));

const entityStoreIndex = '.entities.v2.latest.security_default';

describe('createRiskScoreMaintainer run', () => {
  const esClient = elasticsearchServiceMock.createElasticsearchClient();
  const logger = loggingSystemMock.createLogger();
  const callOrder: string[] = [];
  const reportEvent = jest.fn();
  const frameworkReport = jest.fn();
  let crudClient: { latestIndexName: jest.Mock };
  let abortController: AbortController;

  const summary = {
    pagesProcessed: 2,
    scoresWrittenRiskIndex: 2,
    scoresWrittenEntityStore: 2,
    scoresCalculated: 2,
    scoresDroppedNotInStore: 0,
    scoresMissingFromStore: 0,
    scoresFailed: 0,
    scores: {},
    entitiesCreated: 0,
    entityCreationsSkipped: 0,
    entityCreationsFailed: 0,
    alertSources: {},
  };

  const runMaintainer = async (experimentalFeatures: Partial<ExperimentalFeatures> = {}) => {
    const getStartServices = jest.fn().mockResolvedValue([
      {
        elasticsearch: { client: { asInternalUser: esClient } },
        uiSettings: { asScopedToClient: jest.fn() },
      },
      {
        licensing: { getLicense: jest.fn().mockResolvedValue({ hasAtLeast: () => true }) },
      },
    ]);
    const deps = {
      getStartServices,
      entityAnalyticsConfig: {},
      experimentalFeatures,
      kibanaVersion: '9.6.0',
      logger,
      auditLogger: undefined,
      productFeaturesService: { isEnabled: jest.fn().mockReturnValue(true) },
      telemetry: { reportEvent } as unknown as AnalyticsServiceSetup,
    } as unknown as RiskScoreMaintainerDeps;

    const maintainer = createRiskScoreMaintainer(deps);
    await maintainer.run({
      status: { metadata: { namespace: 'default' }, state: {} },
      crudClient,
      signal: abortController.signal,
      telemetry: { report: frameworkReport },
      setCustomTaskRunEventFields: jest.fn(),
    } as unknown as Parameters<typeof maintainer.run>[0]);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    callOrder.length = 0;
    abortController = new AbortController();
    crudClient = { latestIndexName: jest.fn().mockResolvedValue(entityStoreIndex) };

    jest.mocked(RiskScoreDataClient).mockImplementation(
      () =>
        ({
          init: jest.fn(),
          getRiskInputsIndex: jest.fn().mockResolvedValue({ index: '.alerts-default' }),
          getWriter: jest.fn().mockResolvedValue({}),
        }) as unknown as RiskScoreDataClient
    );
    jest.mocked(getConfiguration).mockResolvedValue({
      identifierType: 'host',
      dataViewId: 'security-solution-default',
    } as Awaited<ReturnType<typeof getConfiguration>>);
    jest.mocked(fetchWatchlistConfigs).mockResolvedValue(new Map());
    jest.mocked(ensureLookupIndex).mockResolvedValue('lookup-index');
    jest.mocked(pruneLookupIndex).mockResolvedValue(0);
    jest.mocked(buildLookupIndex).mockResolvedValue({
      lookupRowsWritten: 0,
      entitiesIterated: 0,
      pagesProcessed: 0,
      bulkBatches: 0,
      lookupRowsFailed: 0,
    } as Awaited<ReturnType<typeof buildLookupIndex>>);
    jest.mocked(scoreBaseEntities).mockResolvedValue(summary);
    jest.mocked(runResolutionScoringStep).mockResolvedValue({
      ...summary,
      skippedReason: undefined,
    } as Awaited<ReturnType<typeof runResolutionScoringStep>>);
    jest.mocked(resetToZero).mockImplementation(async () => {
      callOrder.push('resetToZero');
      return {
        scoresWrittenRiskIndex: 0,
        scoresWrittenEntityStore: 0,
        scoresFailed: 0,
        pagesProcessed: 0,
        resetBatchLimitHit: false,
      } as Awaited<ReturnType<typeof resetToZero>>;
    });
    esClient.indices.exists.mockResolvedValue(true);
    esClient.indices.refresh.mockImplementation((async ({ index }: { index: string }) => {
      callOrder.push(`refresh:${index}`);
      return {};
    }) as unknown as typeof esClient.indices.refresh);
  });

  it('does not wait for entity store refreshes on base and resolution writes', async () => {
    await runMaintainer();

    expect(scoreBaseEntities).toHaveBeenCalledWith(
      expect.objectContaining({ entityStoreRefresh: false })
    );
    expect(runResolutionScoringStep).toHaveBeenCalledWith(
      expect.objectContaining({ entityStoreRefresh: false })
    );
  });

  it('refreshes the entity store once, before reset-to-zero', async () => {
    await runMaintainer();

    const entityStoreRefreshes = callOrder.filter((call) => call === `refresh:${entityStoreIndex}`);
    expect(entityStoreRefreshes).toHaveLength(1);
    expect(callOrder.indexOf(`refresh:${entityStoreIndex}`)).toBeLessThan(
      callOrder.indexOf('resetToZero')
    );
  });

  it('does not wait for a refresh on reset-to-zero writes', async () => {
    await runMaintainer();

    expect(jest.mocked(resetToZero).mock.calls[0][0]).not.toHaveProperty('entityStoreRefresh');
  });

  it('still reaches reset-to-zero when the entity store refresh fails', async () => {
    esClient.indices.refresh.mockImplementation((async ({ index }: { index: string }) => {
      if (index === entityStoreIndex) throw new Error('refresh failed');
      return {};
    }) as unknown as typeof esClient.indices.refresh);

    await runMaintainer();

    expect(resetToZero).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to refresh the entity store after scoring'),
      expect.anything()
    );
  });

  it('reports a failed resolution stage as an error and resets only the base scores', async () => {
    jest
      .mocked(runResolutionScoringStep)
      .mockRejectedValue(new Error('verification_exception: Unknown index'));

    await runMaintainer();

    expect(reportEvent).toHaveBeenCalledWith(
      RISK_SCORE_MAINTAINER_STAGE_SUMMARY_EVENT.eventType,
      expect.objectContaining({
        stage: 'phase2_resolution_scoring',
        status: 'error',
        errorKind: 'unexpected',
      })
    );
    expect(resetToZero).toHaveBeenCalledWith(expect.objectContaining({ skipResolution: true }));
  });

  it('skips the entity store refresh when the run is aborted after the base stage', async () => {
    jest.mocked(scoreBaseEntities).mockImplementation(async () => {
      abortController.abort();
      return summary;
    });

    await runMaintainer();

    expect(esClient.indices.refresh).not.toHaveBeenCalledWith({ index: entityStoreIndex });
    expect(resetToZero).not.toHaveBeenCalled();
  });

  describe('where resolution scoring reads its groups from', () => {
    const entityStoreGroups = { riskScoreResolveFromEntityStoreEnabled: true };

    const expectRunSummary = (entityType: string, groupSource: string, reason: string) =>
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`\\[${entityType}\\].*Risk score entity run summary`)),
        { risk_score: expect.objectContaining({ groupSource, groupSourceReason: reason }) }
      );

    const reportedPhase0 = () =>
      reportEvent.mock.calls.some(([, event]) => event?.stage === 'phase0_lookup_build') ||
      frameworkReport.mock.calls.some(([runSummary]) =>
        runSummary.stages?.some(({ name }: { name: string }) => name === 'phase0_lookup_build')
      );

    it('keeps the lookup index, built and pruned every run, while the flag is off', async () => {
      await runMaintainer();

      expect(allAlertsStamped).not.toHaveBeenCalled();
      expect(buildLookupIndex).toHaveBeenCalledWith(
        expect.objectContaining({ entityTypes: ['host'] })
      );
      expect(runResolutionScoringStep).toHaveBeenCalledWith(
        expect.objectContaining({
          groupSource: expect.objectContaining({ source: 'lookup_index' }),
        })
      );
      expect(pruneLookupIndex).toHaveBeenCalledTimes(1);
      expect(reportedPhase0()).toBe(true);
      expectRunSummary('host', 'lookup_index', 'flag_disabled');
    });

    it('skips Phase 0 and the prune when every alert is stamped', async () => {
      jest.mocked(allAlertsStamped).mockResolvedValue(true);

      await runMaintainer(entityStoreGroups);

      expect(buildLookupIndex).not.toHaveBeenCalled();
      expect(pruneLookupIndex).not.toHaveBeenCalled();
      expect(reportedPhase0()).toBe(false);
      expect(scoreBaseEntities).toHaveBeenCalledWith(
        expect.objectContaining({ alertsStamped: true })
      );
      expect(runResolutionScoringStep).toHaveBeenCalledWith(
        expect.objectContaining({
          groupSource: expect.objectContaining({ source: 'entity_store' }),
        })
      );
      expectRunSummary('host', 'entity_store', 'all_alerts_stamped');
    });

    it('builds and prunes the lookup index only for the entity types that need it', async () => {
      jest.mocked(getConfiguration).mockResolvedValue({
        dataViewId: 'security-solution-default',
      } as Awaited<ReturnType<typeof getConfiguration>>);
      jest.mocked(allAlertsStamped).mockImplementation(async ({ entityType }) => {
        if (entityType === EntityType.service) throw new Error('count failed');
        return entityType === EntityType.host;
      });

      await runMaintainer(entityStoreGroups);

      expect(buildLookupIndex).toHaveBeenCalledTimes(1);
      expect(buildLookupIndex).toHaveBeenCalledWith(
        expect.objectContaining({ entityTypes: ['user', 'service'] })
      );
      expect(pruneLookupIndex).toHaveBeenCalledTimes(2);
      expectRunSummary('host', 'entity_store', 'all_alerts_stamped');
      expectRunSummary('user', 'lookup_index', 'unstamped_alerts');
      expectRunSummary('service', 'lookup_index', 'stamp_check_failed');
      expect(scoreBaseEntities).toHaveBeenCalledWith(
        expect.objectContaining({ entityType: EntityType.service, alertsStamped: undefined })
      );
    });
  });
});
