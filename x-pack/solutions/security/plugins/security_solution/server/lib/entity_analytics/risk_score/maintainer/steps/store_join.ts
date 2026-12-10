/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { STORE_PRESENCE_FIELD } from '../../calculate_esql_risk_scores';
import type { EntityRiskScoreRecord } from '../../../../../../common/api/entity_analytics/common';
import { normalizeModifierEntity } from '../utils/fetch_entities_by_ids';
import type { RiskScoreModifierEntity } from './pipeline_types';

export interface StoredRiskScore {
  level?: string;
  score?: number;
  scoreNorm?: number;
}

export interface StoredScoreFields {
  level: string;
  score: string;
  scoreNorm: string;
}

type Cell = (name: string) => unknown;

type ComparedScore = Pick<
  EntityRiskScoreRecord,
  'id_value' | 'calculated_level' | 'calculated_score' | 'calculated_score_norm'
>;

function rowsInStore(
  rows: unknown[][],
  columns: readonly string[]
): Array<{ entityId: string; cell: Cell }> {
  const positions = new Map(columns.map((name, index): [string, number] => [name, index]));
  const cellOf =
    (row: unknown[]): Cell =>
    (name) => {
      const position = positions.get(name);
      return position === undefined ? undefined : row[position];
    };

  return rows.flatMap((row) => {
    const cell = cellOf(row);
    const entityId = cell('entity.id');
    return typeof entityId === 'string' && entityId !== '' && cell(STORE_PRESENCE_FIELD) != null
      ? [{ entityId, cell }]
      : [];
  });
}

/** Returns the entities of a joined score page that exist in the store, keyed by entity ID. */
export function readStoreJoin(
  rows: unknown[][],
  columns: readonly string[]
): Map<string, RiskScoreModifierEntity> {
  return new Map(
    rowsInStore(rows, columns).flatMap(
      ({ entityId, cell }): Array<[string, RiskScoreModifierEntity]> => {
        const entity = normalizeModifierEntity({
          entity: {
            id: entityId,
            attributes: { watchlists: cell('entity.attributes.watchlists') },
            relationships: {
              resolution: { resolved_to: cell('entity.relationships.resolution.resolved_to') },
            },
          },
          asset: { criticality: cell('asset.criticality') },
        });
        return entity ? [[entityId, entity]] : [];
      }
    )
  );
}

export function readStoredScores(
  rows: unknown[][],
  columns: readonly string[],
  fields: StoredScoreFields
): Map<string, StoredRiskScore> {
  return new Map(
    rowsInStore(rows, columns).map(({ entityId, cell }): [string, StoredRiskScore] => {
      const level = cell(fields.level);
      const score = cell(fields.score);
      const scoreNorm = cell(fields.scoreNorm);
      return [
        entityId,
        {
          level: typeof level === 'string' ? level : undefined,
          score: typeof score === 'number' ? score : undefined,
          scoreNorm: typeof scoreNorm === 'number' ? scoreNorm : undefined,
        },
      ];
    })
  );
}

// The store keeps the scores as `float`, so a stored value equals the new one rounded to single
// precision.
export function unchangedScoreIds(
  scores: ComparedScore[],
  storedScores: Map<string, StoredRiskScore>
): Set<string> {
  return new Set(
    scores
      .filter((score) => {
        const stored = storedScores.get(score.id_value);
        return (
          stored !== undefined &&
          stored.level === score.calculated_level &&
          stored.score === Math.fround(score.calculated_score) &&
          stored.scoreNorm === Math.fround(score.calculated_score_norm)
        );
      })
      .map((score) => score.id_value)
  );
}
