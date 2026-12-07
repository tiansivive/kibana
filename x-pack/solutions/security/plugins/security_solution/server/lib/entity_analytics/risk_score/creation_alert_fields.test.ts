/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { euid, getBuiltInEntityDefinition } from '@kbn/entity-store/common/euid_helpers';
import { EntityType } from '../../../../common/entity_analytics/types';
import { getCreationAlertFields } from './creation_alert_fields';

describe('getCreationAlertFields', () => {
  it('covers the identity fields the entity store declares and leaves out computed values', () => {
    for (const entityType of [EntityType.host, EntityType.user, EntityType.service]) {
      const { identitySourceFields } = euid.getEuidSourceFields(
        getBuiltInEntityDefinition(entityType)
      );

      const fields = getCreationAlertFields(entityType);

      expect(fields).toEqual(expect.arrayContaining(identitySourceFields));
      expect(fields.filter((field) => field.startsWith('entity.'))).toStrictEqual([]);
    }
  });
});
