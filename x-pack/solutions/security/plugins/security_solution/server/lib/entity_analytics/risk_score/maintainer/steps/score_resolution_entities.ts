/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient } from '@kbn/core/server';
import type { QueryDslQueryContainer } from '@elastic/elasticsearch/lib/api/types';
import type { EntityUpdateClient } from '@kbn/entity-store/server';
import type { EntityType } from '../../../../../../common/entity_analytics/types';
import type { WatchlistObject } from '../../../../../../common/api/entity_analytics/watchlists/management/common.gen';
import type { EntityRiskScoreRecord } from '../../../../../../common/api/entity_analytics/common';
import {
  RESOLUTION_SCORE_ROW_COLUMNS,
  getResolutionCompositeQuery,
  getResolutionScoreFromEntityStoreESQL,
  getResolutionScoreWithTargetJoinESQLByIds,
  getResolutionScoreWithTargetJoinESQLByRange,
} from '../../calculate_esql_risk_scores';
import { MAX_RESOLUTION_TARGETS_PER_PAGE, RISK_SCORING_REQUEST_TIMEOUT } from '../../constants';
import { RESOLUTION_RELATIONSHIP_TYPE } from '../lookup/lookup_types';
import { applyScoreModifiersFromEntities } from '../../modifiers/apply_modifiers_from_entities';
import { fetchEntitiesByIds } from '../utils/fetch_entities_by_ids';
import { summarizeEsqlPage } from '../instrumentation/esql_page_profile';
import type { PageStepTimings } from '../instrumentation/page_timing_types';
import { buildResolutionModifierEntity } from './resolution_modifiers';
import { getResolutionPageMemberFilter } from './resolution_member_filter';
import { createResolutionAliasPageReader } from './resolution_alias_pages';
import { parseEsqlResolutionScoreRow } from './parse_esql_row';
import type { ParsedResolutionScore } from './parse_esql_row';
import { readStoreJoin } from './store_join';
import type { ScopedLogger } from '../utils/with_log_context';
import type { RiskScoreModifierEntity } from './pipeline_types';

interface ScoreResolutionEntitiesParams {
  esClient: ElasticsearchClient;
  crudClient: EntityUpdateClient;
  logger: ScopedLogger;
  entityType: EntityType;
  alertsIndex: string;
  lookupIndex: string;
  pageSize: number;
  sampleSize: number;
  now: string;
  calculationRunId: string;
  watchlistConfigs: Map<string, WatchlistObject>;
  abortSignal?: AbortSignal;
  targetEntityIds?: string[];
  /** Same time range, status and custom filters base scoring applies to alerts. */
  alertFilters: QueryDslQueryContainer[];
  /** Stage-owned collector shared across scoring and persistence, including failed pages. */
  pageTimings: PageStepTimings;
}

type ScoreResolutionFromEntityStoreParams = Omit<
  ScoreResolutionEntitiesParams,
  'lookupIndex' | 'targetEntityIds'
>;

interface ResolutionPageResult {
  resolutionTargetIds: string[];
  bucketCount: number;
  afterKey: Record<string, string> | undefined;
}

const RESOLUTION_GROUP_MEMBER_FETCH_PAGE_SIZE = 1000;

