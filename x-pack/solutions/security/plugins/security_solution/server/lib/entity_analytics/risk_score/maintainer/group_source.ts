/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ElasticsearchClient, Logger } from '@kbn/core/server';
import type { EntityType } from '../../../../../common/entity_analytics/types';
import type { RiskEngineConfiguration } from '../../types';
import { buildAlertFilters } from './steps/build_alert_filters';
import { allAlertsStamped } from './steps/score_base_entities';

export type GroupSource =
  | { source: 'entity_store'; reason: 'all_alerts_stamped'; alertsStamped: true }
  | {
      source: 'lookup_index';
      lookupIndex: string;
      reason: 'unstamped_alerts';
      alertsStamped: false;
    }
  | {
      source: 'lookup_index';
      lookupIndex: string;
      reason: 'flag_disabled' | 'stamp_check_failed';
      alertsStamped?: undefined;
    };

export type GroupSourceName = GroupSource['source'];
export type GroupSourceReason = GroupSource['reason'];

interface ChooseGroupSourceParams {
  enabled: boolean;
  esClient: ElasticsearchClient;
  logger: Logger;
  configuration: RiskEngineConfiguration;
  alertsIndex: string;
  lookupIndex: string;
}

export const chooseGroupSources = async ({
  entityTypes,
  ...params
}: ChooseGroupSourceParams & { entityTypes: EntityType[] }) => {
  const groupSources = await Promise.all(
    entityTypes.map(async (entityType) => ({
      entityType,
      groupSource: await chooseGroupSource({ entityType, ...params }),
    }))
  );
  const lookupEntityTypes = groupSources.flatMap(({ entityType, groupSource }) =>
    groupSource.source === 'lookup_index' ? [entityType] : []
  );
  return { groupSources, lookupEntityTypes };
};

/** Chooses where one entity type's resolution scoring reads group membership; the entity store needs the flag and every alert stamped. */
const chooseGroupSource = async ({
  enabled,
  esClient,
  logger,
  entityType,
  configuration,
  alertsIndex,
  lookupIndex,
}: ChooseGroupSourceParams & { entityType: EntityType }): Promise<GroupSource> => {
  if (!enabled) {
    return { source: 'lookup_index', lookupIndex, reason: 'flag_disabled' };
  }

  try {
    const alertsStamped = await allAlertsStamped({
      esClient,
      entityType,
      alertFilters: buildAlertFilters(configuration, entityType),
      alertsIndex,
    });
    return alertsStamped
      ? { source: 'entity_store', reason: 'all_alerts_stamped', alertsStamped }
      : { source: 'lookup_index', lookupIndex, reason: 'unstamped_alerts', alertsStamped };
  } catch (error) {
    logger.warn(
      `Could not check whether every ${entityType} alert is stamped, resolution scoring uses the lookup index: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return { source: 'lookup_index', lookupIndex, reason: 'stamp_check_failed' };
  }
};
