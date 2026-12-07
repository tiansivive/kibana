/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { elasticsearchServiceMock } from '@kbn/core/server/mocks';
import type { ElasticsearchClient } from '@kbn/core/server';
import type { EntityUpdateClient } from '@kbn/entity-store/server';
import { EntityType } from '../../../../../../common/entity_analytics/types';
import type { EntityRiskScoreRecord } from '../../../../../../common/api/entity_analytics/common';
import { createMissingEntities } from './create_missing_entities';
import type { BaseCreationDocs } from './base_creation_docs';
import type { ScopedLogger } from '../utils/with_log_context';

const buildLogger = (): ScopedLogger =>
  ({
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }) as unknown as ScopedLogger;

const buildScore = (
  idValue: string,
  overrides: Partial<EntityRiskScoreRecord> = {}
): EntityRiskScoreRecord =>
  ({
    '@timestamp': '2026-01-01T00:00:00.000Z',
    id_field: 'entity.id',
    id_value: idValue,
    calculated_level: 'Low',
    calculated_score: 21.5,
    calculated_score_norm: 21.5,
    category_1_score: 21.5,
    category_1_count: 1,
    notes: [],
    inputs: [],
    ...overrides,
  }) as unknown as EntityRiskScoreRecord;

const DEFAULT_MOCK_FIRST_SEEN = '2025-12-01T00:00:00.000Z';

const buildCreationDocs = (
  sourcesByEuid: Record<string, Record<string, unknown>> = {},
  multiValued: string[] = []
): BaseCreationDocs =>
  new Map([
    ...Object.entries(sourcesByEuid).map(
      ([euid, source]) => [euid, { source, firstSeen: DEFAULT_MOCK_FIRST_SEEN }] as const
    ),
    ...multiValued.map((euid) => [euid, 'multi_valued'] as const),
  ]);