export const calculateResolutionEntityScores = async function* ({
  esClient,
  crudClient,
  logger,
  entityType,
  alertsIndex,
  lookupIndex,
  pageSize,
  sampleSize,
  now,
  calculationRunId,
  watchlistConfigs,
  abortSignal,
  targetEntityIds,
  alertFilters,
  pageTimings,
}: ScoreResolutionEntitiesParams): AsyncGenerator<EntityRiskScoreRecord[], number> {
  let afterKey: Record<string, string> | undefined;
  let previousPageUpperBound: string | undefined;
  let pagesProcessed = 0;

  do {
    if (abortSignal?.aborted) {
      logger.info('Resolution scoring aborted between pages');
      return pagesProcessed;
    }

    // Per page: fetch groups, score them, then apply merged group modifiers.
    pageTimings.startPage();
    const pageResult = await pageTimings.time(['discovery'], () =>
      fetchNextResolutionPage({
        esClient,
        entityType,
        lookupIndex,
        pageSize,
        afterKey,
        targetEntityIds,
      })
    );
    if (!pageResult) {
      pageTimings.dropPage();
      break;
    }

    pagesProcessed += 1;
    afterKey = pageResult.afterKey;
    logger.debug(
      `[resolution][page:${pagesProcessed}] lookup buckets=${pageResult.bucketCount}, targets=${pageResult.resolutionTargetIds.length}`
    );

    // Fetched before scoring so the query can skip alerts outside the page's groups, and reused
    // for the group modifiers below.
    const lookupMemberIds = await pageTimings.time(['member', 'fetch'], () =>
      fetchResolutionGroupMemberIds({
        esClient,
        logger,
        lookupIndex,
        resolutionTargetIds: pageResult.resolutionTargetIds,
      })
    );
    const pageMemberIds = [...new Set([...pageResult.resolutionTargetIds, ...lookupMemberIds])];
    const memberFilter = getResolutionPageMemberFilter(entityType, pageMemberIds);
    const pageUpperBound =
      pageResult.resolutionTargetIds[pageResult.resolutionTargetIds.length - 1];
    const pageLowerBound = previousPageUpperBound;
    const { parsedScores, targetEntities } = await scoreResolutionPage({
      esClient,
      crudClient,
      logger,
      pageNumber: pagesProcessed,
      memberCount: pageMemberIds.length,
      sampleSize,
      alertsIndex,
      alertFilters,
      pageTimings,
      buildQuery: (entityStoreIndex) => ({
        // Full runs page through every target in sort order, so each page is exactly the
        // targets in (previous upper bound, this upper bound]. Explicit target lists from
        // single-entity recalculation can be sparse and keep the ID list.
        query: targetEntityIds
          ? getResolutionScoreWithTargetJoinESQLByIds(
              entityType,
              pageResult.resolutionTargetIds,
              sampleSize,
              pageSize,
              alertsIndex,
              lookupIndex,
              entityStoreIndex
            )
          : getResolutionScoreWithTargetJoinESQLByRange(
              entityType,
              { lower: pageLowerBound, upper: pageUpperBound },
              // A full run shares its ID with the lookup rows Phase 0 wrote for it.
              calculationRunId,
              sampleSize,
              pageSize,
              alertsIndex,
              lookupIndex,
              entityStoreIndex
            ),
        alertFilter: memberFilter,
      }),
    });
    previousPageUpperBound = pageUpperBound;

    let modifiedScores: EntityRiskScoreRecord[] = [];
    if (parsedScores.length > 0) {
      const allMemberIds = collectMemberEntityIds(parsedScores);
      for (const memberId of lookupMemberIds) {
        allMemberIds.add(memberId);
      }

      const memberEntities = await pageTimings.time(['entity', 'fetch'], () =>
        fetchEntitiesByIds({
          onError: () => pageTimings.count('entityFetchFailures', 1),
          strict: true,
          crudClient,
          entityIds: [...allMemberIds],
          logger,
          errorContext: 'Error fetching the group members for resolution scoring',
        })
      );
      logger.debug(
        `[resolution][page:${pagesProcessed}] member_entities_requested=${allMemberIds.size}, fetched=${memberEntities.size}`
      );

      modifiedScores = pageTimings.timeSync(['modifiers'], () =>
        applyResolutionModifiers({
          parsedScores,
          memberEntities: new Map([...targetEntities, ...memberEntities]),
          now,
          entityType,
          calculationRunId,
          watchlistConfigs,
        })
      );
    }
    yield modifiedScores;
    logger.debug(`[resolution][page:${pagesProcessed}] modified_scores=${modifiedScores.length}`);
  } while (afterKey !== undefined);

  return pagesProcessed;
};

