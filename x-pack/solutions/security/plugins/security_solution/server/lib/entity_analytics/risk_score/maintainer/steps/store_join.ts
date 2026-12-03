/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  AssetCriticalityLevelEnum,
  type AssetCriticalityLevel,
} from '../../../../../../common/api/entity_analytics/asset_criticality/common.gen';
import { STORE_PRESENCE_FIELD } from '../../calculate_esql_risk_scores';
import { normalizeModifierEntity } from '../utils/fetch_entities_by_ids';
import type { RiskScoreModifierEntity } from './pipeline_types';

/** Returns the entities of a joined score page that exist in the store, keyed by the ID column. */
export function readStoreJoin<Column extends string>(
  rows: unknown[][],
  columns: readonly Column[],
  idColumn: NoInfer<Column>
): Map<string, RiskScoreModifierEntity> {
  const names: readonly string[] = columns;
  const idIndex = names.indexOf(idColumn);
  const presenceIndex = names.indexOf(STORE_PRESENCE_FIELD);
  const criticalityIndex = names.indexOf('asset.criticality');
  const watchlistsIndex = names.indexOf('entity.attributes.watchlists');
  const resolvedToIndex = names.indexOf('entity.relationships.resolution.resolved_to');
  const entities = new Map<string, RiskScoreModifierEntity>();

  for (const row of rows) {
    const entityId = row[idIndex];
    if (typeof entityId === 'string' && entityId !== '' && row[presenceIndex] != null) {
      const criticality = row[criticalityIndex];
      const entity = normalizeModifierEntity({
        entity: {
          id: entityId,
          attributes: { watchlists: row[watchlistsIndex] },
          relationships: {
            resolution: { resolved_to: resolvedToIndex === -1 ? undefined : row[resolvedToIndex] },
          },
        },
        asset: { criticality: isCriticalityLevel(criticality) ? criticality : undefined },
      });
      if (entity) {
        entities.set(entityId, entity);
      }
    }
  }

  return entities;
}

const CRITICALITY_LEVELS = new Set<string>(Object.values(AssetCriticalityLevelEnum));

// This check is a set lookup and not the zod schema, because it runs for every row of every page.
function isCriticalityLevel(value: unknown): value is AssetCriticalityLevel {
  return typeof value === 'string' && CRITICALITY_LEVELS.has(value);
}
