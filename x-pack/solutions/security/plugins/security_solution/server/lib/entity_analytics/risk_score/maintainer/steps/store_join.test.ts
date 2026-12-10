/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  BASE_SCORE_ROW_COLUMNS,
  BASE_STORED_SCORE_FIELDS,
  RESOLUTION_SCORE_ROW_COLUMNS,
  RESOLUTION_STORED_SCORE_FIELDS,
} from '../../calculate_esql_risk_scores';
import { extractModifiersFromEntity } from '../../modifiers/apply_modifiers_from_entities';
import { readStoredScores, readStoreJoin, unchangedScoreIds } from './store_join';
import { parseEsqlBaseScoreRow } from './parse_esql_row';
import { JOINED_ROW_COLUMNS, inStoreRow, joinedRow, targetRow } from './base_score_rows.mock';

describe('readStoreJoin', () => {
  const readBaseStoreJoin = (rows: unknown[][]) => readStoreJoin(rows, BASE_SCORE_ROW_COLUMNS);

  it('reads the criticality and the watchlist array of an entity in the store', () => {
    const entities = readBaseStoreJoin([
      inStoreRow('host:a', { criticality: 'high_impact', watchlists: ['wl-1', 'wl-2'] }),
    ]);

    expect(entities.size).toBe(1);
    const entity = entities.get('host:a');
    expect(entity?.entity?.id).toBe('host:a');
    expect(entity?.entity?.attributes?.watchlists).toStrictEqual(['wl-1', 'wl-2']);
    expect(entity?.asset).toStrictEqual({ criticality: 'high_impact' });
  });

  it('leaves out an entity with a null presence column and keeps the one beside it that is in the store', () => {
    const entities = readBaseStoreJoin([
      inStoreRow('host:in-store'),
      joinedRow('host:phantom', { criticality: 'high_impact', watchlists: 'wl-1' }),
    ]);

    expect([...entities.keys()]).toStrictEqual(['host:in-store']);
  });

  it('finds a document whose only populated store cell is the presence column, with no modifiers', () => {
    const entities = readBaseStoreJoin([inStoreRow('host:a')]);

    const entity = entities.get('host:a');
    expect(entity).toBeDefined();
    expect(entity?.asset).toStrictEqual({ criticality: undefined });
    expect(entity?.entity?.attributes?.watchlists).toStrictEqual([]);
    expect(extractModifiersFromEntity(entity)).toStrictEqual([undefined, []]);
  });

  it('reads a single string watchlist as an array', () => {
    const entities = readBaseStoreJoin([inStoreRow('host:a', { watchlists: 'wl-1' })]);

    expect(entities.get('host:a')?.entity?.attributes?.watchlists).toStrictEqual(['wl-1']);
  });

  it('reads an unknown criticality level and a multi-valued criticality column as no criticality', () => {
    const entities = readBaseStoreJoin([
      inStoreRow('host:unknown', { criticality: 'catastrophic' }),
      inStoreRow('host:multi', { criticality: ['high_impact', 'low_impact'] }),
    ]);

    expect(entities.get('host:unknown')?.asset).toStrictEqual({ criticality: undefined });
    expect(entities.get('host:multi')?.asset).toStrictEqual({ criticality: undefined });
  });

  it('is the column list of the joined query', () => {
    expect(JOINED_ROW_COLUMNS).toStrictEqual(BASE_SCORE_ROW_COLUMNS);
  });

  it('is read by both the score parser and the store reader', () => {
    const row = inStoreRow('host:h1', {
      sources: ['2:okta', '1:azure'],
      criticality: 'extreme_impact',
      watchlists: ['wl-9'],
    });

    const parsed = parseEsqlBaseScoreRow('.alerts-security.alerts-default', 1000)(row);
    const entities = readBaseStoreJoin([row]);

    expect(parsed).toMatchObject({
      entity_id: 'host:h1',
      alert_count: 1,
      score: 0.5,
      source_alert_counts: [
        { source: 'okta', alerts: 2 },
        { source: 'azure', alerts: 1 },
      ],
    });
    expect(entities.get('host:h1')?.asset).toStrictEqual({ criticality: 'extreme_impact' });
    expect(entities.get('host:h1')?.entity?.attributes?.watchlists).toStrictEqual(['wl-9']);
  });

  it('reads resolved_to from the resolution columns', () => {
    const entities = readStoreJoin(
      [targetRow('host:t', { resolvedTo: 'host:root' })],
      RESOLUTION_SCORE_ROW_COLUMNS
    );

    expect(entities.get('host:t')?.entity?.relationships?.resolution?.resolved_to).toBe(
      'host:root'
    );
  });
});

describe('readStoredScores', () => {
  it('reads the base score held by each store document, and leaves out entities that are not in the store', () => {
    const stored = readStoredScores(
      [
        inStoreRow('host:a', { stored: { level: 'High', score: 71.5, scoreNorm: 42.25 } }),
        joinedRow('host:phantom', { stored: { level: 'High', score: 1, scoreNorm: 1 } }),
      ],
      BASE_SCORE_ROW_COLUMNS,
      BASE_STORED_SCORE_FIELDS
    );

    expect([...stored.entries()]).toStrictEqual([
      ['host:a', { level: 'High', score: 71.5, scoreNorm: 42.25 }],
    ]);
  });

  it('reads the resolution score of a target from the resolution fields', () => {
    const stored = readStoredScores(
      [targetRow('host:t', { stored: { level: 'Low', score: 10, scoreNorm: 5 } })],
      RESOLUTION_SCORE_ROW_COLUMNS,
      RESOLUTION_STORED_SCORE_FIELDS
    );

    expect(stored.get('host:t')).toStrictEqual({ level: 'Low', score: 10, scoreNorm: 5 });
  });

  it('keeps an entity that is in the store but was never scored, with no score values', () => {
    const stored = readStoredScores(
      [inStoreRow('host:a')],
      BASE_SCORE_ROW_COLUMNS,
      BASE_STORED_SCORE_FIELDS
    );

    expect(stored.get('host:a')).toStrictEqual({
      level: undefined,
      score: undefined,
      scoreNorm: undefined,
    });
  });
});

describe('unchangedScoreIds', () => {
  const score = {
    id_value: 'host:a',
    calculated_level: 'High' as const,
    calculated_score: 0.1,
    calculated_score_norm: 0.2,
  };
  const stored = {
    level: 'High',
    score: Math.fround(0.1),
    scoreNorm: Math.fround(0.2),
  };

  it('treats a score as unchanged when the store holds it at single precision', () => {
    expect(unchangedScoreIds([score], new Map([['host:a', stored]]))).toStrictEqual(
      new Set(['host:a'])
    );
  });

  it.each([
    ['level', { ...stored, level: 'Moderate' }],
    ['score', { ...stored, score: Math.fround(0.3) }],
    ['normalized score', { ...stored, scoreNorm: Math.fround(0.3) }],
  ])('treats a score as changed when the %s differs', (_field, differing) => {
    expect(unchangedScoreIds([score], new Map([['host:a', differing]]))).toStrictEqual(new Set());
  });

  it('treats a score as changed when the store has no score for the entity', () => {
    expect(unchangedScoreIds([score], new Map())).toStrictEqual(new Set());
    expect(unchangedScoreIds([score], new Map([['host:a', {}]]))).toStrictEqual(new Set());
  });
});
