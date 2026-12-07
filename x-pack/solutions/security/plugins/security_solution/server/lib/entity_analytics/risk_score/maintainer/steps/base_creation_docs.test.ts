/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { readBaseCreationDocs } from './base_creation_docs';
import {
  CREATION_FIRST_SEEN,
  CREATION_LAST_SEEN,
  inStoreRow,
  notInStoreRowWithCreation,
} from './base_score_rows.mock';

const FIELDS = ['host.id', 'host.name', 'user.name'] as const;

describe('readBaseCreationDocs', () => {
  it('reads only the entities missing from the store, leaving out empty values and flagging multi-valued fields', () => {
    const inStore = [
      ...inStoreRow('user:alice@h1@local'),
      CREATION_FIRST_SEEN,
      CREATION_LAST_SEEN,
      'h1',
      null,
      'alice',
    ];

    const docs = readBaseCreationDocs(
      [
        notInStoreRowWithCreation('user:bob@h1@local', FIELDS, {
          values: { 'user.name': 'bob', 'host.id': 'h1', 'host.name': '' },
        }),
        inStore,
        notInStoreRowWithCreation('host:failed', FIELDS, { firstSeen: null, lastSeen: null }),
        notInStoreRowWithCreation('host:h1', FIELDS, {
          values: { 'host.id': ['h1', 'h0'], 'host.name': 'name' },
        }),
      ],
      FIELDS
    );

    expect(docs).toStrictEqual(
      new Map([
        [
          'user:bob@h1@local',
          {
            source: { '@timestamp': CREATION_LAST_SEEN, 'user.name': 'bob', 'host.id': 'h1' },
            firstSeen: CREATION_FIRST_SEEN,
          },
        ],
        ['host:h1', 'multi_valued'],
      ])
    );
  });
});