/** Streams resolution scores for one entity type from the groups in the entity store, without the Phase 0 lookup index. */
export const calculateResolutionEntityScoresFromEntityStore = async function* ({
  esClient,
  crudClient,
  logger,
  entityType,
  alertsIndex,
  pageSize,
  sampleSize,
  now,
  calculationRunId,
  watchlistConfigs,
  abortSignal,
  alertFilters,
  pageTimings,
}: ScoreResolutionFromEntityStoreParams): AsyncGenerator<EntityRiskScoreRecord[], number> {
  const readSize = Math.min(pageSize, MAX_RESOLUTION_TARGETS_PER_PAGE);
  const aliasPageReader = createResolutionAliasPageReader({
    crudClient,
    entityType,
    readSize,
    abortSignal,
    pageTimings,
  });
  const startPageAndReadAliases = async () => {
    pageTimings.startPage();
    const aliasPage = await aliasPageReader.readNextPage();
    if (!aliasPage) {
      pageTimings.dropPage();
    }
    return aliasPage;
  };

  let previousPageUpperBound: string | undefined;
  let pagesProcessed = 0;

  for (
    let aliasPage = await startPageAndReadAliases();
    aliasPage;
    aliasPage = await startPageAndReadAliases()
  ) {
    const { targetIds, aliasEntities } = aliasPage;
    pagesProcessed += 1;
    pageTimings.count('aliasesRead', aliasEntities.size);
    logger.debug(
      `[resolution][page:${pagesProcessed}] aliases=${aliasEntities.size}, targets=${targetIds.length}`
    );

    const memberIds = [...new Set([...targetIds, ...aliasEntities.keys()])];
    const pageUpperBound = targetIds[targetIds.length - 1];
    const pageLowerBound = previousPageUpperBound;
    const { parsedScores, targetEntities } = await scoreResolutionPage({
      esClient,
      crudClient,
      logger,
      pageNumber: pagesProcessed,
      memberCount: memberIds.length,
      sampleSize,
      alertsIndex,
      alertFilters,
      pageTimings,
      buildQuery: (entityStoreIndex) =>
        getResolutionScoreFromEntityStoreESQL({
          entityType,
          bounds: { lower: pageLowerBound, upper: pageUpperBound },
          targetIds,
          memberIds,
          sampleSize,
          // A page never holds more targets than a read returns, since the last group of a read is
          // carried into the next page, so the limit cannot cut off a target.
          pageSize: readSize,
          alertsIndex,
          entityStoreIndex,
        }),
    });
    previousPageUpperBound = pageUpperBound;

    const pageTargetIds = new Set(targetIds);
    const pageScores = parsedScores.filter(({ resolution_target_id: targetId }) =>
      pageTargetIds.has(targetId)
    );
    const modifiedScores =
      pageScores.length > 0
        ? pageTimings.timeSync(['modifiers'], () =>
            applyResolutionModifiers({
              parsedScores: pageScores,
              memberEntities: new Map([...targetEntities, ...aliasEntities]),
              now,
              entityType,
              calculationRunId,
              watchlistConfigs,
            })
          )
        : [];
    yield modifiedScores;
    logger.debug(`[resolution][page:${pagesProcessed}] modified_scores=${modifiedScores.length}`);
  }

  return pagesProcessed;
};

/**
 * Builds a zero resolution score for each of the given targets that still carries a resolution
 * score from an earlier run.
 *
 * A group with no alert left to score produces no row in the scoring query, so its target keeps
 * the last resolution score. A full engine run clears that up in `resetToZero`; this lets a
 * targeted run do the same right away. The zero goes through the same group modifiers as a normal
 * score, so criticality and watchlists that sit on an alias still apply.
 */
