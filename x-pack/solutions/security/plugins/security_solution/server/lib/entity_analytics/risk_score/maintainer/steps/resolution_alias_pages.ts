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
  /** The distinct `resolved_to` values of the page's aliases, in the order they were read. */
  targetIds: string[];
  /** Every alias of each target in `targetIds`, by entity ID. */
  aliasEntities: Map<string, RiskScoreModifierEntity>;
}

export interface ResolutionAliasPageReader {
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
  abortSignal,
  pageTimings,
}: {
  crudClient: Pick<EntityUpdateClient, 'listEntityRiskInputs'>;
  entityType: EntityType;
  readSize: number;
  abortSignal?: AbortSignal;
  pageTimings: PageStepTimings;
}): ResolutionAliasPageReader => {
  let unpaged: ReadAlias[] = [];
  let searchAfter: SortResults | undefined;
  let exhausted = false;

  const readAliases = async (): Promise<void> => {
    const { entities, nextSearchAfter } = await pageTimings.time(['alias', 'fetch'], () =>
      crudClient.listEntityRiskInputs({
        filter: [
          { term: { 'entity.EngineMetadata.Type': entityType } },
          { exists: { field: 'entity.relationships.resolution.resolved_to' } },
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

    // A read returns fewer entities than hits when a hit has no usable entity ID, so a short read is
    // not the end. Only a read without hits is.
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

    // The last group of a read can continue in the next read, so it waits for the next page. A group
    // larger than one read gets a page of its own, which keeps every other page within the member filter.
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

  return { readNextPage };
};

function hasSecondTarget(aliases: ReadAlias[]): boolean {
  return aliases.length > 0 && aliases[0].targetId !== aliases[aliases.length - 1].targetId;
}
