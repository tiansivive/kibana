/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  STORE_COLUMNS,
  STORE_DOCUMENT_TIMESTAMP,
  joinedCells,
  type StoreCells,
} from './base_score_rows.mock';

// The layout is literal, not derived from the production column list,
// so a moved or renamed column fails the tests.
export const RESOLUTION_SCORE_COLUMNS = [
  'alert_count',
  'scores',
  'risk_inputs',
  'contributing_entities_raw',
] as const;

export const RESOLUTION_STORE_COLUMNS = [
  ...STORE_COLUMNS,
  'entity.relationships.resolution.resolved_to',
] as const;

export const RESOLUTION_JOINED_ROW_COLUMNS = [
  ...RESOLUTION_SCORE_COLUMNS,
  'entity.id',
  ...RESOLUTION_STORE_COLUMNS,
] as const;

const ALIAS_RELATIONSHIP = 'entity.relationships.resolution.resolved_to';

interface TargetCells extends StoreCells {
  aliasId?: string;
  resolvedTo?: unknown;
}

export const joinedTargetRow = (targetId: string, cells: TargetCells = {}): unknown[] => [
  ...joinedCells(`${cells.aliasId ?? 'alias'}|${ALIAS_RELATIONSHIP}`, targetId, cells),
  cells.resolvedTo ?? null,
];

export const inStoreTargetRow = (targetId: string, cells: TargetCells = {}): unknown[] =>
  joinedTargetRow(targetId, { ...cells, documentTimestamp: STORE_DOCUMENT_TIMESTAMP });

export const notInStoreTargetRow = (targetId: string, aliasId?: string): unknown[] =>
  joinedTargetRow(targetId, { aliasId });
