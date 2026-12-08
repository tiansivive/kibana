/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { SortResults } from '@elastic/elasticsearch/lib/api/types';
import type { EntityUpdateClient } from '@kbn/entity-store/server';
import type { EntityType } from '../../../../../../common/entity_analytics/types';
import type { PageStepTimings } from '../instrumentation/page_timing_types';
import { normalizeModifierEntity } from '../utils/fetch_entities_by_ids';
import type { RiskScoreModifierEntity } from './pipeline_types';

export interface ResolutionAliasPage {
  /**
   * The distinct `resolved_to` values of the page's aliases, ascending. The last value is the upper
   * bound of the page.
   */
  targetIds: string[];
  aliasEntities: Map<string, RiskScoreModifierEntity>;
}

interface ResolutionAliasPageReader {
  readNextPage: () => Promise<ResolutionAliasPage | undefined>;
}

interface ReadAlias {
  id: string;
  targetId: string;
  entity: RiskScoreModifierEntity;
}

/** Reads the aliases of one entity type in `resolved_to` order and cuts them into pages of whole groups. */
export const createResolutionAliasPageReader = ({
  crudClient,
  entityType,
  readSize,
  targetEntityIds,
  abortSignal,
  pageTimings,
}: {
  crudClient: Pick<EntityUpdateClient, 'listEntityRiskInputs'>;
  entityType: EntityType;
  readSize: number;
  targetEntityIds?: string[];
  abortSignal?: AbortSignal;
  pageTimings: PageStepTimings;
}): ResolutionAliasPageReader => {
  let unpaged: ReadAlias[] = [];
  let searchAfter: SortResults | undefined;
  let exhausted = false;

  const readNextPage = async (): Promise<ResolutionAliasPage | undefined> => {
    while (!exhausted && !hasSecondTarget(unpaged)) {
      if (abortSignal?.aborted) {
        return undefined;
      }
      await readAliases();
    }
    if (unpaged.length === 0) {
      return undefined;
    }

    // The last group of a read can continue in the next read, so the page stops before it. A group
    // larger than one read gets a page of its own. All remaining pages then stay within the member
    // filter limit.
    const firstTargetId = unpaged[0].targetId;
    const secondGroupStart = unpaged.findIndex((alias) => alias.targetId !== firstTargetId);
    const firstGroupSize = secondGroupStart === -1 ? unpaged.length : secondGroupStart;
    const lastTargetId = unpaged[unpaged.length - 1].targetId;
    const completeGroupsEnd = exhausted
      ? unpaged.length
      : unpaged.findIndex((alias) => alias.targetId === lastTargetId);
    const pageEnd = firstGroupSize > readSize ? firstGroupSize : completeGroupsEnd;

    const page = unpaged.slice(0, pageEnd);
    unpaged = unpaged.slice(pageEnd);
    return {
      targetIds: [...new Set(page.map((alias) => alias.targetId))],
      aliasEntities: new Map(
        page.map((alias): [string, RiskScoreModifierEntity] => [alias.id, alias.entity])
      ),
    };
  };

  const readAliases = async (): Promise<void> => {
    const { entities, nextSearchAfter } = await pageTimings.time(['alias', 'fetch'], () =>
      crudClient.listEntityRiskInputs({
        filter: [
          { term: { 'entity.EngineMetadata.Type': entityType } },
          targetEntityIds
            ? { terms: { 'entity.relationships.resolution.resolved_to': targetEntityIds } }
            : { exists: { field: 'entity.relationships.resolution.resolved_to' } },
        ],
        size: readSize,
        searchAfter,
        sort: [{ 'entity.relationships.resolution.resolved_to': 'asc' }, { 'entity.id': 'asc' }],
      })
    );
    if (
      nextSearchAfter !== undefined &&
      JSON.stringify(nextSearchAfter) === JSON.stringify(searchAfter)
    ) {
      throw new Error('listEntityRiskInputs returned the same searchAfter cursor twice');
    }

    // A hit without a usable entity ID produces no entity, so a read can return fewer entities than
    // hits. Only a read with no hits marks the end of the aliases.
    exhausted = nextSearchAfter === undefined;
    searchAfter = nextSearchAfter;
    for (const input of entities) {
      const targetId = input.entity.relationships?.resolution?.resolved_to;
      const entity = normalizeModifierEntity(input);
      if (entity && targetId !== undefined) {
        unpaged.push({ id: input.entity.id, targetId, entity });
      }
    }
  };

  return { readNextPage };
};

function hasSecondTarget(aliases: ReadAlias[]): boolean {
  return aliases.length > 0 && aliases[0].targetId !== aliases[aliases.length - 1].targetId;
}