export const buildZeroResolutionScores = async ({
  esClient,
  crudClient,
  logger,
  entityType,
  lookupIndex,
  now,
  calculationRunId,
  watchlistConfigs,
  resolutionTargetIds,
}: {
  esClient: ElasticsearchClient;
  crudClient: EntityUpdateClient;
  logger: ScopedLogger;
  entityType: EntityType;
  lookupIndex: string;
  now: string;
  calculationRunId: string;
  watchlistConfigs: Map<string, WatchlistObject>;
  resolutionTargetIds: string[];
}): Promise<EntityRiskScoreRecord[]> => {
  const { entities: targets } = await crudClient.listEntities({
    filter: { terms: { 'entity.id': resolutionTargetIds } },
    size: resolutionTargetIds.length,
    source: ['entity.id', 'entity.relationships.resolution.risk.calculated_score_norm'],
  });
  // A target that was never scored gets no zero, which would put a 0 on screen where there was
  // nothing before.
  const previouslyScoredIds = targets.flatMap(({ entity }) =>
    entity?.id && typeof entity.relationships?.resolution?.risk?.calculated_score_norm === 'number'
      ? [entity.id]
      : []
  );
  if (previouslyScoredIds.length === 0) {
    return [];
  }

  const lookupMemberIds = await fetchResolutionGroupMemberIds({
    esClient,
    logger,
    lookupIndex,
    resolutionTargetIds: previouslyScoredIds,
  });
  const memberEntities = await fetchEntitiesByIds({
    crudClient,
    entityIds: [...previouslyScoredIds, ...lookupMemberIds],
    logger,
    errorContext:
      'Error fetching entities for zero resolution scores. Skipping the zero score write',
  });

  // Without the target in hand we would write a score carrying none of the group's modifiers,
  // which is worse than leaving the previous score alone. The aliases need no entry of their own:
  // `applyResolutionModifiers` folds them in through their `resolved_to`.
  const parsedScores: ParsedResolutionScore[] = previouslyScoredIds
    .filter((targetId) => memberEntities.has(targetId))
    .map((targetId) => ({
      resolution_target_id: targetId,
      alert_count: 0,
      score: 0,
      normalized_score: 0,
      risk_inputs: [],
      related_entities: [],
    }));
  logger.debug(
    `[resolution] zero scores: previously_scored=${previouslyScoredIds.length}, built=${parsedScores.length}`
  );
  if (parsedScores.length === 0) {
    return [];
  }

  return applyResolutionModifiers({
    parsedScores,
    memberEntities,
    now,
    entityType,
    calculationRunId,
    watchlistConfigs,
  });
};

const fetchNextResolutionPage = async ({
  esClient,
  entityType,
  lookupIndex,
  pageSize,
  afterKey,
  targetEntityIds,
}: {
  esClient: ElasticsearchClient;
  entityType: EntityType;
  lookupIndex: string;
  pageSize: number;
  afterKey: Record<string, string> | undefined;
  targetEntityIds?: string[];
}): Promise<ResolutionPageResult | null> => {
  interface CompositeAgg {
    buckets: Array<{ key: Record<string, string> }>;
    after_key?: Record<string, string>;
  }

  const compositeResponse = await esClient.search(
    getResolutionCompositeQuery(
      entityType,
      lookupIndex,
      Math.min(pageSize, MAX_RESOLUTION_TARGETS_PER_PAGE),
      afterKey,
      targetEntityIds
    )
  );
  const compositeAgg = (
    compositeResponse.aggregations as { by_resolution_target?: CompositeAgg } | undefined
  )?.by_resolution_target;
  const buckets = compositeAgg?.buckets ?? [];
  if (buckets.length === 0) {
    return null;
  }

  return {
    resolutionTargetIds: buckets.map((bucket) => bucket.key.resolution_target_id),
    bucketCount: buckets.length,
    afterKey: compositeAgg?.after_key,
  };
};

