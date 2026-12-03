/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { RESOLUTION_SCORE_ROW_COLUMNS } from '../../calculate_esql_risk_scores';
import { parseEsqlResolutionScoreRow } from './parse_esql_row';
import { readStoreJoin } from './store_join';
import { inStoreTargetRow, joinedTargetRow } from './resolution_score_rows.mock';

describe('readStoreJoin with the resolution columns', () => {
  const readTargets = (rows: unknown[][]) =>
    readStoreJoin(rows, RESOLUTION_SCORE_ROW_COLUMNS, 'entity.id');

  it('reads the modifiers and resolved_to of a target in the store and leaves out one that is not', () => {
    const targets = readTargets([
      inStoreTargetRow('host:t', {
        criticality: 'high_impact',
        watchlists: ['wl-1', 'wl-2'],
        resolvedTo: 'host:root',
      }),
      joinedTargetRow('host:phantom', { criticality: 'high_impact', watchlists: 'wl-1' }),
    ]);

    expect([...targets.keys()]).toStrictEqual(['host:t']);
    const target = targets.get('host:t');
    expect(target?.entity?.attributes?.watchlists).toStrictEqual(['wl-1', 'wl-2']);
    expect(target?.entity?.relationships?.resolution?.resolved_to).toBe('host:root');
    expect(target?.asset).toStrictEqual({ criticality: 'high_impact' });
  });

  it('is read by both the score parser and the store reader', () => {
    const row = inStoreTargetRow('host:t', {
      aliasId: 'host:a',
      criticality: 'extreme_impact',
      watchlists: ['wl-9'],
    });

    const parsed = parseEsqlResolutionScoreRow('.alerts-security.alerts-default', 1000)(row);
    const targets = readTargets([row]);

    expect(parsed).toMatchObject({
      resolution_target_id: 'host:t',
      alert_count: 1,
      related_entities: [
        { entity_id: 'host:a', relationship_type: 'entity.relationships.resolution.resolved_to' },
      ],
    });
    expect(targets.get('host:t')?.asset).toStrictEqual({ criticality: 'extreme_impact' });
    expect(targets.get('host:t')?.entity?.attributes?.watchlists).toStrictEqual(['wl-9']);
  });
});
