/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { ALERT_RULE_UUID } from '@kbn/rule-data-utils';
import { euid, getBuiltInEntityDefinition } from '@kbn/entity-store/common/euid_helpers';
import { isEntityTypeCreatableFromSingleDocument } from '@kbn/entity-store/server';
import type { EntityType } from '../../../../common/entity_analytics/types';

const SOURCE_FIELD_KEYS = new Set(['field', 'firstChunkOfField', 'source']);

/** Returns the alert fields the entity store reads when it creates an entity of this type from one alert. */
export function getCreationAlertFields(entityType: EntityType): string[] {
  if (!isEntityTypeCreatableFromSingleDocument(entityType)) {
    return [];
  }

  const definition = getBuiltInEntityDefinition(entityType);
  const { identitySourceFields } = euid.getEuidSourceFields(definition);
  const { exactMatchFields, prefixMatchFields } = euid.getEuidNamespaceSourceFields(definition);
  // The rule UUID is there because its presence marks a document as an alert, which the entity
  // store treats differently.
  const fields = new Set([
    ALERT_RULE_UUID,
    ...identitySourceFields,
    ...exactMatchFields,
    ...prefixMatchFields,
  ]);

  const { identityField, extraction } = definition;
  const nameField = extraction.fields.find(({ destination }) => destination === 'entity.name');
  if (nameField) {
    fields.add(nameField.source);
  }
  collectConditionFields(
    [
      identityField,
      extraction.fieldEvaluations,
      extraction.postAggFilter,
      extraction.whenConditionTrueSetFieldsPreAgg,
      extraction.whenConditionTrueSetFieldsAfterStats,
      extraction.creatableFromSingleDocument,
    ],
    fields
  );

  // The query keeps only alerts without a failure outcome, and the entity store computes the
  // `entity.*` values.
  return [...fields]
    .filter((field) => field !== 'event.outcome' && !field.startsWith('entity.'))
    .sort();
}

function collectConditionFields(node: unknown, fields: Set<string>): void {
  if (Array.isArray(node)) {
    node.forEach((item) => collectConditionFields(item, fields));
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (SOURCE_FIELD_KEYS.has(key) && typeof value === 'string') {
        fields.add(value);
      } else if (key === 'fields' && Array.isArray(value)) {
        // An array under `fields` lists the fields of a composition, while a record under it is
        // keyed by the field it sets, so only its values are walked.
        value.forEach((field) => typeof field === 'string' && fields.add(field));
      } else {
        collectConditionFields(value, fields);
      }
    }
  }
}