export const fetchResolutionGroupMemberIds = async ({
  esClient,
  logger,
  lookupIndex,
  resolutionTargetIds,
}: {
  esClient: ElasticsearchClient;
  logger: ScopedLogger;
  lookupIndex: string;
  resolutionTargetIds: string[];
}): Promise<Set<string>> => {
  if (resolutionTargetIds.length === 0) {
    return new Set();
  }
  if (resolutionTargetIds.length > MAX_RESOLUTION_TARGETS_PER_PAGE) {
    throw new Error(
      `fetchResolutionGroupMemberIds received ${resolutionTargetIds.length} ids, exceeding cap ${MAX_RESOLUTION_TARGETS_PER_PAGE}`
    );
  }

  const memberIds = new Set<string>();
  let searchAfter: string | undefined;

  do {
    const response = await esClient.search<{
      entity_id?: string;
    }>({
      index: lookupIndex,
      size: RESOLUTION_GROUP_MEMBER_FETCH_PAGE_SIZE,
      _source: ['entity_id'],
      track_total_hits: false,
      sort: [{ entity_id: { order: 'asc' } }],
      // Strict undefined: a truthy check would fold an empty-string entity_id
      // (assigned via the typeof check below) into "no cursor" and re-page
      // from the start forever.
      search_after: searchAfter !== undefined ? [searchAfter] : undefined,
      query: {
        bool: {
          filter: [
            { terms: { resolution_target_id: resolutionTargetIds } },
            { term: { relationship_type: RESOLUTION_RELATIONSHIP_TYPE } },
          ],
        },
      },
    });

    const hits = response.hits.hits ?? [];
    for (const hit of hits) {
      const entityId = hit._source?.entity_id;
      if (typeof entityId === 'string') {
        memberIds.add(entityId);
      }
    }

    if (hits.length === 0) {
      searchAfter = undefined;
    } else {
      const nextSortValue = hits[hits.length - 1].sort?.[0];
      if (nextSortValue !== undefined && typeof nextSortValue !== 'string') {
        logger.warn(
          `Resolution member fetch: unexpected non-string sort value (${typeof nextSortValue}); terminating pagination`
        );
      }
      searchAfter = typeof nextSortValue === 'string' ? nextSortValue : undefined;
    }
  } while (searchAfter !== undefined);

  return memberIds;
};

const scoreResolutionPage = async ({
  esClient,
  crudClient,
  logger,
  pageNumber,
  memberCount,
  sampleSize,
  alertsIndex,
  alertFilters,
  pageTimings,
  buildQuery,
}: {
  esClient: ElasticsearchClient;
  crudClient: EntityUpdateClient;
  logger: ScopedLogger;
  pageNumber: number;
  memberCount: number;
  sampleSize: number;
  alertsIndex: string;
  alertFilters: QueryDslQueryContainer[];
  pageTimings: PageStepTimings;
  buildQuery: (entityStoreIndex: string) => {
    query: string;
    alertFilter: QueryDslQueryContainer | undefined;
  };
}): Promise<{
  parsedScores: ParsedResolutionScore[];
  targetEntities: Map<string, RiskScoreModifierEntity>;
}> => {
  // The client resolves the index name once and reuses it, so only the first page pays for it.
  const entityStoreIndex = await crudClient.latestIndexName();
  const { query, alertFilter } = buildQuery(entityStoreIndex);
  pageTimings.count(alertFilter ? 'memberFilterPages' : 'memberFilterFallbackPages', 1);
  if (!alertFilter) {
    logger.debug(
      `[resolution][page:${pageNumber}] members=${memberCount} exceed a terms query, reading every alert`
    );
  }

  const profile = pageTimings.shouldProfile();
  const startedAt = Date.now();
  const esqlResponse = await pageTimings.time(
    ['esql'],
    () =>
      esClient.esql.query(
        {
          query,
          filter: { bool: { filter: alertFilter ? [...alertFilters, alertFilter] : alertFilters } },
          ...(profile ? { profile: true } : {}),
        },
        { requestTimeout: RISK_SCORING_REQUEST_TIMEOUT }
      ),
    (response) => response.took
  );
  const wallMs = Date.now() - startedAt;
  const rows = esqlResponse.values ?? [];
  pageTimings.count('esqlRows', rows.length);
  pageTimings.count('partialResponses', Number(esqlResponse.is_partial === true));
  const { parsedScores, targetEntities } = pageTimings.timeSync(['parse'], () => ({
    parsedScores: rows.map(parseEsqlResolutionScoreRow(alertsIndex, sampleSize)),
    targetEntities: readStoreJoin(rows, RESOLUTION_SCORE_ROW_COLUMNS),
  }));
  if (profile) {
    pageTimings.recordProfile(summarizeEsqlPage(esqlResponse, wallMs));
  }
  const targetsMissingFromStore = parsedScores.length - targetEntities.size;
  pageTimings.count('targetsMissingFromStore', targetsMissingFromStore);
  logger.debug(
    `[resolution][page:${pageNumber}] parsed_scores=${parsedScores.length}, esql_rows=${rows.length}, targets_missing_from_store=${targetsMissingFromStore}`
  );
  return { parsedScores, targetEntities };
};

