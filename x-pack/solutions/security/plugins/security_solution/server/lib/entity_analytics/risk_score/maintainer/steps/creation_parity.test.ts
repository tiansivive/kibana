/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { get, omit } from 'lodash';
import { elasticsearchServiceMock } from '@kbn/core/server/mocks';
import { loggerMock } from '@kbn/logging-mocks';
import { CRUDClient } from '@kbn/entity-store/server/domain/crud';
import type { CreateEntityFromSourceRequest } from '@kbn/entity-store/server';
import { euid, getBuiltInEntityDefinition } from '@kbn/entity-store/common/euid_helpers';
import { EntityType } from '../../../../../../common/entity_analytics/types';
import { getCreationAlertFields } from '../../creation_alert_fields';
import { readBaseCreationDocs } from './base_creation_docs';
import { notInStoreRowWithCreation } from './base_score_rows.mock';

type Alert = Record<string, unknown>;

const alert = (timestamp: string, fields: Alert): Alert => ({
  '@timestamp': timestamp,
  'kibana.alert.rule.uuid': 'rule-1',
  event: { kind: 'signal' },
  ...fields,
});

/** Models the alert search: the latest alert without a failure outcome and the earliest timestamp among such alerts. */
const searchRepresentativeAlert = (alerts: Alert[]) => {
  const timestamps = alerts.map((source) => String(source['@timestamp'])).sort();
  const latest = alerts.find(
    (source) => source['@timestamp'] === timestamps[timestamps.length - 1]
  );
  return latest && { source: latest, firstSeen: timestamps[0] };
};

/** The row the scoring query returns for the same alerts, with the sorted values of a field that holds several. */
const scoringQueryRow = (entityType: EntityType, entityId: string, alerts: Alert[]) => {
  const fields = getCreationAlertFields(entityType);
  const found = searchRepresentativeAlert(alerts);
  const values = Object.fromEntries(
    fields.map((field) => {
      const value = found ? get(found.source, field) : undefined;
      return [field, Array.isArray(value) ? [...value].sort() : value];
    })
  );
  return notInStoreRowWithCreation(entityId, fields, {
    firstSeen: found?.firstSeen ?? null,
    lastSeen: found ? String(found.source['@timestamp']) : null,
    values,
  });
};

const createFrom = async (
  entityType: EntityType,
  expectedEntityId: string,
  creation: { source: unknown; firstSeen?: string }
) => {
  const esClient = elasticsearchServiceMock.createElasticsearchClient();
  esClient.indices.exists.mockResolvedValue(true);
  esClient.bulk.mockResolvedValue({ errors: false, items: [], took: 1 });
  const crudClient = new CRUDClient({
    esClient,
    logger: loggerMock.create(),
    namespace: 'default',
  });
  const request: CreateEntityFromSourceRequest = {
    type: entityType,
    source: creation.source,
    expectedEntityId,
    createdBy: 'risk_score_maintainer',
    firstSeen: creation.firstSeen,
    fields: { 'entity.risk.calculated_score': 42 },
  };

  const result = await crudClient.createEntitiesFromSource([request]);
  const operations = esClient.bulk.mock.calls[0]?.[0].operations ?? [];
  // The write time of the document is the only value that differs between two runs.
  return { result, documents: operations.map((operation) => omit(operation, '@timestamp')) };
};

describe('creating an entity from the scoring query values', () => {
  const cases: Array<{
    name: string;
    entityType: EntityType;
    alerts: Alert[];
    outcome: string;
  }> = [
    {
      name: 'a local user whose latest alert differs from an earlier one',
      entityType: EntityType.user,
      alerts: [
        alert('2026-12-01T00:00:00.000Z', {
          user: { name: 'alice' },
          host: { id: 'h1', name: 'old-name' },
          event: { module: 'okta' },
        }),
        alert('2026-12-03T00:00:00.000Z', {
          user: { name: 'alice' },
          host: { id: 'h1', name: 'new-name' },
          data_stream: { dataset: 'auditd.log' },
        }),
      ],
      outcome: 'user:alice@h1@local',
    },
    {
      name: 'an identity provider user',
      entityType: EntityType.user,
      alerts: [
        alert('2026-12-01T00:00:00.000Z', {
          user: { name: 'carol', email: 'carol@corp.example' },
          event: { kind: 'asset', module: 'okta' },
        }),
      ],
      outcome: 'user_not_local_namespace',
    },
    {
      name: 'a cloud user',
      entityType: EntityType.user,
      alerts: [
        alert('2026-12-01T00:00:00.000Z', {
          user: { name: 'dave', entity: { id: 'arn:aws:iam::1:user/dave' } },
          cloud: { provider: 'aws' },
          event: { kind: 'asset', module: 'asset_discovery' },
        }),
      ],
      outcome: 'user_not_local_namespace',
    },
    {
      name: 'a host with an ID, a name and an event dataset',
      entityType: EntityType.host,
      alerts: [
        alert('2026-12-01T00:00:00.000Z', {
          host: { id: 'h4', name: 'web-1', hostname: 'web-1.corp' },
          user: { email: 'noise@corp.example' },
          event: { dataset: 'endpoint.events' },
        }),
      ],
      outcome: 'host:h4',
    },
    {
      name: 'a service',
      entityType: EntityType.service,
      alerts: [
        alert('2026-12-01T00:00:00.000Z', {
          service: { name: 'checkout' },
          event: { module: 'apm' },
        }),
      ],
      outcome: 'service:checkout',
    },
  ];

  it.each(cases)('creates the same entity as from the whole alert: $name', async (testCase) => {
    const { entityType, alerts, outcome } = testCase;
    const entityId = euid.getEuidFromObjectForSearch(
      getBuiltInEntityDefinition(entityType),
      alerts[alerts.length - 1]
    );
    const representative = searchRepresentativeAlert(alerts);
    const creationDoc = entityId
      ? readBaseCreationDocs(
          [scoringQueryRow(entityType, entityId, alerts)],
          getCreationAlertFields(entityType)
        ).get(entityId)
      : undefined;
    if (!entityId || !representative || !creationDoc || creationDoc === 'multi_valued') {
      throw new Error('the case has no alert to create from');
    }

    const fromAlert = await createFrom(entityType, entityId, representative);
    const fromScoringQuery = await createFrom(entityType, entityId, creationDoc);

    expect(fromAlert.result.created[0] ?? fromAlert.result.skipped[0]?.reason).toBe(outcome);
    expect(fromScoringQuery).toStrictEqual(fromAlert);
  });
});
