/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import {
  BASE_SCORE_ROW_COLUMNS,
  CREATION_FIRST_SEEN_COLUMN,
  CREATION_LAST_SEEN_COLUMN,
  getCreationColumns,
  getCreationFieldColumn,
} from '../../calculate_esql_risk_scores';
import type { AlertIdentityDoc } from '../utils/fetch_alert_identity_docs';
import { findColumnIndexes } from './base_store_join';

/**
 * The alert values to create each missing entity from, keyed by entity ID. An entity whose latest
 * alert holds several values in a creation field is `multi_valued`: Elasticsearch sorts those
 * values, while creation reads the first one stored in the alert, so it needs the alert itself.
 */
export type BaseCreationDocs = Map<string, AlertIdentityDoc | 'multi_valued'>;

/** Reads the creation values of the entities the join found missing from the store. */
export function readBaseCreationDocs(
  rows: unknown[][],
  creationAlertFields: readonly string[]
): BaseCreationDocs {
  const { idIndex, presenceIndex } = findColumnIndexes();
  const creationColumns = getCreationColumns(creationAlertFields);
  const indexOf = (column: string) =>
    BASE_SCORE_ROW_COLUMNS.length + creationColumns.indexOf(column);
  const firstSeenIndex = indexOf(CREATION_FIRST_SEEN_COLUMN);
  const lastSeenIndex = indexOf(CREATION_LAST_SEEN_COLUMN);
  const fieldIndexes = creationAlertFields.map((field) => indexOf(getCreationFieldColumn(field)));

  const docs: BaseCreationDocs = new Map();
  for (const row of rows) {
    const entityId = row[idIndex];
    const doc =
      row[presenceIndex] == null
        ? readDoc(
            row[firstSeenIndex],
            row[lastSeenIndex],
            creationAlertFields,
            fieldIndexes.map((index) => row[index])
          )
        : undefined;
    if (typeof entityId === 'string' && doc) {
      docs.set(entityId, doc);
    }
  }

  return docs;
}

function readDoc(
  firstSeen: unknown,
  lastSeen: unknown,
  fields: readonly string[],
  values: unknown[]
): AlertIdentityDoc | 'multi_valued' | undefined {
  if (typeof firstSeen !== 'string' || typeof lastSeen !== 'string') {
    return undefined;
  }
  if (values.some((value) => Array.isArray(value))) {
    return 'multi_valued';
  }

  const present = fields.flatMap((field, i) => {
    const value = values[i];
    return typeof value === 'string' && value !== '' ? [[field, value] as const] : [];
  });
  return { source: { '@timestamp': lastSeen, ...Object.fromEntries(present) }, firstSeen };
}