const collectMemberEntityIds = (parsedScores: ParsedResolutionScore[]): Set<string> => {
  const allMemberIds = new Set<string>();
  for (const score of parsedScores) {
    for (const relatedEntity of score.related_entities) {
      allMemberIds.add(relatedEntity.entity_id);
    }
  }
  return allMemberIds;
};

const applyResolutionModifiers = ({
  parsedScores,
  memberEntities,
  now,
  entityType,
  calculationRunId,
  watchlistConfigs,
}: {
  parsedScores: ParsedResolutionScore[];
  memberEntities: Map<string, RiskScoreModifierEntity>;
  now: string;
  entityType: EntityType;
  calculationRunId: string;
  watchlistConfigs: Map<string, WatchlistObject>;
}): EntityRiskScoreRecord[] => {
  const membersByResolutionTarget = new Map<string, string[]>();
  for (const [entityId, entity] of memberEntities) {
    const resolvedTo = entity.entity?.relationships?.resolution?.resolved_to;
    if (typeof resolvedTo === 'string' && entityId !== resolvedTo) {
      const members = membersByResolutionTarget.get(resolvedTo) ?? [];
      members.push(entityId);
      membersByResolutionTarget.set(resolvedTo, members);
    }
  }

  const mergedModifierEntities = new Map(
    parsedScores.map((score) => {
      const relatedEntityIds = new Set(
        score.related_entities.map((relatedEntity) => relatedEntity.entity_id)
      );
      const storeOnlyMembers = (membersByResolutionTarget.get(score.resolution_target_id) ?? [])
        .filter((entityId) => !relatedEntityIds.has(entityId))
        .map((entityId) => ({
          entity_id: entityId,
          relationship_type: RESOLUTION_RELATIONSHIP_TYPE,
        }));

      return [
        score.resolution_target_id,
        buildResolutionModifierEntity({
          score: {
            ...score,
            related_entities: [...score.related_entities, ...storeOnlyMembers],
          },
          memberEntities,
        }),
      ];
    })
  );
  const scoresForModifierPipeline = parsedScores.map((score) => ({
    entity_id: score.resolution_target_id,
    alert_count: score.alert_count,
    score: score.score,
    normalized_score: score.normalized_score,
    risk_inputs: score.risk_inputs,
  }));
  const modifiedScores = applyScoreModifiersFromEntities({
    now,
    identifierType: entityType,
    scoreType: 'resolution',
    calculationRunId,
    weights: [],
    page: {
      scores: scoresForModifierPipeline,
      identifierField: 'entity.id',
    },
    entities: mergedModifierEntities,
    watchlistConfigs,
  });

  return modifiedScores.map((modifiedScore, index) => ({
    ...modifiedScore,
    related_entities: parsedScores[index].related_entities,
  }));
};