describe('createMissingEntities', () => {
  let esClient: ElasticsearchClient;
  let crudClient: EntityUpdateClient;
  let logger: ScopedLogger;

  const baseParams = {
    entityType: EntityType.user,
    alertsIndex: '.alerts-security.alerts-default',
    alertFilters: [],
    entityIdSource: 'derived' as const,
  };

  beforeEach(() => {
    esClient = elasticsearchServiceMock.createScopedClusterClient().asCurrentUser;
    crudClient = { createEntitiesFromSource: jest.fn() } as unknown as EntityUpdateClient;
    logger = buildLogger();
  });

  it('returns an empty result without any calls when there are no missing scores', async () => {
    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [],
      creationDocs: buildCreationDocs(),
    });

    expect(result).toEqual({
      created: [],
      alreadyExists: [],
      skipped: [],
      failed: [],
    });
    expect(esClient.search).not.toHaveBeenCalled();
    expect(crudClient.createEntitiesFromSource).not.toHaveBeenCalled();
  });

  it('skips scores with no alert values to create from without calling the CRUD client', async () => {
    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [buildScore('user:phantom@host1@local')],
      creationDocs: buildCreationDocs(),
    });

    expect(result.skipped).toEqual([
      { euid: 'user:phantom@host1@local', reason: 'no_alert_document' },
    ]);
    expect(result.failed).toEqual([]);
    expect(crudClient.createEntitiesFromSource).not.toHaveBeenCalled();
  });

  it('forwards a create request per entity with the scoring query values, the risk fields, the provenance stamp, expectedEntityId, and firstSeen, and searches no alerts', async () => {
    const source = {
      'user.name': 'alice',
      'host.id': 'host-1',
      '@timestamp': '2025-12-05T00:00:00.000Z',
    };
    (crudClient.createEntitiesFromSource as jest.Mock).mockResolvedValue({
      created: ['user:alice@host-1@local'],
      alreadyExists: [],
      skipped: [],
      failed: [],
    });

    const score = buildScore('user:alice@host-1@local', {
      calculated_level: 'High',
      calculated_score: 80,
      calculated_score_norm: 80,
    });

    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [score],
      creationDocs: buildCreationDocs({ 'user:alice@host-1@local': source }),
    });

    expect(crudClient.createEntitiesFromSource).toHaveBeenCalledWith([
      {
        type: EntityType.user,
        source,
        expectedEntityId: 'user:alice@host-1@local',
        createdBy: 'risk_score_maintainer',
        firstSeen: DEFAULT_MOCK_FIRST_SEEN,
        fields: {
          'entity.risk.calculated_level': 'High',
          'entity.risk.calculated_score': 80,
          'entity.risk.calculated_score_norm': 80,
        },
      },
    ]);
    expect(esClient.search).not.toHaveBeenCalled();
    expect(result.created).toEqual(['user:alice@host-1@local']);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('surfaces already-exists ids from a bulk-create race separately from created ids', async () => {
    (crudClient.createEntitiesFromSource as jest.Mock).mockResolvedValue({
      created: ['user:a@host1@local'],
      alreadyExists: ['user:b@host2@local'],
      skipped: [],
      failed: [],
    });

    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [buildScore('user:a@host1@local'), buildScore('user:b@host2@local')],
      creationDocs: buildCreationDocs({
        'user:a@host1@local': { 'user.name': 'a', 'host.id': 'host1' },
        'user:b@host2@local': { 'user.name': 'b', 'host.id': 'host2' },
      }),
    });

    expect(result.created).toEqual(['user:a@host1@local']);
    expect(result.alreadyExists).toEqual(['user:b@host2@local']);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('surfaces policy-skipped candidates from the CRUD client under skipped', async () => {
    (crudClient.createEntitiesFromSource as jest.Mock).mockResolvedValue({
      created: [],
      alreadyExists: [],
      skipped: [{ euid: 'user:idp@okta', reason: 'user_not_local_namespace' }],
      failed: [],
    });

    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [buildScore('user:idp@okta')],
      creationDocs: buildCreationDocs({ 'user:idp@okta': { 'user.name': 'idp' } }),
    });

    expect(result.created).toEqual([]);
    expect(result.skipped).toEqual([{ euid: 'user:idp@okta', reason: 'user_not_local_namespace' }]);
    expect(result.failed).toEqual([]);
  });

  it('surfaces write failures from the CRUD client under failed, distinct from policy skips', async () => {
    (crudClient.createEntitiesFromSource as jest.Mock).mockResolvedValue({
      created: [],
      alreadyExists: [],
      skipped: [],
      failed: [{ euid: 'user:idp@okta', reason: 'euid_mismatch' }],
    });

    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [buildScore('user:idp@okta')],
      creationDocs: buildCreationDocs({ 'user:idp@okta': { 'user.name': 'idp' } }),
    });

    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([{ euid: 'user:idp@okta', reason: 'euid_mismatch' }]);
  });

  it('combines no_alert_document skips with policy skips and write failures from the CRUD client', async () => {
    (crudClient.createEntitiesFromSource as jest.Mock).mockResolvedValue({
      created: [],
      alreadyExists: [],
      skipped: [{ euid: 'user:idp@okta', reason: 'user_not_local_namespace' }],
      failed: [{ euid: 'user:mismatch@host1@local', reason: 'euid_mismatch' }],
    });

    const result = await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      missingScores: [
        buildScore('user:idp@okta'),
        buildScore('user:mismatch@host1@local'),
        buildScore('user:no-doc@host1@local'),
      ],
      creationDocs: buildCreationDocs({
        'user:idp@okta': { 'user.name': 'idp' },
        'user:mismatch@host1@local': { 'user.name': 'mismatch', 'host.id': 'host1' },
      }),
    });

    expect(result.skipped).toEqual([
      { euid: 'user:no-doc@host1@local', reason: 'no_alert_document' },
      { euid: 'user:idp@okta', reason: 'user_not_local_namespace' },
    ]);
    expect(result.failed).toEqual([{ euid: 'user:mismatch@host1@local', reason: 'euid_mismatch' }]);
  });

  it('searches the alerts of only the multi-valued entities and creates the others from the scoring query values', async () => {
    const multiValuedEuid = 'user:alice@host-1@local';
    const otherEuid = 'user:bob@host-2@local';
    const alertSource = { user: { name: 'alice' }, host: { id: ['host-1', 'host-0'] } };
    esClient.search = jest.fn().mockResolvedValue({
      aggregations: {
        by_entity_id: {
          buckets: [
            {
              key: multiValuedEuid,
              latest: { hits: { hits: [{ _source: alertSource }] } },
              first_seen: { value_as_string: DEFAULT_MOCK_FIRST_SEEN },
            },
          ],
        },
      },
    });
    (crudClient.createEntitiesFromSource as jest.Mock).mockResolvedValue({
      created: [multiValuedEuid, otherEuid],
      alreadyExists: [],
      skipped: [],
      failed: [],
    });

    await createMissingEntities({
      esClient,
      crudClient,
      logger,
      ...baseParams,
      entityIdSource: 'stamped',
      missingScores: [buildScore(multiValuedEuid), buildScore(otherEuid)],
      creationDocs: buildCreationDocs(
        { [otherEuid]: { 'user.name': 'bob', 'host.id': 'host-2' } },
        [multiValuedEuid]
      ),
    });

    expect(esClient.search).toHaveBeenCalledTimes(1);
    expect(esClient.search).toHaveBeenCalledWith(
      expect.not.objectContaining({ runtime_mappings: expect.anything() }),
      expect.anything()
    );
    expect(esClient.search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({
          bool: expect.objectContaining({
            filter: [{ terms: { 'kibana.alert.entity.id': [multiValuedEuid] } }],
          }),
        }),
      }),
      expect.anything()
    );
    const requests = jest.mocked(crudClient.createEntitiesFromSource).mock.calls[0][0];
    expect(requests.map(({ expectedEntityId, source }) => [expectedEntityId, source])).toEqual([
      [multiValuedEuid, alertSource],
      [otherEuid, { 'user.name': 'bob', 'host.id': 'host-2' }],
    ]);
  });
});
